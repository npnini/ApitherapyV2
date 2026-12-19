import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { doc, getDoc, getDocs, collection } from 'firebase/firestore';
import { db } from '../../firebase';
import PersonalDetails from './PersonalDetails';
import QuestionnaireStep from './QuestionnaireStep';
import TreatmentHistory from '../TreatmentHistory';
import { JoinedPatientData, PatientData } from '../../types/patient';
import styles from './PatientIntake.module.css';
import { T, useT, useTranslationContext } from '../T';
import ConfirmationModal from '../ConfirmationModal';
import ConsentTab, { ConsentTabHandle } from './ConsentTab';
import InstructionsTab, { InstructionsTabHandle } from './InstructionsTab';
import ProblemsTab, { ProblemsTabHandle } from './ProblemsTab';
import { addMeasuredValueReading, saveTreatment, hasMeasuredValueReadings, getTreatmentCount, getNextTreatmentNumber, requestMissingProblem } from '../../firebase/patient';
import { getQuestionnaire } from '../../firebase/questionnaire';
import { Questionnaire } from '../../types/questionnaire';
import { evaluateGroupVisibility } from '../../utils/questionnaireUtils';
import MeasuresHistoryTab from './MeasuresHistoryTab';
import DocumentsTab from './DocumentsTab';
import ProtocolSelection, { ProtocolSelectionDraft } from '../ProtocolSelection';
import { Check, History, Lightbulb, X } from 'lucide-react';
import KnowledgePage from '../Knowledge/KnowledgePage';
import { StepHeaderSlotContext } from './StepHeaderSlot';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import TreatmentExecution from '../TreatmentExecution';
import SessionOpening, { SessionOpeningData } from './SessionOpening';
import TreatmentFeedback from './TreatmentFeedback';
import FreeProtocolPointSelection from '../FreeProtocolPointSelection';
import PostStingScreen from '../PostStingScreen';
import { Protocol } from '../../types/protocol';
import { VitalSigns, TreatmentSession } from '../../types/treatmentSession';
import { StingPoint } from '../../types/apipuncture';
import { StungPointCounts } from '../../utils/pointSide';
import { AppUser } from '../../types/user';
import { getLatestTreatment } from '../../firebase/patient';
import { logAction } from '../../services/auditLogService';
import AppointmentsTab from '../Appointments/AppointmentsTab';
import BookNextSession from '../Appointments/BookNextSession';
import { AppointmentPlan } from '../../types/appointments';
import { getEffectiveAppointmentPlan, getReminderChannelOptions, validateAppointmentPlan } from '../../utils/appointments/plan';
import { hasTreatmentToday } from '../../services/appointmentService';
import { MeasureReading } from '../../utils/measures/measureInput';

// ─── Tab key type ────────────────────────────────────────────────────────────
type TabKey =
    | 'personal'
    | 'questionnaire'
    | 'consent'
    | 'instructions'
    | 'problems'
    | 'documents'
    | 'appointments'
    | 'treatments'
    | 'measures';

type ViewState = 'tabs' | 'sessionOpening' | 'problemSelection' | 'freeSelection' | 'treatmentExecution' | 'treatmentFeedback' | 'postSting';

const TAB_ORDER: TabKey[] = [
    'personal',
    'questionnaire',
    'instructions',
    'consent',
    'documents',
    'problems',
    'appointments',
    'treatments',
    'measures',
];

// These 5 tabs must all be saved before "Start New Treatment" is enabled (UX-1).
// The set is by name, not position: Documents now sits between Consent and Problems.
const FIRST_FIVE: TabKey[] = ['personal', 'questionnaire', 'instructions', 'consent', 'problems'];

// Sums counters per point across rounds, rather than overwriting, so a point stung again
// in a later protocol round doesn't lose the counts recorded in an earlier round.
const mergeStungPointCounts = (
    prev: Record<string, StungPointCounts>,
    round: Record<string, StungPointCounts>
): Record<string, StungPointCounts> => {
    const merged = { ...prev };
    for (const [id, counts] of Object.entries(round)) {
        const existing = merged[id] ?? { left: 0, right: 0, single: 0 };
        merged[id] = {
            left: existing.left + counts.left,
            right: existing.right + counts.right,
            single: existing.single + counts.single,
        };
    }
    return merged;
};

// ─── Props ────────────────────────────────────────────────────────────────────
interface PatientIntakeProps {
    patient: Partial<JoinedPatientData>;
    user: AppUser;
    onSave: (patientData: any) => Promise<boolean>;
    onUpdate: (patientData: any) => Promise<boolean>;
    onClose: () => void;
    saveStatus: 'idle' | 'saving' | 'success' | 'error';
    errorMessage: string;
    initialViewState?: ViewState;
    initialTab?: TabKey;
    onTreatmentComplete?: () => void;
    /** Appointments tab "Open in calendar": leaves the intake for the Calendar on that week. */
    onOpenCalendar?: (date: Date) => void;
}

// ─── Component ───────────────────────────────────────────────────────────────
const PatientIntake: React.FC<PatientIntakeProps> = ({
    patient,
    user,
    onSave,
    onUpdate,
    onClose,
    saveStatus,
    errorMessage,
    initialViewState,
    initialTab,
    onTreatmentComplete,
    onOpenCalendar,
}) => {
    // ── State ─────────────────────────────────────────────────────────────────
    const { language: currentLang } = useTranslationContext();
    // Default language for a patient's invitations and reminders: the caretaker's language (spec §8).
    const appointmentFallbackLanguage = user.preferredLanguage || currentLang;
    const [activeTab, setActiveTab] = useState<TabKey>(initialTab ?? 'personal');
    const [viewState, setViewState] = useState<ViewState>(initialViewState ?? 'tabs');
    const [savedTabs, setSavedTabs] = useState<Set<TabKey>>(new Set());
    // Treatments recorded for this patient (null until counted / new patient). Appointments tab:
    // "sessions done", and planned sessions may not be fewer than this.
    const [recordedTreatmentCount, setRecordedTreatmentCount] = useState<number | null>(null);
    // "Open in calendar" with unsaved changes: the date waits here until the caretaker confirms.
    const [pendingCalendarDate, setPendingCalendarDate] = useState<Date | null>(null);
    // "This patient already had a treatment today. Start another one?" (warn, never block).
    const [showSameDayGuard, setShowSameDayGuard] = useState(false);
    const [isDirty, setIsDirty] = useState(false);

    // Guard modal states
    const [showCloseGuard, setShowCloseGuard] = useState(false);       // UX-2
    const [showTreatmentGuard, setShowTreatmentGuard] = useState(false); // UX-6
    const [showAbortTreatmentGuard, setShowAbortTreatmentGuard] = useState(false);
    const [showTreatmentErrorGuard, setShowTreatmentErrorGuard] = useState(false);
    const [pendingTab, setPendingTab] = useState<TabKey | null>(null);
    const [selectedProtocol, setSelectedProtocol] = useState<Protocol | null>(null);
    const [selectedProblemId, setSelectedProblemId] = useState<string | null>(null);
    const [sessionOpeningData, setSessionOpeningData] = useState<SessionOpeningData | null>(null);

    // Active problems from patient record for this session.
    // Prefer sessionOpeningData.problems once Session Opening has been completed, since
    // it reflects any problem the caretaker quick-added there (not yet saved to patient.medicalRecord).
    const activeProblems = useMemo(() =>
        (sessionOpeningData?.problems || patient.medicalRecord?.problems || []).filter((p: any) => p.problemStatus === 'Active'),
        [sessionOpeningData?.problems, patient.medicalRecord?.problems]
    );

    const [freeProtocolPoints, setFreeProtocolPoints] = useState<StingPoint[]>([]);
    const [usedProtocolIds, setUsedProtocolIds] = useState<string[]>([]);
    const [usedProblemIds, setUsedProblemIds] = useState<string[]>([]);
    const [isSensitivitySession, setIsSensitivitySession] = useState(false);
    const [accumulatedStungPoints, setAccumulatedStungPoints] = useState<Record<string, StungPointCounts>>({});
    const accumulatedStungPointIds = useMemo(() => Object.keys(accumulatedStungPoints), [accumulatedStungPoints]);
    const [sessionIsSensitivityTest, setSessionIsSensitivityTest] = useState(false);
    const [freeProtocolUsed, setFreeProtocolUsed] = useState(false);
    const [selectedAdhocProtocol, setSelectedAdhocProtocol] = useState<Protocol | null>(null);
    // Entries of the protocol-selection page, kept so Back from the next page shows them again.
    // Cleared when a new round starts ("Another Protocol").
    const [protocolSelectionDraft, setProtocolSelectionDraft] = useState<ProtocolSelectionDraft | null>(null);
    // Index of the current protocol round, fixed when the round's first "Start Treatment" saves its
    // pre-treatment reading. Going Back and starting again in the same round reuses it, so the reading
    // is overwritten instead of duplicated. Cleared when the next round begins.
    // Treatment history next to the treatment: side by side on wide screens (if the user chose it),
    // otherwise in a slide-over panel opened from the stepper bar.
    // Laptop and wider: a screen's title and Back button sit in the stepper bar (see StepHeaderSlot)
    const stepHeaderInStepper = useMediaQuery('(min-width: 769px) and (min-height: 501px)');
    const [stepHeaderSlot, setStepHeaderSlot] = useState<HTMLElement | null>(null);
    // One overlay slot over the treatment: History or Knowledge (never both)
    const [openPane, setOpenPane] = useState<'history' | 'knowledge' | null>(null);
    const [knowledgeMounted, setKnowledgeMounted] = useState(false); // stays mounted once opened, keeps its position
    const isHistoryOpen = openPane === 'history';
    const isKnowledgeOpen = openPane === 'knowledge';
    const isPaneOpen = openPane !== null;
    const setIsHistoryOpen = (update: boolean | ((open: boolean) => boolean)) =>
        setOpenPane(p => ((typeof update === 'function' ? update(p === 'history') : update) ? 'history' : null));
    const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
    const currentRoundRef = useRef<{ treatmentId: string | undefined; index: number } | null>(null);
    const getRoundIndex = (treatmentId: string | undefined): number => {
        const current = currentRoundRef.current;
        if (current && current.treatmentId === treatmentId) return current.index;
        currentRoundRef.current = { treatmentId, index: usedProtocolIds.length };
        return usedProtocolIds.length;
    };
    const [showTreatmentSavedModal, setShowTreatmentSavedModal] = useState(false);
    const [isTransitioning, setIsTransitioning] = useState(false);

    const [appConfig, setAppConfig] = useState<any>(null);
    // Same rule as App.tsx: on unless an admin turned it off in App Settings
    const knowledgeEnabled = appConfig?.knowledgeSettings?.enabled !== false;
    const [isLoading, setIsLoading] = useState(false);
    const [treatmentSaveStatus, setTreatmentSaveStatus] = useState<'idle' | 'saving' | 'success' | 'error'>('idle');
    const [treatmentErrorMessage, setTreatmentErrorMessage] = useState<string | null>(null);
    const [latestTreatment, setLatestTreatment] = useState<TreatmentSession | null>(null);
    const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
    const [showExitGuard, setShowExitGuard] = useState(false);
    const [questionnaire, setQuestionnaire] = useState<Questionnaire | null>(null);

    // Feature Modals
    const [showMissingProblemSuccessModal, setShowMissingProblemSuccessModal] = useState(false);
    const [showMissingProblemErrorModal, setShowMissingProblemErrorModal] = useState(false);

    const consentTabRef = useRef<ConsentTabHandle>(null);
    const instructionsTabRef = useRef<InstructionsTabHandle>(null);
    const problemsTabRef = useRef<ProblemsTabHandle>(null);

    // Translation labels
    const tPersonal = useT('Personal Details');
    const tQuestionnaire = useT('Questionnaire');
    const tConsent = useT('Consent');
    const tInstructions = useT('Guidelines');
    const tProblems = useT('Problems');
    const tTreatments = useT('Treatments History');
    const tMeasures = useT('Measures History');
    const tDocuments = useT('Documents');
    const tAppointments = useT('Appointments');
    const tStartNewTreatment = useT('Start New Treatment');
    const tUpdate = useT('Update');
    const tNextStep = useT('Next Step');
    const tDone = useT('Done');
    const tTreatmentFeedback = useT('Treatment Feedback');
    const tHistoryPaneLabel = useT('Treatment history');
    const tClose = useT('Close');
    const tKnowledgePaneLabel = useT('Knowledge');
    const tSaveError = useT('Failed to save signed document. Please check your connection and try again.');
    const tTreatmentSaved = useT('Treatment Saved');
    const tOK = useT('OK');
    const tRequestSuccess = useT('Request sent successfully. The administrator will look into it.');
    const tRequestFail = useT('Failed to send request. Point names may contains invalid characters or connection issue.');
    const tProblemDescriptionPrompt = useT('Please describe the problem you need to treat:');

    const tabLabels: Record<TabKey, string> = {
        personal: tPersonal,
        questionnaire: tQuestionnaire,
        consent: tConsent,
        instructions: tInstructions,
        problems: tProblems,
        documents: tDocuments,
        appointments: tAppointments,
        treatments: tTreatments,
        measures: tMeasures,
    };

    // ── Patient data ──────────────────────────────────────────────────────────
    const initializePatientData = (p: Partial<JoinedPatientData>): Partial<JoinedPatientData> => ({
        ...p,
        fullName: p.fullName ?? '',
        identityNumber: p.identityNumber ?? '',
        email: p.email ?? '',
        mobile: p.mobile ?? '',
        birthDate: p.birthDate ?? '',
        profession: p.profession ?? '',
        address: p.address ?? '',
        caretakerId: p.caretakerId ?? user.uid,
        medicalRecord: p.medicalRecord ?? {},
        questionnaireResponse: p.questionnaireResponse,
    });

    const [patientData, setPatientData] = useState<Partial<JoinedPatientData>>(
        initializePatientData(patient)
    );
    const [tabsWithAttemptedSubmit, setTabsWithAttemptedSubmit] = useState<Set<TabKey>>(new Set());
    const [globalAttemptedSubmit, setGlobalAttemptedSubmit] = useState(false);

    // The treatment history always starts closed: it closes when the step changes, and on Esc
    useEffect(() => {
        setOpenPane(null);
    }, [viewState]);

    useEffect(() => {
        if (!isPaneOpen) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                setOpenPane(null);
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [isPaneOpen]);

    useEffect(() => {
        const data = initializePatientData(patient);
        setPatientData(data);
        // Load questionnaire
        getQuestionnaire("apitherapy").then(q => {
            setQuestionnaire(q);
            if (q) {
                setPatientData(prev => {
                    const updatedQuestionnaireResponse = {
                        ...(prev.questionnaireResponse || {}),
                        domain: q.domain,
                        version: q.versionNumber
                    };
                    return { ...prev, questionnaireResponse: updatedQuestionnaireResponse as any };
                });
            }
        });

        // Load appConfig for sensitivity test settings
        getDoc(doc(db, 'cfg_app_config', 'main')).then(snap => {
            if (snap.exists()) setAppConfig(snap.data());
        }).catch(() => { /* non-critical */ });

        // Load latest treatment for feedback button visibility (UX-9)
        if (patient.id) {
            getLatestTreatment(patient.id).then(setLatestTreatment);
        } else {
            setLatestTreatment(null);
        }
    }, [patient]);

    // Auto-initialize sessionOpeningData if starting from dashboard (UX-1)
    useEffect(() => {
        if (initialViewState === 'sessionOpening' && !sessionOpeningData && patient.id) {
            setIsLoading(true);
            getNextTreatmentNumber(patient.id).then(nextNumber => {
                setSessionOpeningData({
                    patientReport: '',
                    preTreatmentVitals: {},
                    problems: patient.medicalRecord?.problems || [],
                    treatmentNumber: nextNumber
                });
                setIsLoading(false);
            }).catch(err => {
                console.error("Error auto-initializing sessionOpeningData:", err);
                setIsLoading(false);
            });
        }
    }, [initialViewState, patient.id]);

    useEffect(() => {
        const checkSavedStatus = async () => {
            const data = patientData;
            const updatedSaved = new Set<TabKey>();

            // 1. Personal Details
            if (data.fullName && data.identityNumber && data.mobile) {
                updatedSaved.add('personal');
            }

            // 2. Questionnaire
            const qResponse = (data.questionnaireResponse || {}) as any;
            const hasAnswers = Object.keys(qResponse).some(
                key => key !== 'domain' && key !== 'version' && key !== 'signature' && key !== 'patientId' && key !== 'createdTimestamp' && key !== 'updatedTimestamp' && qResponse[key] !== undefined
            );
            if (hasAnswers) {
                updatedSaved.add('questionnaire');
            }

            // 3. Consent
            if (data.medicalRecord?.consentSignedUrl) {
                updatedSaved.add('consent');
            }

            // 4. Instructions
            if (data.medicalRecord?.treatmentInstructionsSignedUrl) {
                updatedSaved.add('instructions');
            }

            // 5. Problems & Protocols
            if (data.medicalRecord?.problems && data.medicalRecord.problems.length > 0) {
                updatedSaved.add('problems');
            }

            // 5a. Appointments (plan set)
            if (typeof data.appointmentPlan?.plannedSessions === 'number') {
                updatedSaved.add('appointments');
            }

            // 6. Treatments & 7. Measures (Keep current state if not changed by data)
            if (patient.id) {
                const treatmentCount = await getTreatmentCount(patient.id);
                setRecordedTreatmentCount(treatmentCount);
                if (treatmentCount > 0) {
                    updatedSaved.add('treatments');
                }
                const hasReadings = await hasMeasuredValueReadings(patient.id);
                if (hasReadings) {
                    updatedSaved.add('measures');
                }
            }

            setSavedTabs(updatedSaved);
        };

        checkSavedStatus();
    }, [patientData, patient.id]);

    // ── Handlers ──────────────────────────────────────────────────────────────
    const handleDataChange = (data: Partial<JoinedPatientData>, isInternal: boolean = false) => {
        setPatientData(data);
        if (!isInternal) {
            setIsDirty(true);
        }
    };

    const markTabSaved = (tab: TabKey) => {
        setSavedTabs(prev => new Set(prev).add(tab));
        setIsDirty(false);
    };

    const isTabValid = (tab: TabKey): boolean => {
        if (tab === 'personal') {
            const d = patientData;
            return !!(d.fullName?.trim() && d.identityNumber?.trim() && d.mobile?.trim() && d.birthDate && d.gender);
        }
        if (tab === 'questionnaire') {
            if (!questionnaire) return true;
            const qResponse = (patientData.questionnaireResponse || {}) as any;

            // Determine which groups are visible for this patient
            const visibleGroupIds = new Set(
                (questionnaire.groups || []).filter(g => evaluateGroupVisibility(g, patientData as any)).map(g => g.id)
            );

            // Only validate questions that are visible (no group, or group is visible)
            const visibleQuestions = questionnaire.questions.filter(
                q => !q.groupId || visibleGroupIds.has(q.groupId)
            );

            return visibleQuestions.every(q => {
                const answer = qResponse[q.name];
                if (q.type === 'boolean') {
                    return answer === true || answer === false;
                }
                if (q.required) {
                    return answer !== undefined && answer !== null && answer !== '';
                }
                return true;
            });
        }
        if (tab === 'problems') {
            return (patientData.medicalRecord?.problems?.length ?? 0) > 0;
        }
        if (tab === 'appointments') {
            const plan = getEffectiveAppointmentPlan(patientData, appConfig, appointmentFallbackLanguage);
            return Object.keys(validateAppointmentPlan(plan, getReminderChannelOptions(appConfig, patientData), recordedTreatmentCount)).length === 0;
        }
        return true;
    };

    // Stores the effective appointment plan on save: always from the Appointments tab (so the
    // defaults shown are persisted), and on a new patient's first save (spec: new patients get
    // the reminders default from settings).
    const withAppointmentPlan = async (data: Partial<JoinedPatientData>, fromAppointmentsTab: boolean): Promise<Partial<JoinedPatientData>> => {
        if (fromAppointmentsTab || (!data.id && !data.appointmentPlan)) {
            return { ...data, appointmentPlan: getEffectiveAppointmentPlan(data, appConfig, appointmentFallbackLanguage) };
        }
        // Saving another tab of an existing patient: write back the plan as stored now, not this
        // screen's copy. The server may have changed it meanwhile (a walk-in adds 1 to planned
        // sessions, Step 6), and every Update writes the whole patient document.
        if (data.id) {
            try {
                const snap = await getDoc(doc(db, 'patients', data.id));
                const stored = snap.data()?.appointmentPlan;
                if (stored) return { ...data, appointmentPlan: stored };
            } catch (err) {
                console.error('Reading the stored appointment plan failed:', err);
            }
        }
        return data;
    };

    // Opening the Appointments tab shows the stored plan (e.g. +1 planned after a walk-in),
    // unless the caretaker has unsaved edits on screen.
    useEffect(() => {
        if (activeTab !== 'appointments' || !patient.id || isDirty) return;
        let cancelled = false;
        getDoc(doc(db, 'patients', patient.id)).then(snap => {
            const stored = snap.data()?.appointmentPlan;
            if (!cancelled && stored) setPatientData(prev => ({ ...prev, appointmentPlan: stored }));
        }).catch(err => console.error('Refreshing the appointment plan failed:', err));
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, patient.id]);

    const handleUpdate = async (): Promise<boolean> => {
        setTabsWithAttemptedSubmit(prev => new Set(prev).add(activeTab));
        if (!isTabValid(activeTab)) {
            console.log('PatientIntake: Validation failed for tab', activeTab);
            return false;
        }

        let finalData = await withAppointmentPlan({ ...patientData }, activeTab === 'appointments');

        if (activeTab === 'consent' && consentTabRef.current) {
            try {
                const signatureUrl = await consentTabRef.current.onSave();
                if (!signatureUrl) return false;

                finalData = {
                    ...finalData,
                    medicalRecord: {
                        ...(finalData.medicalRecord || {}),
                        consentSignedUrl: signatureUrl
                    }
                };
                setPatientData(finalData);
            } catch (err) {
                console.error('Failed to save consent:', err);
                setShowTreatmentErrorGuard(true);
                setTreatmentErrorMessage(tSaveError);
                return false;
            }
        }

        if (activeTab === 'instructions' && instructionsTabRef.current) {
            try {
                const signatureUrl = await instructionsTabRef.current.onSave();
                if (!signatureUrl) return false;

                finalData = {
                    ...finalData,
                    medicalRecord: {
                        ...(finalData.medicalRecord || {}),
                        treatmentInstructionsSignedUrl: signatureUrl
                    }
                };
                setPatientData(finalData);
            } catch (err) {
                console.error('Failed to save guidelines:', err);
                setShowTreatmentErrorGuard(true);
                setTreatmentErrorMessage(tSaveError);
                return false;
            }
        }

        if (activeTab === 'problems' && problemsTabRef.current) {
            const readings = problemsTabRef.current.getReadings();
            if (problemsTabRef.current.isDirty && readings.length > 0) {
                finalData = { ...finalData, pendingReadings: readings };
            }
        }

        const success = await onUpdate(finalData);
        if (success) {
            if (problemsTabRef.current) {
                problemsTabRef.current.clearDirty();
            }
            markTabSaved(activeTab);
            if (patientData.id) {
                if (activeTab === 'problems') {
                    // Counts only: which problems a patient has is clinical data and is not stored in the log
                    const oldProblems = patient.medicalRecord?.problems || [];
                    const newProblems = finalData.medicalRecord?.problems || [];
                    const oldIds = new Set(oldProblems.map((p: any) => p.problemId));
                    const newIds = new Set(newProblems.map((p: any) => p.problemId));
                    const added = newProblems.filter((p: any) => !oldIds.has(p.problemId)).length;
                    const removed = oldProblems.filter((p: any) => !newIds.has(p.problemId)).length;
                    logAction(user, {
                        category: 'patientIntake',
                        action: 'update',
                        entityType: 'patient',
                        entityId: patientData.id,
                        patientId: patientData.id,
                        detail: added || removed
                            ? `problems: ${added} added, ${removed} removed`
                            : 'problems (no changes)',
                    });
                } else {
                    logAction(user, {
                        category: 'patientIntake',
                        action: 'update',
                        entityType: 'patient',
                        entityId: patientData.id,
                        patientId: patientData.id,
                        detail: activeTab,
                    });
                }
            }
        }
        return success;
    };

    // Save (new patient last step → full submission)
    const handleCompleteSubmission = async () => {
        setGlobalAttemptedSubmit(true);

        const mandatoryTabs: TabKey[] = ['personal', 'questionnaire', 'instructions', 'consent', 'problems'];
        const firstInvalidTab = mandatoryTabs.find(tab => !isTabValid(tab));

        if (firstInvalidTab) {
            console.log('PatientIntake: Validation failed for registration on tab', firstInvalidTab);
            setActiveTab(firstInvalidTab); // Direct user to the first error
            return;
        }

        let finalData = await withAppointmentPlan({ ...patientData }, activeTab === 'appointments');

        if (activeTab === 'consent' && consentTabRef.current) {
            const signatureUrl = await consentTabRef.current.onSave();
            if (!signatureUrl) return;

            finalData = {
                ...finalData,
                medicalRecord: {
                    ...(finalData.medicalRecord || {}),
                    consentSignedUrl: signatureUrl
                }
            };
            setPatientData(finalData);
        }

        if (activeTab === 'problems' && problemsTabRef.current) {
            const readings = problemsTabRef.current.getReadings();
            if (readings.length > 0) {
                finalData = { ...finalData, pendingReadings: readings };
            }
        }

        await onSave(finalData);
        if (problemsTabRef.current) {
            problemsTabRef.current.clearDirty();
        }
        markTabSaved(activeTab);
    };

    // Tab navigation: advance to next tab
    const handleNextTab = async () => {
        // If we are on a mandatory tab, or if isDirty,
        // we should attempt to update/validate before moving.
        if (FIRST_FIVE.includes(activeTab) || isDirty) {
            const success = await handleUpdate();
            if (!success) return; // Stay on current tab if validation fails
        }

        const idx = TAB_ORDER.indexOf(activeTab);
        if (idx < TAB_ORDER.length - 1) {
            setActiveTab(TAB_ORDER[idx + 1]);
        }
    };

    // Tab click — guard if currently in treatment view (UX-6)
    const handleTabClick = (tab: TabKey) => {
        if (viewState !== 'tabs' && isDirty) {
            setPendingTab(tab);
            setShowTreatmentGuard(true);
            return;
        }
        if (viewState !== 'tabs') {
            setSelectedProtocol(null);
        }
        setViewState('tabs');
        setActiveTab(tab);
        if (patientData.id) {
            logAction(user, {
                category: 'patientIntake',
                action: 'view',
                entityType: 'patient',
                entityId: patientData.id,
                patientId: patientData.id,
                detail: tab,
            });
        }
    };

    // Step 5: Start New Treatment → now goes to sessionOpening
    const handleStartNewTreatment = async (confirmedSameDay = false) => {
        if (viewState !== 'tabs' && isDirty) {
            setShowAbortTreatmentGuard(true);
            return;
        }
        // Appointments Step 6: warn (never block) when this patient already had a treatment today.
        // Read fresh: a treatment may have been finished in this same intake session.
        if (!confirmedSameDay && patient.id) {
            const already = await hasTreatmentToday(patient.id).catch(() => false);
            if (already) {
                setShowSameDayGuard(true);
                return;
            }
        }

        setIsLoading(true);
        let nextTreatmentNumber = 1;
        try {
            if (patient.id) {
                nextTreatmentNumber = await getNextTreatmentNumber(patient.id);
            }
        } catch (err) {
            console.error("Error fetching treatment count:", err);
        }

        // Reset session accumulation state
        setSessionOpeningData({
            patientReport: '',
            preTreatmentVitals: {},
            problems: patientData.medicalRecord?.problems || [],
            treatmentNumber: nextTreatmentNumber
        });
        setSelectedProtocol(null);
        setSelectedProblemId(null);
        setIsSensitivitySession(false);
        setFreeProtocolPoints([]);
        setTreatmentSaveStatus('idle');
        setLastSavedAt(null);
        setUsedProblemIds([]);
        setUsedProtocolIds([]);
        setAccumulatedStungPoints({});
        setIsLoading(false);
        setViewState('sessionOpening');
    };


    const handleSessionOpeningComplete = async (data: SessionOpeningData) => {
        if (!patient.id) return;

        // UX-1: Use sequence-based ID if new, or reuse existing if resuming
        let generatedTreatmentId = data.generatedTreatmentId;
        let treatmentNumber = data.treatmentNumber;
        const count = await getTreatmentCount(patient.id);

        if (!generatedTreatmentId) {
            // The next free number, not count + 1: a missing treatment would make count + 1
            // name an existing one, and the save would then write over it.
            treatmentNumber = await getNextTreatmentNumber(patient.id);
            generatedTreatmentId = `${patient.id}_${treatmentNumber}`;
        }

        setSessionOpeningData({ ...data, generatedTreatmentId, treatmentNumber });
        console.log('PatientIntake: Session opening complete', { generatedTreatmentId, treatmentNumber });

        // Fetch live config to avoid race condition where appConfig state may not yet be loaded
        let liveConfig: any = null;
        try {
            const configSnap = await getDoc(doc(db, 'cfg_app_config', 'main'));
            if (configSnap.exists()) liveConfig = configSnap.data();
        } catch { /* non-critical */ }
        const sensitivityThreshold = liveConfig?.treatmentSettings?.initialSensitivityTestTreatments ?? 0;

        // Save (or update) initial incomplete draft to DB
        try {
            await saveTreatment(patient.id as string, {
                status: 'Incomplete',
                patientId: patient.id as string,
                caretakerId: user.uid,
                patientReport: data.patientReport,
                preTreatmentVitals: data.preTreatmentVitals,
                preTreatmentImage: data.preTreatmentImage,
                preTreatmentMeasureReadingId: undefined,
                isSensitivityTest: count < sensitivityThreshold,
                treatmentNumber: treatmentNumber,
                protocolIds: [],
                problemIds: [],
                stungPoints: {},
            }, generatedTreatmentId);
            setLastSavedAt(new Date());
            logAction(user, {
                category: 'patient',
                action: 'create',
                entityType: 'treatment',
                entityId: generatedTreatmentId,
                patientId: patientData.id,
                detail: `treatment ${treatmentNumber}`,
            });
        } catch (err) {
            console.error('Failed to save initial draft:', err);
        }

        // Sensitivity shortcut removed - now all sessions route to ProtocolSelection first.
        // This allows ProtocolSelection (Scenario 4) to handle the required sensitivity protocol choice.
        setViewState('problemSelection');
    };


    const handleProtocolSelect = async (protocolIds: string[], problemIds: string[], measureReadings: MeasureReading[]) => {
        if (protocolIds.length === 0) return;
        setIsTransitioning(true);
        setIsLoading(true);
        try {
            // 1. Save measure readings — unique ID per protocol round so rounds don't overwrite each other
            let preTreatmentMeasureReadingId = sessionOpeningData?.preTreatmentMeasureReadingId;
            if (measureReadings.length > 0 && sessionOpeningData) {
                const roundIndex = getRoundIndex(sessionOpeningData.generatedTreatmentId); // 0 for first round, 1 for second, etc.
                const readingDocId = `${sessionOpeningData.generatedTreatmentId}_pre_r${roundIndex}`;
                preTreatmentMeasureReadingId = await addMeasuredValueReading(patient.id as string, {
                    patientId: patient.id as string,
                    treatmentId: sessionOpeningData.generatedTreatmentId,
                    readings: measureReadings,
                    usedMeasureIds: measureReadings.map(r => r.measureId),
                    event: 'pre',
                    note: sessionOpeningData.patientReport,
                }, readingDocId);

                setSessionOpeningData(prev => prev ? { ...prev, preTreatmentMeasureReadingId } : null);
            }

            // 2. Load protocols
            const protocols: Protocol[] = [];
            for (const id of protocolIds) {
                const snap = await getDoc(doc(db, 'cfg_protocols', id));
                if (snap.exists()) {
                    protocols.push({ id: snap.id, ...snap.data() } as Protocol);
                }
            }

            if (protocols.length > 0) {
                // Detect type flags from the actual protocol data (source of truth)
                const hasSensitivity = protocols.some(p => (p as any).type === 'sensitivity');
                const hasAdhoc = protocols.some(p => (p as any).type === 'ad-hoc' || (p as any).isAdhoc);
                if (hasSensitivity) setSessionIsSensitivityTest(true);
                if (hasAdhoc) setFreeProtocolUsed(true);
                // Compute the definitive flag for the save below using local vars (state updates are async)
                const isSensTest = sessionIsSensitivityTest || hasSensitivity;
                const isFreeProto = freeProtocolUsed || hasAdhoc;

                if (protocols.length === 1) {
                    setSelectedProtocol(protocols[0]);
                } else {
                    const merged: Protocol = {
                        id: 'merged_' + protocolIds.join('_').substring(0, 50),
                        name: {
                            en: protocols.map(p => typeof p.name === 'string' ? p.name : p.name?.en || '').join(' + '),
                            he: protocols.map(p => typeof p.name === 'string' ? p.name : p.name?.he || '').join(' + ')
                        },
                        directive: {
                            en: protocols.map(p => typeof p.directive === 'string' ? p.directive : (p.directive as any)?.en || '').filter(Boolean).join('\n\n'),
                            he: protocols.map(p => typeof p.directive === 'string' ? p.directive : (p.directive as any)?.he || '').filter(Boolean).join('\n\n')
                        },
                        description: {
                            en: protocols.map(p => typeof p.description === 'string' ? p.description : p.description?.en || '').join(' + '),
                            he: protocols.map(p => typeof p.description === 'string' ? p.description : p.description?.he || '').join(' + ')
                        },
                        rationale: {
                            en: protocols.map(p => typeof p.rationale === 'string' ? p.rationale : p.rationale?.en || '').join(' + '),
                            he: protocols.map(p => typeof p.rationale === 'string' ? p.rationale : p.rationale?.he || '').join(' + ')
                        },
                        points: protocols.flatMap(p => p.points || []),
                        type: 'standard',
                        status: 'active',
                        reference_count: 0,
                        measureIds: [...new Set(protocols.flatMap(p => p.measureIds || []))]
                    };
                    setSelectedProtocol(merged);
                }

                setUsedProtocolIds(prev => [...new Set([...prev, ...protocolIds])]);
                setUsedProblemIds(prev => [...new Set([...prev, ...problemIds])]);

                // 3. Save treatment record
                if (sessionOpeningData) {
                    await saveTreatment(patient.id as string, {
                        status: 'Incomplete',
                        patientId: patient.id as string,
                        caretakerId: user.uid,
                        patientReport: sessionOpeningData.patientReport,
                        preTreatmentVitals: sessionOpeningData.preTreatmentVitals,
                        preTreatmentImage: sessionOpeningData.preTreatmentImage,
                        preTreatmentMeasureReadingId,
                        isSensitivityTest: isSensTest,
                        freeProtocolUsed: isFreeProto,
                        treatmentNumber: sessionOpeningData.treatmentNumber,
                        protocolIds: Array.from(new Set([...usedProtocolIds, ...protocolIds])),
                        problemIds: Array.from(new Set([...usedProblemIds, ...problemIds])),
                        stungPoints: accumulatedStungPoints,
                    }, sessionOpeningData.generatedTreatmentId);
                }

                // Clear transitioning BEFORE changing view so overlay doesn't flash on TreatmentExecution
                setIsTransitioning(false);
                setHistoryRefreshKey(k => k + 1); // the treatment in progress was just saved
                setViewState('treatmentExecution');
            }
        } catch (error) {
            console.error('Error loading protocols:', error);
            setTreatmentErrorMessage(error instanceof Error ? error.message : 'Failed to load protocols');
            setShowTreatmentErrorGuard(true);
        } finally {
            setIsLoading(false);
            setIsTransitioning(false);
        }
    };

    const handleFreePointsSelected = (points: StingPoint[]) => {
        // Keep freeProtocolPoints: empty = proximity tap, non-empty = pre-selected points
        setFreeProtocolPoints(points);
        setSelectedProtocol(null); // No standard protocol — proximity tap or custom points mode
        setSelectedProblemId(null);
        setViewState('treatmentExecution');
    };

    const handleTargetedPainSelect = async (protocol: Protocol, measureReadings: MeasureReading[] = [], problemId?: string) => {
        setSelectedAdhocProtocol(protocol);
        setFreeProtocolUsed(true);

        // Save measures if present
        if (measureReadings.length > 0 && sessionOpeningData) {
            try {
                const roundIndex = getRoundIndex(sessionOpeningData.generatedTreatmentId);
                const readingDocId = `${sessionOpeningData.generatedTreatmentId}_pre_r${roundIndex}`;
                await addMeasuredValueReading(patient.id as string, {
                    treatmentId: sessionOpeningData.generatedTreatmentId,
                    readings: measureReadings,
                    usedMeasureIds: measureReadings.map(m => m.measureId),
                    event: 'pre',
                    protocolId: protocol.id,
                    problemId: problemId
                }, readingDocId);
            } catch (err) {
                console.error("Failed to save ad-hoc pre-treatment measures", err);
            }
        }

        // Register targeted pain protocol ID and problem ID so they are saved to the treatment document
        setUsedProtocolIds(prev => [...new Set([...prev, protocol.id])]);
        if (problemId) {
            setUsedProblemIds(prev => [...new Set([...prev, problemId])]);
        }
        setViewState('freeSelection');
    };

    const handleRoundComplete = async (_roundStungPointIds: string[], roundStungPointCounts: Record<string, StungPointCounts>) => {
        // Called when user clicks "Another Protocol"
        if (!patient.id || !sessionOpeningData) return;

        try {
            // Buffer the points from this round
            setAccumulatedStungPoints(prev => mergeStungPointCounts(prev, roundStungPointCounts));

            // Track protocols used
            if (selectedProtocol) {
                setUsedProtocolIds(prev => [...new Set([...prev, selectedProtocol.id])]);
            }

            // Clear the targeted pain protocol — next round may select a different one
            setSelectedAdhocProtocol(null);
            setFreeProtocolPoints([]); // Clear custom/free points for next protocol
            setProtocolSelectionDraft(null); // The next round starts with an empty selection
            currentRoundRef.current = null; // ...and gets its own pre-treatment reading

            // Return to problem selection for next protocol
            setViewState('problemSelection');
        } catch (error) {
            console.error('Error transitioning to secondary protocol:', error);
            setTreatmentErrorMessage(error instanceof Error ? error.message : 'Failed to transition to secondary protocol');
            setShowTreatmentErrorGuard(true);
        }
    };

    const handleNextFromStinging = (_roundStungPointIds: string[], roundStungPointCounts: Record<string, StungPointCounts>) => {
        // Called when user clicks "Next Step" in TreatmentExecution
        setAccumulatedStungPoints(prev => mergeStungPointCounts(prev, roundStungPointCounts));

        if (selectedProtocol) {
            setUsedProtocolIds(prev => [...new Set([...prev, selectedProtocol.id])]);
        }

        // Screen 3/4 -> Screen 5
        setViewState('postSting');
    };

    const handlePostStingFinish = async (data: {
        postTreatmentVitals: Partial<VitalSigns>,
        finalVitals: Partial<VitalSigns>,
        finalNotes: string
    }) => {
        if (!patient.id || !sessionOpeningData) return;
        setTreatmentSaveStatus('saving');
        setTreatmentErrorMessage(null);

        try {
            await saveTreatment(patient.id as string, {
                status: 'Completed', // stinger-removal measures are optional, so they don't decide completion
                patientId: patient.id as string,
                caretakerId: user.uid,
                patientReport: sessionOpeningData.patientReport,
                preTreatmentVitals: sessionOpeningData.preTreatmentVitals,
                preTreatmentImage: sessionOpeningData.preTreatmentImage,
                preTreatmentMeasureReadingId: sessionOpeningData.preTreatmentMeasureReadingId,
                isSensitivityTest: sessionIsSensitivityTest,
                protocolIds: usedProtocolIds,
                problemIds: usedProblemIds,
                stungPoints: accumulatedStungPoints,
                postStingingVitals: data.postTreatmentVitals,
                finalVitals: data.finalVitals,
                finalNotes: data.finalNotes,
                freeProtocolUsed: freeProtocolUsed,
            }, sessionOpeningData.generatedTreatmentId);

            setTreatmentSaveStatus('success');
            setIsDirty(false);
            setSessionOpeningData(null);
            setAccumulatedStungPoints({});
            setUsedProtocolIds([]);
            setUsedProblemIds([]);
            setLastSavedAt(null);
            setSessionIsSensitivityTest(false);

            setLatestTreatment({
                id: sessionOpeningData.generatedTreatmentId,
                status: 'Completed', // stinger-removal measures are optional, so they don't decide completion
                patientId: patient.id as string,
                caretakerId: user.uid,
                protocolIds: usedProtocolIds,
                problemIds: usedProblemIds,
                stungPoints: accumulatedStungPoints,
                createdTimestamp: Date.now(),
                patientReport: sessionOpeningData.patientReport,
                finalNotes: data.finalNotes,
                treatmentNumber: sessionOpeningData.treatmentNumber,
            } as any);

            setShowTreatmentSavedModal(true);
            if (onTreatmentComplete) onTreatmentComplete();
        } catch (error) {
            console.error('Error saving final treatment:', error);
            setTreatmentSaveStatus('error');
            setTreatmentErrorMessage(error instanceof Error ? error.message : 'Failed to save treatment');
            setShowTreatmentErrorGuard(true);
        }
    };

    const handleExitIncomplete = async (currentData?: any) => {
        if (currentData && !currentData.nativeEvent && patient.id) {
            setIsLoading(true);
            try {
                // UX-1: Use sequence-based ID if new, or reuse existing if resuming
                const count = await getTreatmentCount(patient.id);
                const nextNumber = currentData.generatedTreatmentId ? 0 : await getNextTreatmentNumber(patient.id);
                const treatmentId = currentData.generatedTreatmentId || `${patient.id}_${nextNumber}`;
                const treatmentNumber = currentData.generatedTreatmentId
                    ? (currentData.treatmentNumber || count + 1)
                    : nextNumber;

                const sensitivityThreshold = appConfig?.treatmentSettings?.initialSensitivityTestTreatments ?? 0;

                let preTreatmentMeasureReadingId = undefined;
                if (currentData.measureReadings && currentData.measureReadings.length > 0) {
                    // UX-2: Derive stable ID for this reading
                    const readingDocId = `${treatmentId}_pre`;
                    preTreatmentMeasureReadingId = await addMeasuredValueReading(patient.id as string, {
                        patientId: patient.id as string,
                        treatmentId: treatmentId,
                        readings: currentData.measureReadings.map((r: any) => ({
                            measureId: r.measureId,
                            value: r.value,
                            compound: r.compound, // compound measures only; undefined is stripped on save
                        })),
                        usedMeasureIds: currentData.usedMeasureIds || [],
                        event: 'pre',
                        note: currentData.patientReport,
                    }, readingDocId);
                }

                await saveTreatment(patient.id as string, {
                    status: 'Incomplete',
                    patientId: patient.id as string,
                    caretakerId: user.uid,
                    patientReport: currentData.patientReport || '',
                    preTreatmentVitals: currentData.preTreatmentVitals || {},
                    preTreatmentImage: currentData.preTreatmentImage,
                    preTreatmentMeasureReadingId,
                    isSensitivityTest: count < sensitivityThreshold,
                    treatmentNumber,
                    protocolIds: [],
                    problemIds: [],
                    stungPoints: {},
                    freeProtocolUsed: false, // initial draft
                }, treatmentId);
            } catch (e) {
                console.error('Failed to sync before exit', e);
            }
            setIsLoading(false);

            // Bypass modal, directly exit
            setShowExitGuard(false);
            setSessionOpeningData(null);
            setSelectedProtocol(null);
            setSelectedProblemId(null);
            setIsSensitivitySession(false);
            setFreeProtocolPoints([]);
            setTreatmentSaveStatus('idle');
            setLastSavedAt(null);
            setUsedProblemIds([]);
            setUsedProtocolIds([]);
            setAccumulatedStungPoints({});
            setFreeProtocolUsed(false);
            setViewState('tabs');
            return;
        }

        setShowExitGuard(true);
    };

    const confirmExit = async () => {
        if (sessionOpeningData && patient.id) {
            setIsLoading(true);
            try {
                await saveTreatment(patient.id as string, {
                    status: 'Incomplete',
                    patientId: patient.id as string,
                    caretakerId: user.uid,
                    patientReport: sessionOpeningData.patientReport,
                    preTreatmentVitals: sessionOpeningData.preTreatmentVitals,
                    preTreatmentImage: sessionOpeningData.preTreatmentImage,
                    preTreatmentMeasureReadingId: sessionOpeningData.preTreatmentMeasureReadingId,
                    isSensitivityTest: sessionIsSensitivityTest,
                    protocolIds: usedProtocolIds,
                    problemIds: usedProblemIds,
                    stungPoints: accumulatedStungPoints,
                    freeProtocolUsed: freeProtocolUsed,
                }, sessionOpeningData.generatedTreatmentId);
            } catch (err) {
                console.error('Failed to sync before exit', err);
            }
            setIsLoading(false);
        }
        setShowExitGuard(false);
        setSessionOpeningData(null);
        setSelectedProtocol(null);
        setSelectedProblemId(null);
        setIsSensitivitySession(false);
        setFreeProtocolPoints([]);
        setTreatmentSaveStatus('idle');
        setLastSavedAt(null);
        setUsedProblemIds([]);
        setUsedProtocolIds([]);
        setAccumulatedStungPoints({});
        setFreeProtocolUsed(false);
        setViewState('tabs');
    };

    const handleResumeTreatment = async (treatment: any) => {
        setIsLoading(true);
        let measureReadings: MeasureReading[] = [];

        // If treatment already has hydrated measuredValues (from HistoryTab), use them.
        // Otherwise (from Dashboard), fetch them using the ID.
        if (treatment.measuredValues && Array.isArray(treatment.measuredValues)) {
            measureReadings = treatment.measuredValues.map((mv: any) => ({
                measureId: mv.measureId,
                value: mv.value,
                compound: mv.compound,
            }));
        } else if (treatment.preTreatmentMeasureReadingId) {
            try {
                const readingSnap = await getDoc(doc(db, 'measured_values', treatment.preTreatmentMeasureReadingId));
                if (readingSnap.exists()) {
                    const data = readingSnap.data();
                    measureReadings = (data.readings || []).map((r: any) => ({
                        measureId: r.measureId,
                        value: r.value,
                        compound: r.compound,
                    }));
                }
            } catch (err) {
                console.error('Failed to fetch measure reading for resume:', err);
            }
        }

        setSessionOpeningData({
            generatedTreatmentId: treatment.id,
            patientReport: treatment.patientReport || '',
            preTreatmentVitals: treatment.preTreatmentVitals || {},
            preTreatmentImage: treatment.preTreatmentImage,
            preTreatmentMeasureReadingId: treatment.preTreatmentMeasureReadingId,
            usedMeasureIds: [],
            measureReadings,
            problems: patientData.medicalRecord?.problems || [],
            treatmentNumber: treatment.treatmentNumber
        });
        setUsedProtocolIds(treatment.protocolIds || (treatment.protocolId ? [treatment.protocolId] : []));
        setUsedProblemIds(treatment.problemIds || (treatment.problemId ? [treatment.problemId] : []));
        setAccumulatedStungPoints(treatment.stungPoints || {});
        setIsSensitivitySession(treatment.isSensitivityTest || false);
        setFreeProtocolUsed(treatment.freeProtocolUsed || false);
        setIsLoading(false);
        setViewState('sessionOpening');
    };

    const handleRequestMissingProblem = async (problemName: string) => {
        try {
            if (!patient.id) throw new Error("Missing patient ID");
            await requestMissingProblem(problemName, patient.id);
            setShowMissingProblemSuccessModal(true);
        } catch (error) {
            console.error('Error requesting missing problem:', error);
            setShowMissingProblemErrorModal(true);
        }
    };

    const handleConfirmSaved = () => {
        setShowTreatmentSavedModal(false);
        setActiveTab('personal');
        setViewState('tabs');
    };

    const handleFeedbackComplete = () => {
        setViewState('tabs');
    };


    // X click — dirty state guard (UX-2)
    const handleXClick = () => {
        if (isDirty) {
            setShowCloseGuard(true);
        } else {
            onClose();
        }
    };

    // UX-1: Start New Treatment gate
    const allFirstFiveSaved = FIRST_FIVE.every(t => savedTabs.has(t));
    const canStartTreatment = !!(patient.id && allFirstFiveSaved && viewState === 'tabs');

    // ── Render helpers ────────────────────────────────────────────────────────
    const isLastTab = activeTab === TAB_ORDER[TAB_ORDER.length - 1];
    const isExistingPatient = !!patient.id;

    const renderTabContent = () => {
        switch (activeTab) {
            case 'personal':
                return (
                    <PersonalDetails
                        patientData={patientData}
                        onDataChange={handleDataChange}
                        showErrors={globalAttemptedSubmit || tabsWithAttemptedSubmit.has('personal')}
                    />
                );
            case 'questionnaire':
                return (
                    <QuestionnaireStep
                        patientData={patientData}
                        onDataChange={handleDataChange}
                        showErrors={globalAttemptedSubmit || tabsWithAttemptedSubmit.has('questionnaire')}
                        questionnaire={questionnaire}
                    />
                );
            case 'consent':
                return <ConsentTab
                    ref={consentTabRef}
                    patientData={patientData}
                    user={user}
                    onDataChange={handleDataChange}
                />;
            case 'instructions':
                return <InstructionsTab
                    ref={instructionsTabRef}
                    patientData={patientData}
                    user={user}
                    onDataChange={handleDataChange}
                />;
            case 'problems':
                return <ProblemsTab
                    ref={problemsTabRef}
                    patientData={patientData as JoinedPatientData}
                    onDataChange={handleDataChange}
                    user={user}
                />;
            case 'documents':
                return <DocumentsTab patientId={patient.id} patientName={patientData.fullName || ''} />;
            case 'appointments':
                if (!patient.id) {
                    return (
                        <div className={styles.placeholderTab}>
                            <p><T>Save the patient first to plan appointments.</T></p>
                        </div>
                    );
                }
                return (
                    <AppointmentsTab
                        patientData={patientData}
                        onDataChange={handleDataChange}
                        appConfig={appConfig}
                        user={user}
                        fallbackLanguage={appointmentFallbackLanguage}
                        sessionsDone={recordedTreatmentCount}
                        savedPlan={patient.appointmentPlan}
                        readOnly={(patient.caretakerId || user.uid) !== user.uid}
                        onOpenCalendar={date => {
                            if (!onOpenCalendar) return;
                            if (isDirty) setPendingCalendarDate(date);
                            else onOpenCalendar(date);
                        }}
                        showErrors={globalAttemptedSubmit || tabsWithAttemptedSubmit.has('appointments')}
                    />
                );
            case 'treatments':
                return (
                    <TreatmentHistory
                        patient={patientData as JoinedPatientData}
                        onBack={() => { }}
                        isTab={true}
                        onResumeTreatment={handleResumeTreatment}
                        onAddFeedback={(treatment) => {
                            setLatestTreatment(treatment);
                            setViewState('treatmentFeedback');
                        }}
                    />
                );
            case 'measures':
                return <MeasuresHistoryTab patientData={patientData as PatientData} />;
            default:
                return (
                    <div className={styles.placeholderTab}>
                        <h2>{tabLabels[activeTab]}</h2>
                        <p><T>Coming Soon</T></p>
                    </div>
                );
        }
    };

    // ── Modal header title (UX-7: name updates live) ─────────────────────────
    const headerTitle = viewState === 'treatmentFeedback'
        ? tTreatmentFeedback
        : isExistingPatient
            ? <><T>Patient Details</T> — {patientData.fullName || patient.fullName}</>
            : <T>Patient Intake Process</T>;

    // ── Bottom bar visibility (UX-8) ─────────────────────────────────────────
    const showBottomBar = viewState === 'tabs';

    // UX-4: hide Update on read-only / self-saving tabs, and on Appointments until the patient exists
    const showUpdateButton = activeTab !== 'treatments' && activeTab !== 'measures' && activeTab !== 'documents'
        && !(activeTab === 'appointments' && !patient.id);

    // The treatment steps (history can be opened over them)
    const isFlowStep = viewState !== 'tabs' && viewState !== 'treatmentFeedback';

    return (
        <div className={`${styles.overlay} ${viewState !== 'tabs' ? styles.overlayWide : ''}`}>
            <div className={`${styles.modal} ${viewState !== 'tabs' ? styles.modalWide : ''}`}>

                {/* ── Modal Header ─────────────────────────────────────────── */}
                <div className={styles.modalHeader}>
                    <h3 className={styles.headerTitle}>{headerTitle}</h3>
                    <div className={styles.headerRight}>
                        <button
                            type="button"
                            onClick={handleXClick}
                            className={styles.closeButton}
                            aria-label="Close"
                        >
                            <svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 14 14" width="14" height="14">
                                <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="m1 1 6 6m0 0 6 6M7 7l6-6M7 7l-6 6" />
                            </svg>
                        </button>
                    </div>
                </div>

                {/* ── Tab Bar Row ───────────────────────────────────────────── */}
                <div className={`${styles.tabBar} ${viewState !== 'tabs' ? styles.tabBarFlow : ''}`}>
                    <div className={styles.tabButtons}>
                        {TAB_ORDER.map((tab, idx) => (
                            <button
                                key={tab}
                                className={`${styles.tabButton} ${activeTab === tab ? styles.tabButtonActive : ''}`}
                                onClick={() => handleTabClick(tab)}
                                type="button"
                            >
                                {/* UX-5: green dot when saved */}
                                {savedTabs.has(tab) && (
                                    <span className={styles.savedDot} aria-label="saved" />
                                )}
                                <span className={styles.tabIndex}>{idx + 1}</span>
                                {tabLabels[tab]}
                            </button>
                        ))}
                    </div>

                    {viewState === 'tabs' && (
                        <div className={styles.tabActions}>
                            {/* Start New Treatment (UX-1) */}
                            <button
                                type="button"
                                className={styles.startTreatmentButton}
                                disabled={!canStartTreatment}
                                onClick={() => handleStartNewTreatment()}
                            >
                                {tStartNewTreatment}
                            </button>

                            {/* Treatment Feedback (UX-9) */}
                            {latestTreatment && (latestTreatment.status === 'Incomplete' || !latestTreatment.patientFeedbackMeasureReadingId) && (
                                <button
                                    type="button"
                                    className={styles.resumeTreatmentButton}
                                    onClick={() => {
                                        if (latestTreatment.status === 'Incomplete') {
                                            handleResumeTreatment(latestTreatment);
                                        } else {
                                            setViewState('treatmentFeedback');
                                        }
                                    }}
                                >
                                    {latestTreatment.status === 'Incomplete' ? <T>Resume Treatment</T> : tTreatmentFeedback}
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {/* ── Treatment Stepper (UX-A) ──────────────────────────── */}
                {viewState !== 'tabs' && viewState !== 'treatmentFeedback' && (
                    <div className={styles.treatmentStepper}>
                        {/* Title and Back of the current screen (put here by the screen), then the History toggle */}
                        <div className={styles.stepperLead}>
                            <div ref={setStepHeaderSlot} className={styles.stepperSlot} />
                            <button
                                type="button"
                                className={`${styles.historyButton} ${isHistoryOpen ? styles.historyButtonOn : ''}`}
                                aria-pressed={isHistoryOpen}
                                onClick={() => setIsHistoryOpen(open => !open)}
                            >
                                <History size={16} aria-hidden="true" />
                                <T>History</T>
                            </button>
                            {knowledgeEnabled && (
                                <button
                                    type="button"
                                    className={`${styles.historyButton} ${isKnowledgeOpen ? styles.historyButtonOn : ''}`}
                                    aria-pressed={isKnowledgeOpen}
                                    onClick={() => {
                                        setKnowledgeMounted(true);
                                        setOpenPane(p => (p === 'knowledge' ? null : 'knowledge'));
                                    }}
                                >
                                    <Lightbulb size={16} aria-hidden="true" />
                                    <T>Knowledge</T>
                                </button>
                            )}
                        </div>
                        <div className={styles.stepperSteps}>
                            {[
                                { id: 'sessionOpening', label: 'Session Opening' },
                                { id: 'problemSelection', label: 'Protocol' },
                                { id: 'treatmentExecution', label: 'Execution' },
                                { id: 'freeSelection', label: 'Free Selection' },
                                { id: 'postSting', label: 'Post-Sting' },
                            ].map((step, idx, allSteps) => {
                                const activeIdx = allSteps.findIndex(s => s.id === viewState);
                                const isDone = activeIdx > -1 && idx < activeIdx;
                                return (
                                <div
                                    key={step.id}
                                    className={`${styles.stepItem} ${viewState === step.id ? styles.stepActive : ''} ${isDone ? styles.stepDone : ''}`}
                                    aria-current={viewState === step.id ? 'step' : undefined}
                                >
                                    <span className={styles.stepNum}>
                                        {isDone ? <Check size={13} strokeWidth={3} aria-hidden="true" /> : idx + 1}
                                    </span>
                                    {/* Phone: only the current step is shown, as "3/5 Execution" */}
                                    <span className={styles.stepTotal}>/{allSteps.length}</span>
                                    <span className={styles.stepLabel}>
                                        <T>{step.label}</T>
                                        {/* The treatment number is part of the first step's label */}
                                        {idx === 0 && sessionOpeningData?.treatmentNumber ? <>{' '}<bdi>{sessionOpeningData.treatmentNumber}</bdi></> : null}
                                    </span>
                                </div>
                                );
                            })}
                            {/* Phone: the first step (which carries the treatment number) is hidden, so show the number here */}
                            {sessionOpeningData?.treatmentNumber ? (
                                <span className={styles.compactTreatmentNum}><T>Treatment</T> <bdi>{sessionOpeningData.treatmentNumber}</bdi></span>
                            ) : null}
                        </div>

                        <div className={styles.stepperRight}>
                            {lastSavedAt && (
                                <div className={styles.draftIndicator}>
                                    <T>Draft saved</T> {lastSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* ── Content Area ──────────────────────────────────────────── */}
                <div className={styles.contentWrap}>
                <div className={`${styles.contentArea} ${viewState !== 'tabs' ? styles.contentAreaFlow : ''}`}>
                    {/* Transition overlay to prevent blink during async protocol load */}
                    {isTransitioning && (
                        <div style={{ position: 'absolute', inset: 0, zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--color-bg-overlay, rgba(0,0,0,0.35))' }}>
                            <div style={{ width: 40, height: 40, border: '4px solid var(--color-primary)', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
                        </div>
                    )}
                    {viewState === 'tabs' && renderTabContent()}

                    {viewState !== 'tabs' && (() => { const flowContent = (
                        <div key={viewState} className={styles.slideIn}>
                            {viewState === 'sessionOpening' && (
                                <SessionOpening
                                    patient={patientData}
                                    initialData={sessionOpeningData === null ? undefined : sessionOpeningData}
                                    onComplete={handleSessionOpeningComplete}
                                    onBack={() => setViewState('tabs')}
                                    onExit={handleExitIncomplete}
                                />
                            )}
                            {viewState === 'problemSelection' && (
                                <ProtocolSelection
                                    initialDraft={protocolSelectionDraft}
                                    onDraftSave={setProtocolSelectionDraft}
                                    problems={activeProblems}
                                    treatmentNumber={sessionOpeningData?.treatmentNumber || 1}
                                    isSensitivityTestCompleted={usedProtocolIds.length > 0}
                                    onBack={() => setViewState(sessionOpeningData ? 'sessionOpening' : 'tabs')}
                                    onProtocolSelect={handleProtocolSelect}
                                    onTargetedPainSelect={handleTargetedPainSelect}
                                    onExit={handleExitIncomplete}
                                    onRequestMissingProblem={handleRequestMissingProblem}
                                />
                            )}
                            {viewState === 'treatmentExecution' && (
                                <TreatmentExecution
                                    protocol={selectedProtocol!}
                                    displayTitle={selectedAdhocProtocol ? (typeof selectedAdhocProtocol.name === 'string' ? selectedAdhocProtocol.name : (selectedAdhocProtocol.name as any)?.[user.preferredLanguage ?? 'en'] || (selectedAdhocProtocol.name as any)?.en) : undefined}
                                    isSensitivityTest={selectedProtocol?.type === 'sensitivity'}
                                    accumulatedStungPointIds={accumulatedStungPointIds}
                                    onRoundComplete={handleRoundComplete}
                                    onNext={handleNextFromStinging}
                                    onBack={() => setViewState(isSensitivitySession ? 'sessionOpening' : 'problemSelection')}
                                    customPoints={freeProtocolPoints}
                                    canGoToAnother={true}
                                    onExit={handleExitIncomplete}
                                />
                            )}
                            {viewState === 'freeSelection' && (
                                <FreeProtocolPointSelection
                                    onBack={() => setViewState('problemSelection')}
                                    onPointsSelected={handleFreePointsSelected}
                                    onExit={handleExitIncomplete}
                                />
                            )}
                            {viewState === 'postSting' && (
                                <PostStingScreen
                                    stungPoints={accumulatedStungPoints}
                                    protocolIds={usedProtocolIds}
                                    preTreatmentVitals={sessionOpeningData?.preTreatmentVitals}
                                    onBack={() => setViewState('treatmentExecution')}
                                    onFinish={handlePostStingFinish}
                                    onExit={handleExitIncomplete}
                                />
                            )}
                            {viewState === 'treatmentFeedback' && (latestTreatment || sessionOpeningData) && (
                                <TreatmentFeedback
                                    patient={patientData as JoinedPatientData}
                                    treatment={latestTreatment || ({
                                        ...sessionOpeningData!.preTreatmentVitals,
                                        id: sessionOpeningData!.generatedTreatmentId,
                                        patientId: patient.id as string,
                                        caretakerId: user.uid,
                                        createdTimestamp: Date.now(),
                                        status: 'Completed',
                                        stungPoints: accumulatedStungPoints,
                                        protocolIds: usedProtocolIds,
                                        problemIds: usedProblemIds,
                                    } as any)}
                                    onComplete={handleFeedbackComplete}
                                    onBack={handleFeedbackComplete}
                                />
                            )}
                        </div>
                    );
                        return (
                            <StepHeaderSlotContext.Provider value={stepHeaderInStepper ? stepHeaderSlot : null}>
                                {flowContent}
                            </StepHeaderSlotContext.Provider>
                        );
                    })()}
                </div>

                {/* ── Treatment history: opens over the right two thirds of the treatment (the model stays visible) ── */}
                {isHistoryOpen && isFlowStep && (
                    <aside className={styles.historyOverlay} role="region" aria-label={tHistoryPaneLabel}>
                        <div className={styles.historyDrawerHeader}>
                            <h4 className={styles.historyDrawerTitle}>{tHistoryPaneLabel}</h4>
                            <button
                                type="button"
                                className={styles.historyDrawerClose}
                                onClick={() => setIsHistoryOpen(false)}
                                aria-label={tClose}
                            >
                                <X size={18} aria-hidden="true" />
                            </button>
                        </div>
                        <div className={styles.historyDrawerBody}>
                            <TreatmentHistory
                                patient={patientData as JoinedPatientData}
                                onBack={() => { }}
                                isTab={true}
                                readOnly
                                defaultViewMode="tabular"
                                refreshKey={historyRefreshKey}
                            />
                        </div>
                    </aside>
                )}

                {/* ── Knowledge: same slot as History; stays mounted once opened so its position is kept ── */}
                {knowledgeEnabled && knowledgeMounted && isFlowStep && (
                    <aside className={styles.historyOverlay} role="region" aria-label={tKnowledgePaneLabel} hidden={!isKnowledgeOpen}>
                        <div className={styles.historyDrawerHeader}>
                            <h4 className={styles.historyDrawerTitle}>{tKnowledgePaneLabel}</h4>
                            <button
                                type="button"
                                className={styles.historyDrawerClose}
                                onClick={() => setOpenPane(null)}
                                aria-label={tClose}
                            >
                                <X size={18} aria-hidden="true" />
                            </button>
                        </div>
                        <div className={styles.historyDrawerBody}>
                            <KnowledgePage appConfig={appConfig} compact />
                        </div>
                    </aside>
                )}
                </div>

                {/* ── Bottom Bar (UX-8: hidden when not in tabs view) ───────── */}
                {showBottomBar && (
                    <div className={styles.bottomBar}>
                        <div className={styles.statusMessages}>
                            {saveStatus === 'saving' && (
                                <span className={styles.statusSaving}><T>Saving</T>...</span>
                            )}
                            {saveStatus === 'success' && (
                                <span className={styles.statusSuccess}><T>Saved successfully!</T></span>
                            )}
                            {saveStatus === 'error' && errorMessage && (
                                <span className={styles.statusError}><T>{errorMessage}</T></span>
                            )}
                        </div>
                        <div className={styles.bottomActions}>
                            {/* Update (UX-4: hidden on treatments tab) */}
                            {showUpdateButton && (
                                <button
                                    type="button"
                                    onClick={handleUpdate}
                                    disabled={saveStatus === 'saving'}
                                    className={styles.btnPrimary}
                                >
                                    {tUpdate}
                                </button>
                            )}

                            {/* Next Step → Done on last tab */}
                            {isLastTab ? (
                                <button
                                    type="button"
                                    onClick={isExistingPatient ? onClose : handleCompleteSubmission}
                                    disabled={saveStatus === 'saving'}
                                    className={styles.btnPrimary}
                                >
                                    {tDone}
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={handleNextTab}
                                    className={styles.btnPrimary}
                                >
                                    {tNextStep}
                                </button>
                            )}
                        </div>
                    </div>
                )}
            </div>

            {/* ── Exit Treatment guard ────────────────────────────────────── */}
            <ConfirmationModal
                isOpen={showExitGuard}
                title={<T>Exit Treatment?</T>}
                message={<T>Are you sure you want to pause this treatment and exit? Your progress so far will be saved as incomplete.</T>}
                onConfirm={confirmExit}
                onCancel={() => setShowExitGuard(false)}
                showCancelButton
            />


            {/* ── Close guard (UX-2) ──────────────────────────────────────── */}
            <ConfirmationModal
                isOpen={showCloseGuard}
                title={<T>Unsaved Changes</T>}
                message={<T>You have unsaved changes. Are you sure you want to close without saving?</T>}
                onConfirm={() => { setShowCloseGuard(false); onClose(); }}
                onCancel={() => setShowCloseGuard(false)}
                showCancelButton
            />

            {/* ── Second treatment today (Appointments Step 6): warn, never block ── */}
            <ConfirmationModal
                isOpen={showSameDayGuard}
                title={<T>Treatment already recorded today</T>}
                message={<T>This patient already had a treatment today. Start another one?</T>}
                confirmLabel={<T>Start another treatment</T>}
                onConfirm={() => { setShowSameDayGuard(false); handleStartNewTreatment(true); }}
                onCancel={() => setShowSameDayGuard(false)}
                showCancelButton
            />

            {/* ── "Open in calendar" with unsaved changes (same wording as the close guard) ── */}
            <ConfirmationModal
                isOpen={!!pendingCalendarDate}
                title={<T>Unsaved Changes</T>}
                message={<T>You have unsaved changes. Are you sure you want to close without saving?</T>}
                onConfirm={() => {
                    const date = pendingCalendarDate;
                    setPendingCalendarDate(null);
                    if (date && onOpenCalendar) onOpenCalendar(date);
                }}
                onCancel={() => setPendingCalendarDate(null)}
                showCancelButton
            />

            {/* ── Tab-click guard during treatment (UX-6) ─────────────────── */}
            <ConfirmationModal
                isOpen={showTreatmentGuard}
                title={<T>Terminate Treatment?</T>}
                message={<T>Are you sure you want to terminate the treatment without saving?</T>}
                onConfirm={() => {
                    setShowTreatmentGuard(false);
                    setViewState('tabs');
                    if (pendingTab) setActiveTab(pendingTab);
                    setPendingTab(null);
                }}
                onCancel={() => { setShowTreatmentGuard(false); setPendingTab(null); }}
                showCancelButton
            />
            {/* ── Abort Treatment guard (Start New Treatment click) ──────── */}
            <ConfirmationModal
                isOpen={showAbortTreatmentGuard}
                title={<T>Leave Treatment?</T>}
                message={<T>Are you sure you want to leave the current treatment? Any unsaved data will be lost.</T>}
                onConfirm={() => {
                    setShowAbortTreatmentGuard(false);
                    setSessionOpeningData(null);
                    setSelectedProtocol(null);
                    setViewState('sessionOpening');
                }}

                onCancel={() => setShowAbortTreatmentGuard(false)}
                showCancelButton
            />
            {/* ── Treatment Error guard ──────────────────────────────────── */}
            <ConfirmationModal
                isOpen={showTreatmentErrorGuard}
                title={<T>Update Failed</T>}
                message={<T>Update failed. Please notify the administrator.</T>}
                onConfirm={() => setShowTreatmentErrorGuard(false)}
                showCancelButton={false}
                type="error"
            />

            {/* ── Treatment Saved Modal ──────────────────────────────────── */}
            <ConfirmationModal
                isOpen={showTreatmentSavedModal}
                title={tTreatmentSaved}
                message={tTreatmentSaved}
                confirmLabel={tOK}
                onConfirm={handleConfirmSaved}
                showCancelButton={false}
                type="success"
            >
                {/* Appointments Step 9 (spec §11) */}
                {showTreatmentSavedModal && patient.id && (
                    <BookNextSession
                        patient={{
                            id: patient.id,
                            fullName: patientData.fullName || patient.fullName || '',
                            email: patientData.email,
                            mobile: patientData.mobile,
                            caretakerId: patientData.caretakerId || patient.caretakerId,
                        }}
                        user={user}
                        appConfig={appConfig}
                        onPlannedSessionsChanged={planned => setPatientData(prev => ({
                            ...prev,
                            appointmentPlan: { ...(prev.appointmentPlan as AppointmentPlan), plannedSessions: planned },
                        }))}
                    />
                )}
            </ConfirmationModal>

            {/* ── Missing Problem Modals ─────────────────────────────────── */}
            <ConfirmationModal
                isOpen={showMissingProblemSuccessModal}
                title={<T>Request Sent</T>}
                message={<T>Request sent successfully. The administrator will look into it.</T>}
                confirmLabel={<T>OK</T>}
                onConfirm={() => setShowMissingProblemSuccessModal(false)}
                showCancelButton={false}
                type="success"
            />
            <ConfirmationModal
                isOpen={showMissingProblemErrorModal}
                title={<T>Error</T>}
                message={<T>Failed to send request. Point names may contains invalid characters or connection issue.</T>}
                confirmLabel={<T>OK</T>}
                onConfirm={() => setShowMissingProblemErrorModal(false)}
                showCancelButton={false}
                type="error"
            />
        </div >
    );
};

export default PatientIntake;

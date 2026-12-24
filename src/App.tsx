import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { logger } from './utils/logger';

import { TranslationProvider, useTranslationContext, T, useT } from './components/T';
import { auth, db } from './firebase';
import { onAuthStateChanged, User } from 'firebase/auth';
import { collection, doc, getDocs, query, where, getDoc, addDoc, updateDoc, DocumentSnapshot, DocumentData, QueryDocumentSnapshot, orderBy, limit, increment, serverTimestamp } from 'firebase/firestore';
import Login from './components/Login';
import PatientsDashboard from './components/PatientsDashboard';
import Sidebar from './components/Sidebar';
import { getVisiblePatientListFields } from './config/patientListFields';
import SplitLayout from './components/shared/SplitLayout';
import { useSplitAvailable } from './hooks/useSplitAvailable';
import { useMediaQuery } from './hooks/useMediaQuery';
import MobileNav from './components/MobileNav';
import TodayPage from './components/Appointments/TodayPage';
import { useTodayAppointments } from './hooks/useTodayAppointments';
import { useNightlyTermsSignOut } from './hooks/useNightlyTermsSignOut';
import { JoinedPatientData, MedicalData, QuestionnaireResponse } from './types/patient';
import { savePatient, saveMedicalData, addQuestionnaireResponse, addMeasuredValueReading, saveTreatment, getLatestTreatment } from './firebase/patient';
import { AppUser } from './types/user';
import { UserTermsConfig, hasValidTermsAcceptance } from './types/userTerms';
import { registerUser, getUserTermsConfig, PATIENT_DATA_ROLES } from './services/userService';
import UserTermsAcceptance from './components/UserTerms/UserTermsAcceptance';
import { Protocol } from './types/protocol';
import { TreatmentSession, VitalSigns } from './types/treatmentSession';
import { logout } from './services/authService';
import { logAction } from './services/auditLogService';
import FeedbackStandaloneView from './components/PatientIntake/FeedbackStandaloneView';
import Modal from './components/common/Modal';
import { BarChart2, Settings, User as UserIcon } from 'lucide-react';
import ConfirmationModal from './components/ConfirmationModal';
import { countPatientTreatments, hasTreatmentToday } from './services/appointmentService';
import './globals.css';
import LoadingState from './components/common/LoadingState';

// Screens not needed for the first page load on first use, each from its own file: admin screens,
// the patient intake (3D model, charts), calendar, knowledge, data analysis, profile, settings.
const ProtocolAdmin = lazy(() => import('./components/ProtocolAdmin'));
const PointsAdmin = lazy(() => import('./components/PointsAdmin'));
const MeasureAdmin = lazy(() => import('./components/MeasureAdmin/MeasureAdmin'));
const PointGroupAdmin = lazy(() => import('./components/PointGroupAdmin/PointGroupAdmin'));
const ProblemAdmin = lazy(() => import('./components/ProblemAdmin/ProblemAdmin'));
const QuestionnaireAdmin = lazy(() => import('./components/QuestionnaireAdmin/QuestionnaireAdmin'));
const UserDetails = lazy(() => import('./components/UserDetails'));
const ApplicationSettings = lazy(() => import('./components/ApplicationSettings'));
const BodyModelTuner = lazy(() => import('./components/BodyModelTuner'));
const PointSideAnalysis = lazy(() => import('./components/PointSideAnalysis'));
const UserManagement = lazy(() => import('./components/UserManagement'));
const ActivityLog = lazy(() => import('./components/ActivityLog'));
const TreatmentEffectiveness = lazy(() => import('./components/DataAnalysis/TreatmentEffectiveness'));
const CalendarPage = lazy(() => import('./components/Appointments/CalendarPage'));
const KnowledgePage = lazy(() => import('./components/Knowledge/KnowledgePage'));
const PatientIntake = lazy(() => import('./components/PatientIntake/PatientIntake'));

type View = 'dashboard' | 'patient_intake' | 'protocol_selection' | 'treatment_execution' | 'admin_protocols' | 'admin_points' | 'admin_point_groups' | 'admin_body_model' | 'point_side_analysis' | 'admin_measures' | 'admin_problems' | 'admin_questionnaires' | 'admin_users' | 'treatment_history' | 'user_details' | 'onboarding_test' | 'data_analysis' | 'activity_log' | 'appointments_today' | 'appointments_calendar' | 'knowledge';
/** Knowledge search is on unless cfg_app_config/main.knowledgeSettings.enabled is false. */
const knowledgeEnabledFor = (appConfig: any): boolean => appConfig?.knowledgeSettings?.enabled !== false;
type SaveStatus = 'idle' | 'saving' | 'success' | 'error';

const AppInner: React.FC = () => {
    const { language, setLanguage, direction } = useTranslationContext();
    const tMyProfile = useT('My Profile');
    const tTodayPaneLabel = useT("Today's appointments");
    const tPatientsPaneLabel = useT('Patients');
    // Today + patient list side by side needs a wider screen than the treatment split: the sidebar takes 280px.
    const homeSplitAvailable = useSplitAvailable(1440);
    // Below 1024px (phones, tablets in portrait) the sidebar becomes a drawer opened from a top bar
    const isCompactNav = useMediaQuery('(max-width: 1023px)');
    const [navOpen, setNavOpen] = useState(false);
    const tAppSettings = useT('Application Settings');
    const tTreatmentEffectiveness = useT('Treatment Effectiveness');
    const [appUser, setAppUser] = useState<AppUser | null>(null);
    // cfg_app_config/userTerms (spec §4–5), loaded at sign-in; null until loaded.
    const [userTermsCfg, setUserTermsCfg] = useState<UserTermsConfig | null>(null);
    // True when the User Terms config could not be read at sign-in. The app stays closed (fail closed)
    // until a retry succeeds; a failed read is never treated as "no version published".
    const [userTermsLoadFailed, setUserTermsLoadFailed] = useState(false);
    const [userTermsRetrying, setUserTermsRetrying] = useState(false);
    // True when this sign-in created the user record: the profile form follows User Terms acceptance.
    const [isNewRegistration, setIsNewRegistration] = useState(false);
    const [patients, setPatients] = useState<JoinedPatientData[]>([]);
    // Treatments recorded per patient id (patient list "Progress"); kept apart from the patient data it is saved from.
    const [treatmentCounts, setTreatmentCounts] = useState<Record<string, number>>({});
    const [selectedPatient, setSelectedPatient] = useState<Partial<JoinedPatientData> | null>(null);
    const [activeProtocol, setActiveProtocol] = useState<Protocol | null>(null);
    const [activeTreatmentSession, setActiveTreatmentSession] = useState<Partial<TreatmentSession> | null>(null);
    const [currentView, setCurrentView] = useState<View>('dashboard');
    // The navigation drawer closes whenever the page changes, or when the screen becomes wide
    useEffect(() => { setNavOpen(false); }, [currentView, isCompactNav]);
    const [viewAsCaretakerId, setViewAsCaretakerId] = useState<string | null>(null);
    const [impersonatedUser, setImpersonatedUser] = useState<AppUser | null>(null);
    const [isLoading, setIsLoading] = useState<boolean>(true);
    const [authReady, setAuthReady] = useState<boolean>(false);
    const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
    const [errorMessage, setErrorMessage] = useState<string>('');
    const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
    const [appConfig, setAppConfig] = useState<any>(null);
    const [intakeInitialViewState, setIntakeInitialViewState] = useState<'tabs' | 'sessionOpening'>('tabs');
    const [intakeInitialTab, setIntakeInitialTab] = useState<any>('personal');
    // Appointments tab → Calendar and back (plan §1.5): the week to open, and the patient to return to.
    const [calendarFocusDate, setCalendarFocusDate] = useState<Date | null>(null);
    const [calendarReturnPatient, setCalendarReturnPatient] = useState<Partial<JoinedPatientData> | null>(null);
    // Start Treatment for a patient who already had one today: waits for "Start another one?".
    const [sameDayStartPatient, setSameDayStartPatient] = useState<JoinedPatientData | null>(null);
    // Where closing the intake returns to: Today when it was opened from there (Step 6).
    const [intakeReturnView, setIntakeReturnView] = useState<View | null>(null);
    // Today's appointments of the viewed caretaker, live: the Today page and its sidebar badge.
    // Valid User Terms acceptance (spec §5) and patient-data access by role (§7): a learner, or a
    // user who has not accepted the current version, loads no patient data at all.
    const termsAccepted = hasValidTermsAcceptance(appUser, userTermsCfg);
    const isLearner = appUser?.role === 'learner';
    const canUsePatientData = !!appUser && userTermsCfg !== null && termsAccepted && PATIENT_DATA_ROLES.includes(appUser.role);
    const todayAppointments = useTodayAppointments(appUser && canUsePatientData ? (viewAsCaretakerId || appUser.uid) : undefined);
    // Sidebar "Knowledge" always opens the Knowledge list: a new key resets the page's in-page history.
    const [knowledgeKey, setKnowledgeKey] = useState(0);
    // Landing rule (spec §5) is applied once per login, after the first patient load.
    const landedRef = useRef(false);
    // Patient list load (fetchInitialData): a counter that marks stale loads, the patients whose
    // medical record the background step has brought, and whether that step is still running.
    const patientLoadSeqRef = useRef(0);
    const detailsLoadedIdsRef = useRef<Set<string>>(new Set());
    const [patientDetailsLoading, setPatientDetailsLoading] = useState(false);
    // The app config read started at sign-in, used by the app config effect instead of a second read.
    const appConfigPrefetchRef = useRef<Promise<DocumentSnapshot<DocumentData>> | null>(null);

    useEffect(() => {
        document.documentElement.dir = direction;
    }, [direction]);

    // The page language follows the app language: with lang="en" on a Hebrew page, the browser's own
    // translation (Chrome on Android) would translate the Hebrew text again, as if it were English.
    useEffect(() => {
        document.documentElement.lang = language;
    }, [language]);

    useEffect(() => {
        if (!appUser) return;

        const fetchAppConfig = async () => {
            try {
                // At sign-in the read was already started together with the user record
                const prefetched = appConfigPrefetchRef.current;
                appConfigPrefetchRef.current = null;
                const configDocSnap = await (prefetched ?? getDoc(doc(db, 'cfg_app_config', 'main')));
                if (configDocSnap.exists()) {
                    setAppConfig(configDocSnap.data());
                } else {
                    setAppConfig({}); // Fallback if it doesn't exist
                }
            } catch (err) {
                logger.error("Config fetch failed:", err);
                setAppConfig({}); // Fallback so the app doesn't freeze forever
            }
        };
        fetchAppConfig();
    }, [appUser]);

    const fetchUserData = async (user: User): Promise<AppUser> => {
        const userRef = doc(db, 'users', user.uid);
        const userSnap = await getDoc(userRef);
        if (userSnap.exists()) {
            return { uid: user.uid, ...userSnap.data() } as AppUser;
        }
        // F2 first registration: the registerUser Cloud Function creates the record (learner, free plan)
        // and notifies the admins. Appointment prefs are not stored: readers fall back to the defaults.
        const { created } = await registerUser();
        if (created) setIsNewRegistration(true);
        const newSnap = await getDoc(userRef);
        return { uid: user.uid, ...newSnap.data() } as AppUser;
    };

    /** Re-reads the signed-in user's record (after User Terms acceptance). */
    const reloadAppUser = async () => {
        const user = auth.currentUser;
        if (!user) return;
        const snap = await getDoc(doc(db, 'users', user.uid));
        if (snap.exists()) setAppUser({ uid: user.uid, ...snap.data() } as AppUser);
    };

    /** Reads the User Terms config again after it could not be read at sign-in. */
    const retryUserTermsConfig = async () => {
        setUserTermsRetrying(true);
        try {
            const cfg = await getUserTermsConfig();
            setUserTermsCfg(cfg);
            setUserTermsLoadFailed(false);
        } catch (err) {
            logger.error("User Terms config fetch failed (retry):", err);
        } finally {
            setUserTermsRetrying(false);
        }
    };

    // Patient list in two steps, so the first page shows as soon as the patients' names arrive:
    //   1. the patients' own records (names, phones) → the list and Today show at once;
    //   2. in the background, what the list adds per patient: medical record (problems, last
    //      treatment) and treatments done. Opening a patient never waits for step 2: it reads
    //      what it needs itself (loadPatientDetails).
    const fetchInitialData = useCallback(async (user: AppUser, targetCaretakerId?: string) => {
        if (!user || !user.uid || !appConfig) return;
        const effectiveCaretakerId = targetCaretakerId || user.uid;
        // A newer load (e.g. "View As" another caretaker) makes this one's results stale.
        const seq = ++patientLoadSeqRef.current;
        setIsLoading(true);
        let patientDocs: QueryDocumentSnapshot<DocumentData>[] = [];
        try {
            const patientQuery = query(collection(db, "patients"), where("caretakerId", "==", effectiveCaretakerId));
            patientDocs = (await getDocs(patientQuery)).docs;
            if (seq !== patientLoadSeqRef.current) return;
            detailsLoadedIdsRef.current = new Set();
            setPatients(patientDocs.map(d => ({ id: d.id, ...d.data(), medicalRecord: {} }) as JoinedPatientData));
            setPatientDetailsLoading(patientDocs.length > 0);
        } catch (error) {
            logger.error("Error fetching patient data:", error);
            return;
        } finally {
            if (seq === patientLoadSeqRef.current) setIsLoading(false);
        }
        void loadListDetails(patientDocs, seq);
    }, [appConfig]);

    // Step 2 of the patient list load (see fetchInitialData).
    const loadListDetails = async (patientDocs: QueryDocumentSnapshot<DocumentData>[], seq: number) => {
        try {
            const recordsPromise = Promise.all(patientDocs.map(async patientDoc => {
                const medicalDataSnap = await getDoc(doc(db, 'patient_medical_data', patientDoc.id));
                const medicalData = medicalDataSnap.exists() ? medicalDataSnap.data() as MedicalData : {} as MedicalData;

                // Fallback for missing lastTreatment date if any previous sessions exist
                if (!medicalData.lastTreatment) {
                    const latest = await getLatestTreatment(patientDoc.id);
                    if (latest && latest.createdTimestamp) {
                        const ts = latest.createdTimestamp;
                        if (ts && typeof ts.toDate === 'function') {
                            medicalData.lastTreatment = ts.toDate().toISOString();
                        } else if (ts) {
                            medicalData.lastTreatment = new Date(ts).toISOString();
                        }
                    }
                }
                return [patientDoc.id, medicalData] as const;
            }));

            // Patient list "Progress" (spec §10): treatments done per patient.
            const countsPromise = Promise.all(patientDocs.map(async patientDoc => {
                try {
                    return [patientDoc.id, await countPatientTreatments(patientDoc.id)] as const;
                } catch (err) {
                    logger.error("Treatment count failed:", err);
                    return [patientDoc.id, null] as const;
                }
            }));

            const [records, counts] = await Promise.all([recordsPromise, countsPromise]);
            if (seq !== patientLoadSeqRef.current) return;
            const recordById = new Map(records);
            // Keep anything newer already in the list; only the medical record is filled in.
            setPatients(prev => prev.map(p => (p.id && recordById.has(p.id) ? { ...p, medicalRecord: recordById.get(p.id) } : p)));
            detailsLoadedIdsRef.current = new Set(records.map(([id]) => id));
            setTreatmentCounts(Object.fromEntries(counts.filter(([, n]) => n !== null)) as Record<string, number>);
        } catch (error) {
            logger.error("Error fetching patient details:", error);
        } finally {
            if (seq === patientLoadSeqRef.current) setPatientDetailsLoading(false);
        }
    };

    /**
     * What opening a patient needs that the list does not load: the questionnaire answers (always),
     * and the medical record when the background load has not brought it yet. The intake shows and
     * saves both, so a patient is never opened without them. Null when the read fails.
     */
    const loadPatientDetails = async <P extends Partial<JoinedPatientData>>(patient: P): Promise<P | null> => {
        if (!patient.id) return patient;
        const patientId = patient.id;
        const domain = appConfig?.patientDashboard?.domain;
        try {
            const needMedical = !detailsLoadedIdsRef.current.has(patientId);
            const [medicalSnap, questionnaireSnap] = await Promise.all([
                needMedical ? getDoc(doc(db, 'patient_medical_data', patientId)) : Promise.resolve(null),
                domain ? getDoc(doc(db, 'questionnaire_responses', `${patientId}_${domain}`)) : Promise.resolve(null),
            ]);
            const result: P = { ...patient };
            if (medicalSnap) {
                result.medicalRecord = {
                    ...(medicalSnap.exists() ? medicalSnap.data() as MedicalData : {}),
                    // Last treatment is filled by the background load; keep it if already there
                    ...(patient.medicalRecord?.lastTreatment ? { lastTreatment: patient.medicalRecord.lastTreatment } : {}),
                };
            }
            if (questionnaireSnap?.exists()) {
                result.questionnaireResponse = { id: questionnaireSnap.id, ...questionnaireSnap.data() } as QuestionnaireResponse;
            }
            return result;
        } catch (err) {
            logger.error("Patient details fetch failed:", err);
            return null;
        }
    };

    useEffect(() => {
        const unsubscribe = onAuthStateChanged(auth, async (user: User | null) => {
            if (user) {
                // The user record, the User Terms config and the app config are read at the same time.
                const configRead = getDoc(doc(db, 'cfg_app_config', 'main'));
                configRead.catch(() => { /* handled where it is awaited (app config effect) */ });
                appConfigPrefetchRef.current = configRead;
                // Fail closed: a failed read returns null, which keeps every screen closed.
                const termsRead = getUserTermsConfig().catch(err => {
                    logger.error("User Terms config fetch failed:", err);
                    return null;
                });
                const [appUserData, termsCfg] = await Promise.all([fetchUserData(user), termsRead]);
                setUserTermsCfg(termsCfg);
                setUserTermsLoadFailed(termsCfg === null);
                setAppUser(appUserData);
            } else {
                setAppUser(null);
                setUserTermsCfg(null);
                setUserTermsLoadFailed(false);
                setIsNewRegistration(false);
                setPatients([]);
            }
            setAuthReady(true);
        });
        return () => unsubscribe();
    }, []);

    // [TRACER] Handle URL-based deep linking on mount/auth
    useEffect(() => {
        if (authReady && appUser && appConfig && canUsePatientData) {
            const params = new URLSearchParams(window.location.search);
            const urlPatientId = params.get('patientId');
            if (urlPatientId) {
                logger.trace("App", `Detected patientId in URL: "${urlPatientId}"`);
                handlePatientClick(urlPatientId);
                // Clear the param from URL to prevent re-triggering on manual refreshes if desired, 
                // but usually keeping it is fine for SPAs.
            }
        }
    }, [authReady, appUser, appConfig, canUsePatientData]);

    useEffect(() => {
        if (appUser && appUser.preferredLanguage) {
            if (language !== appUser.preferredLanguage) {
                setLanguage(appUser.preferredLanguage);
            }
        }
    }, [appUser?.preferredLanguage, language, setLanguage]);

    useEffect(() => {
        const fetchImpersonatedUser = async () => {
            if (viewAsCaretakerId) {
                const userRef = doc(db, 'users', viewAsCaretakerId);
                const userSnap = await getDoc(userRef);
                if (userSnap.exists()) {
                    setImpersonatedUser({ uid: viewAsCaretakerId, ...userSnap.data() } as AppUser);
                }
            } else {
                setImpersonatedUser(null);
            }
        };
        fetchImpersonatedUser();
    }, [viewAsCaretakerId]);

    useEffect(() => {
        if (appUser && appConfig) {
            if (canUsePatientData) {
                fetchInitialData(appUser, viewAsCaretakerId || undefined);
            } else {
                // Learner, or User Terms not accepted: no patient data is loaded.
                setPatients([]);
                setIsLoading(false);
            }
        }
    }, [appUser, appConfig, fetchInitialData, viewAsCaretakerId, canUsePatientData]);

    // Learner (spec §7): only My Profile and Knowledge are reachable. Any other view
    // (e.g. 'dashboard' after closing My Profile) goes to the learner's home.
    const learnerHome: View = knowledgeEnabledFor(appConfig) ? 'knowledge' : 'user_details';
    useEffect(() => {
        if (!isLearner || !appConfig) return;
        const allowed: View[] = ['knowledge', 'user_details', 'onboarding_test'];
        if (!allowed.includes(currentView) || (currentView === 'knowledge' && learnerHome !== 'knowledge')) {
            setCurrentView(learnerHome);
        }
    }, [isLearner, appConfig, currentView, learnerHome]);

    // Onboarding order (decided 19/11/2026): registration → User Terms → profile form → home.
    // Runs once acceptance is valid (immediately when no User Terms version is published yet).
    useEffect(() => {
        if (isNewRegistration && appUser && userTermsCfg !== null && termsAccepted) {
            setIsNewRegistration(false);
            setCurrentView('onboarding_test');
        }
    }, [isNewRegistration, appUser, userTermsCfg, termsAccepted]);

    // Landing rule (spec §5): after the first patient load of a login, a caretaker with at least
    // one patient lands on Today; with none, they stay on the patient list. Never overrides the
    // ?patientId= deep link or onboarding (those have already left the patient list).
    useEffect(() => {
        if (!appUser) { landedRef.current = false; return; }
        if (landedRef.current || isLoading || !appConfig) return;
        landedRef.current = true;
        const deepLink = new URLSearchParams(window.location.search).has('patientId');
        if (!deepLink && currentView === 'dashboard' && patients.length > 0) setCurrentView('appointments_today');
    }, [appUser, appConfig, isLoading, patients, currentView]);

    // Opens the patient intake. Opened from the Today page, closing it (or finishing a treatment)
    // returns to Today (plan Step 6); from anywhere else, to the patient list as before.
    const showIntake = () => {
        setIntakeReturnView(currentView === 'appointments_today' ? 'appointments_today' : null);
        setCurrentView('patient_intake');
    };

    const handleLogout = async () => { await logout(); };
    // A User Terms version published during this session: sign out at 2 AM if not accepted (the
    // previous version stays valid 24 hours, so work in progress is never interrupted).
    useNightlyTermsSignOut(appUser, handleLogout);
    const handleAdminClick = () => { setCurrentView('admin_protocols'); };
    const handlePointsAdminClick = () => { setCurrentView('admin_points'); };
    const handlePointGroupsAdminClick = () => { setCurrentView('admin_point_groups'); };
    const handleBodyModelAdminClick = () => { setCurrentView('admin_body_model'); };
    const handlePointSideAnalysisClick = () => { setCurrentView('point_side_analysis'); };
    const handleMeasuresAdminClick = () => { setCurrentView('admin_measures'); };
    const handleProblemsAdminClick = () => { setCurrentView('admin_problems'); };
    const handleQuestionnaireAdminClick = () => { setCurrentView('admin_questionnaires'); };
    const handleAppSettingsClick = () => { setIsSettingsModalOpen(true); };
    const handleUserDetailsClick = () => { setCurrentView('user_details'); };
    const handleDataAnalysisClick = () => { setCurrentView('data_analysis'); };
    const handleActivityLogClick = () => { setCurrentView('activity_log'); };
    const handleTodayClick = () => { setCurrentView('appointments_today'); };
    const handleKnowledgeClick = () => { setKnowledgeKey(k => k + 1); setCurrentView('knowledge'); };
    // App Settings → Knowledge → enabled; on unless an admin turned it off.
    const knowledgeEnabled = knowledgeEnabledFor(appConfig);

    // Today → "Open patient": the intake on its Appointments tab.
    const handleOpenPatientFromToday = async (patient: JoinedPatientData) => {
        const full = await loadPatientDetails(patient);
        if (!full) return;
        setSelectedPatient(full);
        setIntakeInitialViewState('tabs');
        setIntakeInitialTab('appointments');
        showIntake();
    };

    const handleCalendarClick = () => {
        // From the sidebar: the current week, no "Back to patient".
        setCalendarFocusDate(null);
        setCalendarReturnPatient(null);
        setCurrentView('appointments_calendar');
    };

    // Appointments tab "Open in calendar": the Calendar on that week, with "Back to patient".
    const handleOpenCalendarFromPatient = (date: Date) => {
        setCalendarFocusDate(date);
        setCalendarReturnPatient(selectedPatient);
        setCurrentView('appointments_calendar');
    };

    // "Back to patient": reopen the intake on its Appointments tab, with the latest patient data.
    const handleBackToPatient = async () => {
        const saved = calendarReturnPatient;
        setCalendarFocusDate(null);
        setCalendarReturnPatient(null);
        if (!saved) return;
        const latest = await loadPatientDetails(patients.find(p => p.id === saved.id) || saved);
        if (!latest) return;
        setSelectedPatient(latest);
        setIntakeInitialViewState('tabs');
        setIntakeInitialTab('appointments');
        showIntake();
    };

    const handleSaveUser = async (updatedUser: AppUser) => {
        if (!appUser) return;
        setSaveStatus('saving');
        const userRef = doc(db, 'users', updatedUser.uid);
        // Fields written by Cloud Functions only (role, plan, User Terms) and createdTimestamp are never
        // sent back (the rules refuse a change to them); updatedTimestamp is set by the server.
        const { uid, createdTimestamp, updatedTimestamp, role, plan, termsVersion, termsAcceptedTimestamp, ...userDataToSave } = updatedUser;
        await updateDoc(userRef, { ...userDataToSave, updatedTimestamp: serverTimestamp() });

        logAction(appUser, {
            category: 'config',
            action: 'update',
            entityType: 'user',
            entityId: updatedUser.uid,
            detail: 'profile',
        });

        if (updatedUser.uid === appUser.uid) {
            setAppUser(updatedUser);
            setLanguage(updatedUser.preferredLanguage || 'en');
        } else {
            setImpersonatedUser(updatedUser);
        }

        setSaveStatus('idle');
        setCurrentView('dashboard');
    };

    const handleUpdatePatient = async (patient: JoinedPatientData) => {
        const full = await loadPatientDetails(patient);
        if (!full) return;
        setSelectedPatient(full);
        setIntakeInitialViewState('tabs');
        showIntake();
    };

    const handleAddPatient = () => {
        if (!appUser) return;
        const newPatient: Partial<JoinedPatientData> = {
            fullName: '',
            birthDate: '',
            identityNumber: '',
            email: '',
            mobile: '',
            medicalRecord: {},
            questionnaireResponse: undefined,
            caretakerId: viewAsCaretakerId || appUser.uid,
        };
        setSelectedPatient(newPatient);
        showIntake();
    };

    const handleSavePatient = async (patientData: JoinedPatientData, closeModal: boolean = true): Promise<boolean> => {
        if (!appUser) return false;
        setSaveStatus('saving');
        setErrorMessage('');

        try {
            const isNewPatient = !patientData.id;
            const { medicalRecord, questionnaireResponse, pendingReadings, ...pii } = patientData;

            // 1. Validation (Duplicates)
            const identityNumber = pii.identityNumber;
            const email = pii.email;

            if (!identityNumber) throw new Error("Identity Number cannot be empty");

            const identityQuery = query(collection(db, "patients"), where("identityNumber", "==", identityNumber), where("caretakerId", "==", appUser.uid));
            const emailQuery = email ? query(collection(db, "patients"), where("email", "==", email), where("caretakerId", "==", appUser.uid)) : null;

            const [identitySnapshot, emailSnapshot] = await Promise.all([
                getDocs(identityQuery),
                emailQuery ? getDocs(emailQuery) : Promise.resolve({ empty: true, docs: [] })
            ]);

            if (isNewPatient) {
                if (!identitySnapshot.empty) throw new Error("A patient with this identity number already exists.");
                if (email && !emailSnapshot.empty) throw new Error("A patient with this email already exists.");
            } else {
                if (identitySnapshot.docs.some(doc => doc.id !== patientData.id)) throw new Error("A patient with this identity number already exists.");
                if (email && emailSnapshot.docs.some(doc => doc.id !== patientData.id)) throw new Error("A patient with this email already exists.");
            }

            // 2. Save PII
            const finalPatientId = await savePatient(pii, patientData.id);

            // 3. Save Medical Data
            if (medicalRecord) {
                // Manage Problem Reference Counts
                const newProblems: { problemId: string }[] = medicalRecord.problems || [];
                const oldMedicalDataRef = doc(db, 'patient_medical_data', finalPatientId);
                const oldMedicalDataSnap = await getDoc(oldMedicalDataRef);
                const oldData = oldMedicalDataSnap.exists() ? oldMedicalDataSnap.data() : {};
                const oldProblems: { problemId: string }[] = oldData.problems || [];

                const newProblemIds = new Set(newProblems.map(p => p.problemId));
                const oldProblemIds = new Set(oldProblems.map(p => p.problemId));

                const addedProblemIds = [...newProblemIds].filter(id => !oldProblemIds.has(id));
                const removedProblemIds = [...oldProblemIds].filter(id => !newProblemIds.has(id));

                for (const pid of addedProblemIds) {
                    if (pid) {
                        await updateDoc(doc(db, 'cfg_problems', pid), {
                            reference_count: increment(1)
                        }).catch(err => console.error("Failed to increment problem ref count", err));
                    }
                }
                for (const pid of removedProblemIds) {
                    if (pid) {
                        await updateDoc(doc(db, 'cfg_problems', pid), {
                            reference_count: increment(-1)
                        }).catch(err => logger.error("Failed to decrement problem ref count", err));
                    }
                }

                // Filter out UI-only fields (if any remained)
                const { condition, severity, lastTreatment, ...dataToSave } = medicalRecord as any;
                // medicalRecord is already mostly clean, but we ensure we don't overwrite server-only fields if they exist
                await saveMedicalData(finalPatientId, medicalRecord);
            }

            // 4. Save Questionnaire (if present and domain is set)
            if (questionnaireResponse && questionnaireResponse.domain) {
                await addQuestionnaireResponse(finalPatientId, questionnaireResponse);
            }

            // 5. Save measure readings (if entered in ProblemsProtocolsTab)
            if (pendingReadings && pendingReadings.length > 0) {
                await addMeasuredValueReading(finalPatientId, {
                    readings: pendingReadings,
                    usedMeasureIds: pendingReadings.map((r: any) => r.measureId)
                });
            }

            if (isNewPatient || closeModal) {
                logAction(appUser, {
                    category: 'patient',
                    action: isNewPatient ? 'create' : 'update',
                    entityType: 'patient',
                    entityId: finalPatientId,
                    patientId: finalPatientId,
                });
            }

            await fetchInitialData(appUser);
            if (closeModal) {
                handleCloseIntake();
            } else {
                const updatedPatient = { ...patientData, id: finalPatientId };
                setSelectedPatient(updatedPatient);
                setSaveStatus('success');
                setTimeout(() => setSaveStatus('idle'), 2000);
            }
            return true;

        } catch (error) {
            logger.error("Error saving patient data:", error);
            setErrorMessage(error instanceof Error ? error.message : "Failed to save patient data.");
            setSaveStatus('error');
            return false;
        }
    };

    // Leaves the intake / treatment state and shows `view` (the patient list by default).
    const leaveIntake = (view: View) => {
        setSelectedPatient(null);
        setActiveProtocol(null);
        setActiveTreatmentSession(null);
        setCurrentView(view);
        setSaveStatus('idle');
        setErrorMessage('');
        setIntakeInitialViewState('tabs');
        setIntakeInitialTab('personal');
        setIntakeReturnView(null);
    };

    // Sidebar "Patients" (always the patient list).
    const handleBackToDashboard = () => leaveIntake('dashboard');

    // Closing the intake: back to Today when it was opened from there, else the patient list.
    const handleCloseIntake = () => leaveIntake(intakeReturnView ?? 'dashboard');

    const handleStartTreatmentFlow = async (patient: JoinedPatientData, confirmedSameDay = false) => {
        // Appointments Step 6: warn (never block) when this patient already had a treatment today.
        if (!confirmedSameDay && patient.id && await hasTreatmentToday(patient.id).catch(() => false)) {
            setSameDayStartPatient(patient);
            return;
        }
        const full = await loadPatientDetails(patient);
        if (!full) return;
        setSelectedPatient(full);
        setIntakeInitialViewState('sessionOpening');
        showIntake();
    };

    const handleShowTreatments = async (patient: JoinedPatientData) => {
        const full = await loadPatientDetails(patient);
        if (!full) return;
        setSelectedPatient(full);
        setIntakeInitialViewState('tabs');
        setIntakeInitialTab('treatments');
        showIntake();
    };

    const handlePatientClick = async (patientIdInput: string | number) => {
        const patientId = String(patientIdInput).trim();
        logger.trace("App.handlePatientClick", `Received ID: "${patientId}" (input: ${patientIdInput})`);
        if (!patientId) return;

        let patient = patients.find(p => p.id === patientId || p.identityNumber === patientId);
        if (patient) {
            logger.trace("App.handlePatientClick", `Found patient in local state: "${patient.fullName}" (id: ${patient.id})`);
        }

        if (!patient) {
            logger.trace("App.handlePatientClick", `Patient not found in local state, fetching from Firestore...`);
            setIsLoading(true);
            try {
                // Try technical ID first
                let pDoc = await getDoc(doc(db, 'patients', patientId));

                // If not found, it might be an identity number used as an ID, or we need to query by identityNumber field
                if (!pDoc.exists()) {
                    logger.trace("App.handlePatientClick", `Doc "${patientId}" not found, trying identityNumber query...`);
                    const q = query(collection(db, 'patients'), where('identityNumber', '==', patientId));
                    const qSnap = await getDocs(q);
                    if (!qSnap.empty) {
                        pDoc = qSnap.docs[0];
                        logger.trace("App.handlePatientClick", `Found doc via identityNumber query. Doc ID: ${pDoc.id}`);
                    }
                }

                if (pDoc.exists()) {
                    const data = pDoc.data();
                    logger.trace("App.handlePatientClick", `Fetched data for "${data.fullName}". Document ID: ${pDoc.id}`);
                    const pii = { ...data, id: pDoc.id, patientId: pDoc.id } as any;
                    const mDoc = await getDoc(doc(db, 'patient_medical_data', pDoc.id));
                    const medicalRecord = mDoc.exists() ? { ...mDoc.data(), id: mDoc.id, patientId: pDoc.id } : { patientId: pDoc.id };
                    patient = { ...pii, medicalRecord };
                } else {
                    logger.warn(`[TRACER] App.handlePatientClick: No patient document found for "${patientId}"`);
                }
            } catch (err) {
                logger.error("[TRACER] App.handlePatientClick: Deep link fetch failed:", err);
            } finally {
                setIsLoading(false);
            }
        }
        if (patient) {
            logger.trace("App.handlePatientClick", `Successfully resolved patient, showing treatments view.`);
            handleShowTreatments(patient);
        }
    };


    const renderContent = () => {
        const path = window.location.pathname;
        if (path.startsWith('/feedback/')) {
            const sessionId = path.split('/')[2];
            if (sessionId) {
                return <FeedbackStandaloneView sessionId={sessionId} />;
            }
        }

        if (!authReady) return <div className="flex justify-center items-center h-screen"><div><T>Initializing...</T></div></div>;
        if (!appUser) return <Login />;
        // The User Terms config could not be read: acceptance cannot be checked, so no screen opens.
        if (userTermsLoadFailed || userTermsCfg === null) {
            return (
                <div className="flex justify-center items-center h-screen p-4">
                    <div className="max-w-md text-center space-y-4">
                        <p className="text-gray-800"><T>The app could not check whether you have accepted the Terms of Use. Please check your internet connection and try again.</T></p>
                        <div className="flex justify-center gap-3">
                            <button type="button" onClick={retryUserTermsConfig} disabled={userTermsRetrying} className="px-4 py-2 rounded bg-amber-500 text-white disabled:opacity-50"><T>Try again</T></button>
                            <button type="button" onClick={handleLogout} disabled={userTermsRetrying} className="px-4 py-2 rounded border border-gray-300 bg-white text-gray-800 disabled:opacity-50"><T>Logout</T></button>
                        </div>
                    </div>
                </div>
            );
        }
        // F3: until the current User Terms are accepted, no other screen is reachable.
        if (!termsAccepted) {
            return <UserTermsAcceptance user={appUser} termsConfig={userTermsCfg} onAccepted={reloadAppUser} onDeclined={handleLogout} />;
        }
        if (isLoading && currentView === 'dashboard') return <LoadingState fullPage rows={5} label={<T>Loading Patient Data...</T>} />;

        const dashboardModalViews = ['patient_intake', 'protocol_selection', 'treatment_history'];
        // The intake is an overlay: opened from Today, Today stays underneath it (not the patient list).
        const todayUnderIntake = currentView === 'patient_intake' && intakeReturnView === 'appointments_today';
        const isDashboardView = !todayUnderIntake && (currentView === 'dashboard' || dashboardModalViews.includes(currentView));
        const effectiveUser = impersonatedUser || appUser;

        const patientsDashboardEl = (
            <PatientsDashboard user={appUser} visibleFields={getVisiblePatientListFields(appConfig?.patientListSettings?.availableFields, effectiveUser?.patientListFields)} defaultSort={effectiveUser?.patientListSort} patients={patients} onAddPatient={handleAddPatient} onUpdatePatient={handleUpdatePatient} onShowTreatments={handleShowTreatments} onStartTreatment={handleStartTreatmentFlow} isSaving={saveStatus === 'saving'} caretakerId={viewAsCaretakerId || appUser.uid} treatmentCounts={treatmentCounts} detailsLoading={patientDetailsLoading} onOpenToday={handleTodayClick} />
        );

        // Today's agenda; wide screens can also show the patient list next to it (My Profile → Screen layout).
        // Wait for the viewed caretaker's profile under "View As" (their working hours).
        const todayEl = (viewAsCaretakerId && !impersonatedUser)
            ? <LoadingState rows={3} label={<T>Loading...</T>} />
            : <TodayPage
                caretaker={effectiveUser}
                actor={appUser}
                appConfig={appConfig}
                appointments={todayAppointments.appointments}
                loadError={!!todayAppointments.error}
                patients={patients}
                readOnly={!!viewAsCaretakerId && viewAsCaretakerId !== appUser.uid}
                onStartTreatment={p => handleStartTreatmentFlow(p)}
                onOpenPatient={handleOpenPatientFromToday}
            />;
        const homeSplit = homeSplitAvailable && appUser.homeLayout === 'todayAndPatients';

        const sidebarEl = (
            <Sidebar
                user={appUser}
                onLogout={handleLogout}
                onAdminClick={handleAdminClick}
                onPointsAdminClick={handlePointsAdminClick}
                onPointGroupsAdminClick={handlePointGroupsAdminClick}
                onBodyModelAdminClick={handleBodyModelAdminClick}
                onPointSideAnalysisClick={handlePointSideAnalysisClick}
                onUserDetailsClick={handleUserDetailsClick}
                onPatientsClick={handleBackToDashboard}
                onTodayClick={handleTodayClick}
                onCalendarClick={handleCalendarClick}
                onKnowledgeClick={handleKnowledgeClick}
                knowledgeEnabled={knowledgeEnabled}
                todayAppointments={todayAppointments.appointments}
                onDataAnalysisClick={handleDataAnalysisClick}
                onAppSettingsClick={handleAppSettingsClick}
                onMeasuresAdminClick={handleMeasuresAdminClick}
                onProblemsAdminClick={handleProblemsAdminClick}
                onQuestionnaireAdminClick={handleQuestionnaireAdminClick}
                onUserManagementClick={() => setCurrentView('admin_users')}
                onActivityLogClick={handleActivityLogClick}
                viewAsCaretakerId={viewAsCaretakerId}
                onViewAsCaretakerChange={setViewAsCaretakerId}
                activeView={isSettingsModalOpen ? 'app_settings' : todayUnderIntake ? 'appointments_today' : isDashboardView ? 'patients' : currentView}
            />
        );

        return (
            <div className={isCompactNav ? 'flex flex-col' : 'flex h-screen'} style={isCompactNav ? { height: '100dvh' } : undefined}>
                {isCompactNav
                    ? <MobileNav open={navOpen} onOpenChange={setNavOpen}>{sidebarEl}</MobileNav>
                    : sidebarEl}
                <main className={`flex-grow min-w-0 p-4 md:p-8 overflow-y-auto${isCompactNav ? ' min-h-0' : ''}`}>
                    {/* A screen opened for the first time loads its code: the sidebar stays, the page shows a loader */}
                    <Suspense fallback={<LoadingState rows={5} label={<T>Loading...</T>} />}>
                        {
                            isDashboardView ?
                                patientsDashboardEl
                                : currentView === 'user_details' && effectiveUser ?
                                    <Modal isOpen={true} onClose={() => setCurrentView('dashboard')} title={tMyProfile} icon={UserIcon} isFlex>
                                        <UserDetails user={effectiveUser} onSave={handleSaveUser} onBack={() => setCurrentView('dashboard')} fixedActions />
                                    </Modal>
                                    : currentView === 'onboarding_test' ?
                                        <UserDetails user={appUser} onSave={handleSaveUser} isOnboarding={true} onBack={() => { }} />
                                        : currentView === 'admin_protocols' ?
                                            <ProtocolAdmin />
                                            : currentView === 'admin_points' ?
                                                <PointsAdmin />
                                                : currentView === 'admin_point_groups' ?
                                                    <PointGroupAdmin />
                                                    : currentView === 'admin_body_model' ?
                                                        <BodyModelTuner />
                                                        : currentView === 'point_side_analysis' ?
                                                            <PointSideAnalysis />
                                                            : currentView === 'admin_measures' ?
                                                                <MeasureAdmin />
                                                                : currentView === 'admin_problems' ?
                                                                    <ProblemAdmin />
                                                                    : currentView === 'admin_questionnaires' ?
                                                                        <QuestionnaireAdmin />
                                                                        : currentView === 'admin_users' ?
                                                                            <UserManagement />
                                                                            : currentView === 'activity_log' ?
                                                                                <ActivityLog />
                                                                                : currentView === 'data_analysis' && effectiveUser ?
                                                                                    <Modal isOpen={true} onClose={() => setCurrentView('dashboard')} title={tTreatmentEffectiveness} icon={BarChart2} isFlex={true}>
                                                                                        <TreatmentEffectiveness user={effectiveUser} onPatientClick={handlePatientClick} />
                                                                                    </Modal>
                                                                                    : (currentView === 'appointments_today' || todayUnderIntake) ?
                                                                                        homeSplit
                                                                                            ? <SplitLayout
                                                                                                storageKey="homeSplitRatio"
                                                                                                defaultRatio={42}
                                                                                                minRatio={30}
                                                                                                maxRatio={60}
                                                                                                startLabel={tTodayPaneLabel}
                                                                                                endLabel={tPatientsPaneLabel}
                                                                                                start={<div className="p-1">{todayEl}</div>}
                                                                                                end={<div className="p-1">{patientsDashboardEl}</div>}
                                                                                            />
                                                                                            : todayEl
                                                                                        : currentView === 'appointments_calendar' ?
                                                                                            // Wait for the viewed caretaker's profile under "View As" (their working hours).
                                                                                            (viewAsCaretakerId && !impersonatedUser)
                                                                                                ? <LoadingState rows={3} label={<T>Loading...</T>} />
                                                                                                : <CalendarPage
                                                                                                    caretaker={effectiveUser}
                                                                                                    actor={appUser}
                                                                                                    appConfig={appConfig}
                                                                                                    patients={patients.filter(p => p.id).map(p => ({ id: p.id as string, fullName: p.fullName, mobile: p.mobile, identityNumber: p.identityNumber, email: p.email }))}
                                                                                                    readOnly={!!viewAsCaretakerId && viewAsCaretakerId !== appUser.uid}
                                                                                                    initialDate={calendarFocusDate}
                                                                                                    onBackToPatient={calendarReturnPatient ? handleBackToPatient : undefined}
                                                                                                    backToPatientName={calendarReturnPatient?.fullName}
                                                                                                />
                                                                                            : currentView === 'knowledge' && knowledgeEnabled ?
                                                                                                <KnowledgePage key={knowledgeKey} appConfig={appConfig} />
                                                                                                : null
                        }

                        {currentView === 'patient_intake' && selectedPatient && appUser &&
                            <PatientIntake
                                patient={selectedPatient}
                                user={appUser}
                                onSave={handleSavePatient}
                                onClose={handleCloseIntake}
                                saveStatus={saveStatus}
                                errorMessage={errorMessage}
                                onUpdate={(patientData) => handleSavePatient(patientData, false)}
                                initialViewState={intakeInitialViewState}
                                initialTab={intakeInitialTab}
                                onTreatmentComplete={() => fetchInitialData(appUser, viewAsCaretakerId || undefined)}
                                onOpenCalendar={handleOpenCalendarFromPatient}
                            />
                        }

                        {/* Second treatment today (Appointments Step 6): warn, never block. Same text as in the intake. */}
                        <ConfirmationModal
                            isOpen={!!sameDayStartPatient}
                            title={<T>Treatment already recorded today</T>}
                            message={<T>This patient already had a treatment today. Start another one?</T>}
                            confirmLabel={<T>Start another treatment</T>}
                            onConfirm={() => {
                                const p = sameDayStartPatient;
                                setSameDayStartPatient(null);
                                if (p) handleStartTreatmentFlow(p, true);
                            }}
                            onCancel={() => setSameDayStartPatient(null)}
                            showCancelButton
                        />

                        {appUser && isSettingsModalOpen && (
                            <Modal
                                isOpen={isSettingsModalOpen}
                                onClose={() => setIsSettingsModalOpen(false)}
                                title={tAppSettings}
                                icon={Settings}
                            >
                                <ApplicationSettings user={appUser} onClose={() => setIsSettingsModalOpen(false)} />
                            </Modal>
                        )}
                    </Suspense>

                </main>
            </div>
        );
    };

    return <>{renderContent()}</>;
};

const App: React.FC = () => (
    <TranslationProvider>
        <AppInner />
    </TranslationProvider>
);

export default App;

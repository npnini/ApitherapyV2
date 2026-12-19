import React, { useState, useEffect } from 'react';
import { doc, getDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { Loader, CheckCircle, AlertTriangle, Activity, Info, Calendar } from 'lucide-react';
import styles from './FeedbackStandaloneView.module.css';
import TreatmentSummary from './TreatmentSummary';
import { TreatmentSession } from '../../types/treatmentSession';
import CompoundInput from '../shared/CompoundInput';
import { COMPOUND_STRINGS_HE } from '../../utils/measures/compound';
import {
    MeasureInputValue,
    compoundKindOf, isCompoundMeasure, isMeasureInputAcceptable, toMeasureReading,
} from '../../utils/measures/measureInput';

interface MeasureDef {
    id: string;
    name: any;
    description: any;
    type?: string;
    compoundKind?: string;
    min: number;
    max: number;
    improvementDirection: 'UP' | 'DOWN';
    /** false = the patient may leave it empty; missing (sessions created before this field) = required */
    required?: boolean;
}

interface FeedbackSession {
    treatmentId: string;
    patientId: string;
    status: 'pending' | 'completed' | 'expired';
    language: string;
    measures: MeasureDef[];
    responses?: Record<string, any>;
    feedbackText?: string;
    treatmentDate?: any;
    treatmentSummary?: string;
}

const getMLValue = (value: any, lang: string): string => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') return value[lang] || value.en || Object.values(value)[0] || '';
    return '';
};

// Simple translations dictionary for this standalone view, defaulting to Hebrew or falling back to English.
const translations: Record<string, Record<string, string>> = {
    'Loading...': {
        'en': 'Loading...',
        'he': 'טוען...'
    },
    'Invalid or expired link.': {
        'en': 'This feedback link is invalid or has expired.',
        'he': 'קישור זה אינו חוקי או שפג תוקפו.'
    },
    'Thank you! Your feedback has been recorded.': {
        'en': 'Thank you! Your feedback has been recorded.',
        'he': 'תודה רבה! המשוב שלך נקלט בהצלחה.'
    },
    'Post-Treatment Feedback': {
        'en': 'Post-Treatment Feedback',
        'he': 'משוב לאחר הטיפול'
    },
    'Please tell us how you feel today.': {
        'en': 'Please tell us how you feel today following your recent treatment.',
        'he': 'אנא ספר/י לנו איך את/ה מרגיש/ה היום בעקבות הטיפול האחרון שלך.'
    },
    'General Comments': {
        'en': 'General Comments',
        'he': 'הערות כלליות'
    },
    'Enter your feedback here...': {
        'en': 'Enter your feedback here...',
        'he': 'הזן/הזיני את המשוב שלך כאן...'
    },
    'Submit Feedback': {
        'en': 'Submit Feedback',
        'he': 'שלח משוב'
    },
    'Failed to submit feedback. Please try again.': {
        'en': 'Failed to submit feedback. Please try again.',
        'he': 'שליחת המשוב נכשלה. אנא נסה/י שוב.'
    },
    'Notice': {
        'en': 'Notice',
        'he': 'הודעה'
    },
    'Invalid link.': {
        'en': 'Invalid link.',
        'he': 'קישור לא תקין.'
    },
    '(optional)': {
        'en': '(optional)',
        'he': '(לא חובה)'
    },
    'You have already submitted feedback for this treatment.': {
        'en': 'You have already submitted feedback for this treatment.',
        'he': 'כבר שלחת משוב עבור טיפול זה.'
    },
    // {min} and {max} are replaced with the measure's range
    'Enter a number from {min} to {max}.': {
        'en': 'Enter a number from {min} to {max}.',
        'he': 'יש להזין מספר בין {min} ל-{max}.'
    },
    'This number is outside the allowed range.': {
        'en': 'This number is outside the allowed range.',
        'he': 'המספר מחוץ לטווח המותר.'
    },
};

/**
 * True when a number typed for a simple measure is outside the measure's min–max. Such a value is
 * also dropped by the server (onFeedbackSessionComplete), so the page refuses it first.
 */
const isOutOfRange = (m: MeasureDef, v: MeasureInputValue | undefined): boolean => {
    if (typeof v !== 'number' || isCompoundMeasure(m)) return false;
    const min = typeof m.min === 'number' ? m.min : null;
    const max = typeof m.max === 'number' ? m.max : null;
    return (min !== null && v < min) || (max !== null && v > max);
};

const FeedbackStandaloneView: React.FC<{ sessionId: string }> = ({ sessionId }) => {
    const [session, setSession] = useState<FeedbackSession | null>(null);
    const [treatment, setTreatment] = useState<TreatmentSession | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);

    // Form state
    const [feedbackText, setFeedbackText] = useState('');
    const [measureValues, setMeasureValues] = useState<Record<string, MeasureInputValue>>({});

    useEffect(() => {
        const fetchSession = async () => {
            try {
                const docRef = doc(db, 'feedback_sessions', sessionId);
                const docSnap = await getDoc(docRef);

                if (docSnap.exists()) {
                    const sessionData = docSnap.data() as FeedbackSession;
                    setSession(sessionData);
                } else {
                    setError('Invalid or expired link.');
                }
            } catch (err) {
                console.error("Error fetching session:", err);
                setError('Invalid or expired link.');
            } finally {
                setIsLoading(false);
            }
        };
        fetchSession();
    }, [sessionId]);

    const handleMeasureChange = (measureId: string, value: MeasureInputValue) => {
        setMeasureValues(prev => ({ ...prev, [measureId]: value }));
    };

    const handleSave = async () => {
        if (!session || isSaving || !isFormValid) return;
        setIsSaving(true);
        setError(null);

        try {
            const docRef = doc(db, 'feedback_sessions', sessionId);
            // Notice: The trigger expects exact structure.
            // and the firestore rules only allow specific keys: ['responses', 'status', 'completedAt', 'feedbackText']
            // responses: measureId → number (simple) or { value, compound } (compound measure:
            // the 0–10 score plus the entered count and unit); onFeedbackSessionComplete stores both.
            const responses: Record<string, unknown> = {};
            for (const m of session.measures || []) {
                const reading = toMeasureReading(m, measureValues[m.id]);
                if (!reading) continue;
                responses[m.id] = reading.compound ? { value: reading.value, compound: reading.compound } : reading.value;
            }
            await updateDoc(docRef, {
                status: 'completed',
                responses,
                feedbackText: feedbackText,
                completedAt: serverTimestamp(),
                event: 'post'
            });

            setSession({ ...session, status: 'completed' });
        } catch (err) {
            console.error("Error updating session:", err);
            setError('Failed to submit feedback. Please try again.');
        } finally {
            setIsSaving(false);
        }
    };

    const lang = session?.language || 'he';
    const isRtl = lang === 'he' || lang === 'ar';
    const t = (key: string) => translations[key]?.[lang] || translations[key]?.['en'] || key;
    // Compound-measure input strings: Hebrew from the shared table, English as written.
    const tCompound = (key: string) => (lang === 'he' ? COMPOUND_STRINGS_HE[key] || key : key);

    if (isLoading) {
        return (
            <div className={styles.loadingContainer}>
                <Loader size={48} className={styles.spinner} />
                <p>{t('Loading...')}</p>
            </div>
        );
    }

    if (error || !session) {
        return (
            <div className={styles.cardContainer} dir={isRtl ? 'rtl' : 'ltr'}>
                <div className={styles.card}>
                    <AlertTriangle size={48} className={styles.errorIcon} />
                    <h2 className={styles.title}>{t('Notice')}</h2>
                    <p className={styles.message}>{error ? t(error) : t('Invalid link.')}</p>
                </div>
            </div>
        );
    }

    if (session.status === 'completed') {
        return (
            <div className={styles.cardContainer} dir={isRtl ? 'rtl' : 'ltr'}>
                <div className={styles.card}>
                    <CheckCircle size={64} className={styles.successIcon} />
                    <h2 className={styles.title}>{t('Thank you! Your feedback has been recorded.')}</h2>
                </div>
            </div>
        );
    }

    const measures = session.measures || [];
    const isFormValid = measures.every(m =>
        isMeasureInputAcceptable(m, measureValues[m.id], m.required !== false) && !isOutOfRange(m, measureValues[m.id]));
    const rangeMessage = (m: MeasureDef): string =>
        typeof m.min === 'number' && typeof m.max === 'number'
            ? t('Enter a number from {min} to {max}.').replace('{min}', String(m.min)).replace('{max}', String(m.max))
            : t('This number is outside the allowed range.');

    return (
        <div className={styles.cardContainer} dir={isRtl ? 'rtl' : 'ltr'}>
            <div className={styles.grid}>
                <div className={styles.leftPane}>
                    <div className={styles.header}>
                        <Info size={24} className={styles.headerIcon} />
                        <h2 className={styles.title}>{t('Treatment Summary')}</h2>
                    </div>
                    <div className={styles.infoBlock}>
                        <span className={styles.infoLabel}><Calendar size={14} /> {t('Date & Time')}</span>
                        <span className={styles.infoContent}>
                            {session.treatmentDate ? (
                                session.treatmentDate.seconds 
                                    ? new Date(session.treatmentDate.seconds * 1000).toLocaleString(lang)
                                    : new Date(session.treatmentDate).toLocaleString(lang)
                            ) : '-'}
                        </span>
                    </div>

                    <div className={styles.infoBlock}>
                        <span className={styles.infoLabel}><Activity size={14} /> {t('Protocols')}</span>
                        <p className={styles.infoContent}>{session.treatmentSummary || t('General Treatment')}</p>
                    </div>
                </div>

                <div className={styles.rightPane}>
                    <div className={styles.card}>
                        <div className={styles.header}>
                            <Activity size={32} className={styles.headerIcon} />
                            <h1 className={styles.title}>{t('Post-Treatment Feedback')}</h1>
                        </div>

                        <p className={styles.subtitle}>{t('Please tell us how you feel today.')}</p>

                        <div className={styles.formContainer}>
                            <div className={styles.measuresGrid}>
                                {measures.map(measure => {
                                    const value = measureValues[measure.id] ?? '';
                                    return (
                                        <div key={measure.id} className={styles.measureItem}>
                                            <div className={styles.measureHeader}>
                                                <span className={styles.measureName}>{getMLValue(measure.name, lang)}{measure.required === false ? ` ${t('(optional)')}` : ''}</span>
                                                <span className={styles.measureDesc}>{getMLValue(measure.description, lang)}</span>
                                            </div>
                                            {isCompoundMeasure(measure) ? (
                                                <CompoundInput
                                                    kind={compoundKindOf(measure)}
                                                    value={typeof value === 'object' ? value : undefined}
                                                    onChange={draft => handleMeasureChange(measure.id, draft)}
                                                    t={tCompound}
                                                    measureName={getMLValue(measure.name, lang)}
                                                />
                                            ) : (
                                            <input
                                                type="number"
                                                className={styles.measureInput}
                                                value={typeof value === 'object' ? '' : value}
                                                min={measure.min}
                                                max={measure.max}
                                                placeholder={`${measure.min ?? 0} – ${measure.max ?? 10}`}
                                                onChange={e => handleMeasureChange(measure.id, e.target.value === '' ? '' : Number(e.target.value))}
                                            />
                                            )}
                                            {isOutOfRange(measure, measureValues[measure.id]) && (
                                                <span className={styles.rangeError} role="alert">{rangeMessage(measure)}</span>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>

                            <div className={styles.section}>
                                <h4 className={styles.sectionTitle}>{t('General Comments')}</h4>
                                <textarea
                                    className={styles.textarea}
                                    value={feedbackText}
                                    onChange={e => setFeedbackText(e.target.value)}
                                    placeholder={t('Enter your feedback here...')}
                                    rows={4}
                                />
                            </div>

                            {error && (
                                <div className={styles.errorMessage}>
                                    <AlertTriangle size={16} /> {t(error)}
                                </div>
                            )}

                            <button
                                className={styles.submitBtn}
                                onClick={handleSave}
                                disabled={!isFormValid || isSaving}
                            >
                                {isSaving ? <Loader size={20} className={styles.spinner} /> : <CheckCircle size={20} />}
                                {t('Submit Feedback')}
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default FeedbackStandaloneView;

import React, { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ref as sRef, getBytes } from 'firebase/storage';
import { storage } from '../../firebase';
import { T, useT, useTranslationContext } from '../T';
import { AppUser } from '../../types/user';
import { UserTermsConfig } from '../../types/userTerms';
import { acceptUserTerms, logUserTermsDeclined, callableErrorMessage } from '../../services/userService';
import { logger } from '../../utils/logger';
import { getTermsStatements, TWO_STEP_VERIFICATION_SETTINGS_URL } from './termsStatements';
import styles from './UserTermsAcceptance.module.css';

// The PDF viewer (pdf.js) is large: loaded only when this screen opens
const PdfViewer = lazy(() => import('../PdfViewer/PdfViewer'));

interface UserTermsAcceptanceProps {
    user: AppUser;
    termsConfig: UserTermsConfig;
    /** Called after a successful acceptance; re-reads the user record. */
    onAccepted: () => Promise<void>;
    /** Called after Decline; signs the user out. */
    onDeclined: () => Promise<void>;
}

const LANGUAGE_NAMES: Record<string, string> = { he: 'עברית', en: 'English' };

/**
 * F3 – User Terms acceptance screen (Functional Spec – Registration, Roles, Plans and User Terms, §4, §6).
 * Shows the current version's PDF in the user's language (with a switch to the other languages and a
 * download link). Two statements, each with its own checkbox (Terms of Use v0.4, Annex C): agreement,
 * and the 2-Step Verification declaration. Accept is enabled only after both are ticked. Decline signs
 * the user out. No other screen is reachable until the current version is accepted.
 * The statements are fixed legal text per language (termsStatements.ts), not machine-translated.
 */
const UserTermsAcceptance: React.FC<UserTermsAcceptanceProps> = ({ user, termsConfig, onAccepted, onDeclined }) => {
    const { language, direction } = useTranslationContext();
    const version = termsConfig.currentVersion || '';
    const files = termsConfig.versions?.[version]?.files || {};
    const languages = useMemo(() => Object.keys(files).sort(), [files]);

    const initialLang = languages.includes(language) ? language
        : (user.preferredLanguage && languages.includes(user.preferredLanguage)) ? user.preferredLanguage
        : languages.includes('he') ? 'he' : (languages[0] || '');
    const [fileLang, setFileLang] = useState<string>(initialLang);
    const [fileBytes, setFileBytes] = useState<ArrayBuffer | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [checked, setChecked] = useState(false);
    const [mfaChecked, setMfaChecked] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const statements = getTermsStatements(language);

    const tAcceptFailed = useT('Your acceptance of the Terms of Use could not be saved. Please try again.');
    const tDocumentTitle = useT('Terms of Use');

    // Follow the app language when it changes and a file exists in it
    useEffect(() => {
        if (languages.includes(language)) setFileLang(language);
    }, [language, languages]);

    useEffect(() => {
        const path = files[fileLang]?.path;
        if (!path) { setFileBytes(null); return; }
        let cancelled = false;
        setLoadError(false);
        setFileBytes(null);
        // The bytes feed the viewer, Download and Print (one read from Storage)
        getBytes(sRef(storage, path))
            .then(bytes => { if (!cancelled) setFileBytes(bytes); })
            .catch(err => {
                logger.error('Failed to load User Terms file:', err);
                if (!cancelled) setLoadError(true);
            });
        return () => { cancelled = true; };
    }, [fileLang, files]);

    const handleAccept = async () => {
        if (!checked || !mfaChecked || busy) return;
        setBusy(true);
        setError(null);
        try {
            await acceptUserTerms(version, fileLang, true);
            await onAccepted();
        } catch (err) {
            logger.error('User Terms acceptance failed:', err);
            setError(callableErrorMessage(err, tAcceptFailed));
            setBusy(false);
        }
    };

    const handleDecline = async () => {
        if (busy) return;
        setBusy(true);
        try {
            await logUserTermsDeclined(version);
        } catch (err) {
            logger.error('Logging the User Terms decline failed:', err);
        }
        await onDeclined();
    };

    // Layout (UserTermsAcceptance.module.css): one screen high. Header and footer stay visible;
    // the document area in the middle takes the remaining height. The PDF viewer (PdfViewer) shows
    // the pages as wide as that area, with zoom, Download and Print in its toolbar.
    return (
        <div dir={direction} className={styles.page}>
            <div className={styles.card}>
                <div className={styles.header}>
                    <div className={styles.titleRow}>
                        <div className={styles.title}>
                            <h1><T>Terms of Use</T></h1>
                            <span className={styles.version}><T>Version</T> {version}</span>
                        </div>
                        <div className={styles.tools}>
                            {languages.length > 1 && (
                                <div className="flex flex-wrap gap-2" role="group">
                                    {languages.map(l => (
                                        <button
                                            key={l}
                                            type="button"
                                            onClick={() => setFileLang(l)}
                                            className={`px-3 py-1 rounded-full border text-sm ${l === fileLang ? 'bg-amber-500 text-white border-amber-500' : 'bg-white text-gray-800 border-gray-300'}`}
                                            aria-pressed={l === fileLang}
                                        >
                                            {LANGUAGE_NAMES[l] || l.toUpperCase()}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                    <p className={styles.intro}>
                        <T>To use the app, please read and accept the Terms of Use.</T>
                    </p>
                </div>

                <div className={styles.document}>
                    {fileBytes ? (
                        <Suspense fallback={<div className={styles.placeholder}><T>Loading...</T></div>}>
                            <PdfViewer
                                bytes={fileBytes}
                                fileName={`Terms of Use ${version} (${fileLang}).pdf`}
                                title={tDocumentTitle}
                                downloadLabel={<T>Download the Terms of Use (PDF)</T>}
                                printLabel={<T>Print the Terms of Use</T>}
                            />
                        </Suspense>
                    ) : (
                        <div className={styles.placeholder}>
                            {loadError ? <T>The Terms of Use document could not be loaded. Please try again later.</T> : <T>Loading...</T>}
                        </div>
                    )}
                </div>

                <div className={styles.footer}>
                    {error && <p className="text-sm text-red-700 w-full" role="alert">{error}</p>}
                    <div className={styles.statements}>
                        <label className={styles.consent}>
                            <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => setChecked(e.target.checked)}
                                disabled={busy}
                            />
                            <span>{statements.agree}</span>
                        </label>
                        <div>
                            <label className={styles.consent}>
                                <input
                                    type="checkbox"
                                    checked={mfaChecked}
                                    onChange={e => setMfaChecked(e.target.checked)}
                                    disabled={busy}
                                />
                                <span>{statements.twoStepVerification}</span>
                            </label>
                            <a
                                href={TWO_STEP_VERIFICATION_SETTINGS_URL}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={`${styles.helpLink} underline text-blue-700`}
                            >
                                <T>Open your Google 2-Step Verification settings</T>
                            </a>
                        </div>
                    </div>
                    <div className={styles.buttons}>
                        <button
                            type="button"
                            onClick={handleAccept}
                            disabled={!checked || !mfaChecked || busy || !fileBytes}
                            className={`${styles.button} ${styles.acceptButton}`}
                        >
                            <T>I accept</T>
                        </button>
                        <button
                            type="button"
                            onClick={handleDecline}
                            disabled={busy}
                            className={`${styles.button} ${styles.declineButton}`}
                        >
                            <T>Decline and sign out</T>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default UserTermsAcceptance;

/**
 * The two statements of the Terms of Use acceptance screen (Terms of Use v0.4, Annex C).
 *
 * Legal text: written here word for word as in each language's PDF, and never sent to machine
 * translation (<T>), so the screen says exactly what the signed document says (§1.3: the Hebrew
 * version prevails). When Annex C changes, change these texts with it.
 * A language not listed here shows the English text.
 */
export interface TermsStatements {
    /** Agreement to the Terms of Use, Privacy Policy and Data Processing Agreement. */
    agree: string;
    /** Declaration that 2-Step Verification is on (Terms of Use §4.8–4.9). */
    twoStepVerification: string;
}

const STATEMENTS: Record<string, TermsStatements> = {
    en: {
        agree: 'I have read and agree to the Terms of Use, including the Privacy Policy and the Data Processing Agreement.',
        twoStepVerification: 'I have enabled two-step verification on my account.',
    },
    he: {
        agree: 'קראתי ואני מסכים לתנאי השימוש, כולל מדיניות הפרטיות והסכם עיבוד המידע.',
        twoStepVerification: 'הפעלתי בחשבון שלי אימות דו-שלבי.',
    },
};

export const getTermsStatements = (language: string): TermsStatements =>
    STATEMENTS[language] || STATEMENTS.en;

/** Google's 2-Step Verification settings page (also given in Annex D). */
export const TWO_STEP_VERIFICATION_SETTINGS_URL = 'https://myaccount.google.com/signinoptions/twosv';

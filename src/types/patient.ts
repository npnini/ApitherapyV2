import { AppointmentPlan } from './appointments';
import type { CompoundValue } from '../utils/measures/compound';

export interface PatientDocument {
    id: string;
    url: string;         // Firebase Storage fullPath
    description: string;
    type: 'Document' | 'Image';
    createdAt: any;      // Firestore Timestamp
}

export interface BaseDocument {
    id?: string;
    createdTimestamp: any; // serverTimestamp
    updatedTimestamp: any; // serverTimestamp
}

export interface StatusHistoryItem {
    status: 'Active' | 'Inactive';
    timestamp: string;
    userId: string;
}

export interface PatientProblem {
    problemId: string;
    problemStatus: 'Active' | 'Inactive';
    problemStatusHistory?: StatusHistoryItem[];
}

export interface MedicalData extends BaseDocument {
    patientId: string;
    condition?: string;
    severity?: 'mild' | 'moderate' | 'severe';
    lastTreatment?: string;
    consentSignedUrl?: string;
    treatmentInstructionsSignedUrl?: string;
    problems?: PatientProblem[];
    measureIds?: string[];
}

export interface MeasuredValueReading extends BaseDocument {
    patientId: string;
    treatmentId?: string;
    note?: string;
    usedMeasureIds?: string[];
    event?: 'pre' | 'post';
    readings: Array<{
        measureId: string;
        value: string | number;
        /** Compound measures only: the entered count and unit; value is their 0–10 score. */
        compound?: CompoundValue;
    }>;
    protocolId?: string;
    problemId?: string;
}




export interface QuestionnaireResponse extends BaseDocument {
    patientId: string;
    domain?: string;
    version?: number;
    signature?: string;
    [key: string]: any; // for answers
}

export interface PatientData extends BaseDocument {
    fullName: string;
    birthDate: string;
    profession: string;
    address: string;
    identityNumber: string;
    email: string;
    mobile: string;
    caretakerId: string;
    gender?: 'male' | 'female';
    age: number | string;
    height?: string;
    weight?: string;
    /** Missing on patients created before the appointments feature; read via getEffectiveAppointmentPlan. */
    appointmentPlan?: AppointmentPlan;
}

export interface JoinedPatientData extends PatientData {
    medicalRecord?: Partial<MedicalData>;
    questionnaireResponse?: QuestionnaireResponse;
    /** Readings collected in ProblemsTab, to be written after patient ID is resolved. */
    pendingReadings?: Array<{ measureId: string; value: string | number; note?: string }>;
}

import { doc, collection, serverTimestamp, getDoc, setDoc, query, orderBy, getDocs, QueryDocumentSnapshot, limit, where } from 'firebase/firestore';
import { db } from '../firebase';
import { PatientData, MedicalData, QuestionnaireResponse, MeasuredValueReading } from '../types/patient';
import { TreatmentSession } from '../types/treatmentSession';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase';

/**
 * Recursively removes keys with 'undefined' values from an object.
 * Firestore does not support 'undefined' values.
 */
const stripUndefined = (obj: any): any => {
    if (obj && typeof obj === 'object') {
        // If it looks like a Firestore FieldValue (internal structure often has _methodName or similar)
        // or other non-plain objects we want to preserve, return it as is.
        if (obj.constructor && obj.constructor.name === 'FieldValue' ||
            (obj._methodName && typeof obj._methodName === 'string')) {
            return obj;
        }

        const newObj: any = Array.isArray(obj) ? [] : {};
        Object.keys(obj).forEach(key => {
            if (obj[key] !== undefined) {
                newObj[key] = stripUndefined(obj[key]);
            }
        });
        return newObj;
    }
    return obj;
};

/**
 * Saves or updates patient personal details in the 'patients' collection.
 */
export const savePatient = async (patientData: Partial<PatientData>, patientId?: string) => {
    let patientDocRef;
    if (patientId) {
        patientDocRef = doc(db, 'patients', patientId as string);
    } else {
        patientDocRef = doc(collection(db, 'patients'));
    }

    const timestamp = serverTimestamp();
    const dataToSave = {
        ...patientData,
        updatedTimestamp: timestamp,
    };

    if (!patientId) {
        (dataToSave as any).createdTimestamp = timestamp;
    }

    await setDoc(patientDocRef, stripUndefined(dataToSave), { merge: true });
    return patientDocRef.id;
};

/**
 * Saves or updates medical data in the root 'patient_medical_data' collection.
 */
export const saveMedicalData = async (patientId: string, medicalData: Partial<MedicalData>) => {
    const medicalDocRef = doc(db, 'patient_medical_data', patientId);
    const timestamp = serverTimestamp();

    const dataToSave = {
        ...medicalData,
        patientId,
        updatedTimestamp: timestamp,
    };

    const docSnap = await getDoc(medicalDocRef);
    if (!docSnap.exists()) {
        (dataToSave as any).createdTimestamp = timestamp;
    }

    await setDoc(medicalDocRef, stripUndefined(dataToSave), { merge: true });
    return patientId;
};

/**
 * Upserts a questionnaire response using a deterministic doc ID ({patientId}_{domain}).
 */
export const addQuestionnaireResponse = async (patientId: string, response: Partial<QuestionnaireResponse>) => {
    const domain = response.domain;
    if (!domain) {
        console.warn('addQuestionnaireResponse: no domain set, skipping save.');
        return;
    }
    const docId = `${patientId}_${domain}`;
    const docRef = doc(db, 'questionnaire_responses', docId);
    const timestamp = serverTimestamp();

    const dataToSave = {
        ...response,
        patientId,
        updatedTimestamp: timestamp,
    };

    return await setDoc(docRef, stripUndefined(dataToSave), { merge: true });
};

/**
 * Adds a measured value reading using a patientId-prefixed document ID.
 * Format: {patientId}_{timestamp} — lexicographically sortable, no composite index needed.
 */
export const addMeasuredValueReading = async (patientId: string, reading: Partial<MeasuredValueReading>, customId?: string): Promise<string> => {
    const timestamp = Date.now();
    const docId = customId || `${patientId}_${timestamp}`;
    const docRef = doc(db, 'measured_values', docId);
    const serverTs = serverTimestamp();

    const dataToSave = {
        ...reading,
        patientId,
        createdTimestamp: serverTs,
        updatedTimestamp: serverTs
    };

    await setDoc(docRef, stripUndefined(dataToSave));
    return docId;
};

/**
 * Saves a full treatment session to the root 'treatments' collection.
 * Document ID: {patientId}_{Date.now()} — composite key, same pattern as measured_values.
 */
export const saveTreatment = async (
    patientId: string,
    session: Omit<TreatmentSession, 'id' | 'createdTimestamp' | 'updatedTimestamp'>,
    docIdOverride?: string
): Promise<string> => {
    const timestamp = Date.now();
    const docId = docIdOverride || `${patientId}_${timestamp}`;
    const docRef = doc(db, 'treatments', docId);
    const serverTs = serverTimestamp();

    const dataToSave: any = {
        ...session,
        patientId,
        updatedTimestamp: serverTs,
    };

    // Check if document exists to preserve createdTimestamp
    const docSnap = await getDoc(docRef);
    if (!docSnap.exists()) {
        dataToSave.createdTimestamp = serverTs;
    }

    // Use merge: true to avoid overwriting createdTimestamp if it already exists
    await setDoc(docRef, stripUndefined(dataToSave), { merge: true });

    // Synchronize lastTreatment date in medical record for dashboard quick-view
    const medicalDocRef = doc(db, 'patient_medical_data', patientId);
    await setDoc(medicalDocRef, {
        lastTreatment: new Date().toISOString(),
        updatedTimestamp: serverTs
    }, { merge: true });

    return docRef.id;
};

/** A stored time (Firestore Timestamp, Date, millis or ISO string) in millis; 0 if absent. */
const toMillis = (value: any): number => {
    if (!value) return 0;
    if (typeof value.toMillis === 'function') return value.toMillis();
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? 0 : ms;
};

/**
 * Fetches the most recent treatment for a patient: the latest createdTimestamp, then the
 * highest treatmentNumber. Not ordered by document id: ids ("<patient>_<n>", older ones
 * "<patient>_<millis>") sort as text, so "_10" came before "_9" (Appointments plan Step 11).
 * Reads the patient's treatments and picks on the client, so no composite index is needed.
 */
export const getLatestTreatment = async (patientId: string): Promise<TreatmentSession | null> => {
    const snapshot = await getDocs(query(collection(db, 'treatments'), where('patientId', '==', patientId)));
    let latest: TreatmentSession | null = null;
    for (const d of snapshot.docs) {
        const t = { ...d.data(), id: d.id } as unknown as TreatmentSession;
        if (!latest
            || toMillis(t.createdTimestamp) > toMillis(latest.createdTimestamp)
            || (toMillis(t.createdTimestamp) === toMillis(latest.createdTimestamp) && (t.treatmentNumber ?? 0) > (latest.treatmentNumber ?? 0))) {
            latest = t;
        }
    }
    return latest;
};

/**
 * Updates a treatment session with a feedback measure reading ID and feedback text.
 */
export const updateTreatmentFeedback = async (treatmentId: string, feedbackReadingId: string, feedbackText: string): Promise<void> => {
    const docRef = doc(db, 'treatments', treatmentId);
    await setDoc(docRef, {
        patientFeedbackMeasureReadingId: feedbackReadingId,
        patientFeedback: feedbackText,
        updatedTimestamp: serverTimestamp()
    }, { merge: true });
};

/**
 * Returns the number of treatment sessions recorded for a patient.
 * Uses a __name__ range query — no composite Firestore index required.
 */
export const getTreatmentCount = async (patientId: string): Promise<number> => {
    const colRef = collection(db, 'treatments');
    const q = query(
        colRef,
        where('patientId', '==', patientId)
    );
    const snapshot = await getDocs(q);
    return snapshot.size;
};

/**
 * The number for a patient's next treatment: one more than the highest number already used,
 * read from both the treatmentNumber field and the "<patient>_<n>" document id. Not the count
 * plus one: when a treatment is missing (e.g. removed in the console) the count is lower than
 * the highest number, and count + 1 would name an existing treatment (decided 18/12/2026).
 */
export const getNextTreatmentNumber = async (patientId: string): Promise<number> => {
    const q = query(collection(db, 'treatments'), where('patientId', '==', patientId));
    const snapshot = await getDocs(q);
    const idPrefix = `${patientId}_`;
    let highest = 0;
    snapshot.forEach(d => {
        const fieldNumber = Number(d.data().treatmentNumber);
        if (Number.isInteger(fieldNumber) && fieldNumber > highest) highest = fieldNumber;
        if (d.id.startsWith(idPrefix)) {
            const idNumber = Number(d.id.slice(idPrefix.length));
            // Older ids end in a timestamp, not a sequence number: ignore those.
            if (Number.isInteger(idNumber) && idNumber < 1_000_000 && idNumber > highest) highest = idNumber;
        }
    });
    return highest + 1;
};

/**
 * Fetches all measured value readings for a patient, ordered ascending by document ID (= time).
 */
export const getMeasuredValueReadings = async (patientId: string): Promise<MeasuredValueReading[]> => {
    const colRef = collection(db, 'measured_values');
    const q = query(
        colRef,
        where('patientId', '==', patientId),
        orderBy('__name__', 'asc')
    );
    const snapshot = await getDocs(q);
    return snapshot.docs.map((doc) => {
        const data = doc.data();
        let readings = data.readings;

        // Backward compatibility: Handle legacy map-based readings
        if (readings && !Array.isArray(readings) && typeof readings === 'object') {
            readings = Object.entries(readings).map(([measureId, value]) => ({
                measureId,
                value: value as string | number
            }));
        }

        return {
            ...data,
            readings: readings || [],
            id: doc.id
        } as MeasuredValueReading;
    });
};

/**
 * Checks if a patient has any measured value readings.
 */
export const hasMeasuredValueReadings = async (patientId: string): Promise<boolean> => {
    const colRef = collection(db, 'measured_values');
    const q = query(
        colRef,
        where('patientId', '==', patientId),
        limit(1)
    );
    const snapshot = await getDocs(q);
    return !snapshot.empty;
};
/** Where a measure is in use: protocols that list it, and whether any patient has readings of it. */
export interface MeasureUsage {
    protocols: Array<{ id: string; name: string | Record<string, string> | null }>;
    hasReadings: boolean;
}

/**
 * Where a measure is in use (admin only). Runs in the getMeasureUsage Cloud Function, because readings
 * span all patients and an admin can't query them under the Firestore rules. Throws on failure, so
 * callers can refuse the action instead of assuming "not used".
 */
export const getMeasureUsage = async (measureId: string): Promise<MeasureUsage> => {
    const callable = httpsCallable<{ measureId: string }, MeasureUsage>(functions, 'getMeasureUsage');
    const result = await callable({ measureId });
    return result.data;
};

/**
 * Whether any patient has a recorded reading of the measure (admin only; see getMeasureUsage).
 * Throws on failure.
 */
export const isMeasureUsed = async (measureId: string): Promise<boolean> =>
    (await getMeasureUsage(measureId)).hasReadings;

export const requestMissingProblem = async (problemName: string, patientId: string) => {
    const callable = httpsCallable(functions, 'sendMissingProblemEmail');
    return await callable({ problemName, patientId });
};

import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';
import { collection, query, getDocs, orderBy, where } from 'firebase/firestore';
import { db, storage } from '../firebase';
import { Treatment } from '../types/treatment';

/**
 * Uploads a file to Firebase Storage.
 * @param file The file to upload.
 * @param folderPath The path in storage to upload the file to (e.g., 'point_documents').
 * @param customFileName Optional custom filename.
 * @returns A promise that resolves with the storage path (relative) of the file.
 */
export const uploadFile = async (file: File, folderPath: string, customFileName?: string): Promise<string> => {
    if (!file) {
        throw new Error("No file provided for upload.");
    }
    const fileName = customFileName ? `${new Date().getTime()}_${customFileName}` : `${new Date().getTime()}_${file.name}`;
    const storageRef = ref(storage, `${folderPath}/${fileName}`);

    // Set metadata to ensure correct encoding (especially for Hebrew/UTF-8)
    const metadata: any = {
        contentDisposition: 'inline'
    };
    if (file.type.startsWith('text/') || file.name.endsWith('.md') || file.name.endsWith('.txt')) {
        metadata.contentType = (file.type || 'text/plain') + '; charset=utf-8';
    } else if (file.type) {
        metadata.contentType = file.type;
    }

    await uploadBytes(storageRef, file, metadata);
    // Return the relative path instead of the download URL
    return storageRef.fullPath;
};

/** Largest file allowed in a patient's folder (storage.rules refuses 20 MB and above). */
export const PATIENT_FILE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Why a file can't be added to a patient's folder: 'type' (not a PDF or an image), 'size'
 * (20 MB or more), or '' when it can. Mirrors storage.rules, so the caretaker is told before uploading.
 */
export const patientFileProblem = (file: File): '' | 'type' | 'size' => {
    if (file.type !== 'application/pdf' && !file.type.startsWith('image/')) return 'type';
    if (file.size >= PATIENT_FILE_MAX_BYTES) return 'size';
    return '';
};

/**
 * Deletes a file from Firebase Storage.
 * @param pathOrUrl The storage path or public download URL of the file to delete.
 * @returns A promise that resolves when the file is deleted.
 */
export const deleteFile = async (pathOrUrl: string): Promise<void> => {
    if (!pathOrUrl) {
        return;
    }

    try {
        const storageRef = ref(storage, pathOrUrl);
        await deleteObject(storageRef);
    } catch (error: any) {
        console.error("Error deleting file from storage:", error);
        if (error.code === 'storage/object-not-found') {
            console.warn('Attempted to delete a file that does not exist in storage.');
        } else {
            throw new Error('Failed to delete the file.');
        }
    }
};

/**
 * Fetches all treatments for a specific patient, ordered by date.
 * @param patientId The ID of the patient.
 * @returns A promise that resolves to an array of treatments.
 */
export const getTreatmentsByPatientId = async (patientId: string): Promise<Treatment[]> => {
    if (!patientId) {
        throw new Error("Patient ID is required to fetch treatments.");
    }

    const treatmentsRef = collection(db, 'treatments');
    const q = query(
        treatmentsRef,
        where('__name__', '>=', `${patientId}_`),
        where('__name__', '<=', `${patientId}_\uf8ff`),
        orderBy('__name__', 'asc')
    );

    try {
        const querySnapshot = await getDocs(q);
        const treatments: Treatment[] = [];
        querySnapshot.forEach((doc) => {
            treatments.push({ id: doc.id, ...doc.data() } as Treatment);
        });
        return treatments;
    } catch (error) {
        console.error("Error fetching treatments:", error);
        throw new Error('Failed to fetch treatments.');
    }
};

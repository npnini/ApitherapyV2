// Must stay first: sets region and memory before any module defines a function.
import "./globalOptions.js";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { onCall, HttpsError, onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { Resend } from "resend";
import { randomUUID } from "crypto";
import { BigQuery } from "@google-cloud/bigquery";

import { v1 } from "@google-cloud/firestore";

// Appointments (docs/Future/Appointments-Implementation-Plan.md §1.2)
export { onAppointmentWritten } from "./appointments/onAppointmentWritten.js";
export { onTreatmentCreated } from "./appointments/onTreatmentCreated.js";
export { markMissedAppointments } from "./appointments/markMissedAppointments.js";

// Registration, roles, plans and User Terms (Functional Spec – Registration, Roles, Plans and User Terms)
export { registerUser } from "./users/registerUser.js";
export { acceptUserTerms, logUserTermsDeclined } from "./users/acceptUserTerms.js";
export { setUserRole } from "./users/setUserRole.js";
export { saveUserTermsFile, publishUserTerms } from "./users/userTermsAdmin.js";
export { getMeasureUsage } from "./measures/getMeasureUsage.js";
import { PATIENT_ROLES, escapeHtml, requireActive } from "./users/access.js";
import { Storage } from "@google-cloud/storage";

// Initialize the external clients right below your imports
const firestoreClient = new v1.FirestoreAdminClient();
const storage = new Storage();

admin.initializeApp();
const db = admin.firestore();

// BigQuery Dataset Configuration
const projectId = process.env.GCLOUD_PROJECT;
const BQ_DATASET = process.env.FUNCTIONS_EMULATOR
  ? "apitherapy_clinical_analytics_dev"
  : (projectId === "apitherapy-c94a6"
    ? "apitherapy_clinical_analytics_prod"
    : "apitherapy_clinical_analytics_stage");

/**
 * Resolves an entry from a language-keyed dictionary (email templates,
 * localized names, etc.), preferring `lang`, then `fallbackLang`, then the
 * first available entry. Centralizes this file's "index an object by a
 * language code" idiom so the dynamic-key lookup is justified in one place
 * instead of at every call site.
 */
function getByLanguage<T>(
  dict: Record<string, T> | null | undefined,
  lang: string,
  fallbackLang: string
): T | undefined {
  if (!dict) return undefined;
  // eslint-disable-next-line -- lang/fallbackLang are trusted language codes, never raw request input.
  return dict[lang] ?? dict[fallbackLang] ?? Object.values(dict)[0];
}

/**
 * 1. Scheduled Sweeper
 * Runs daily at 5:00 AM: cleans up expired sessions, then emails a feedback link (via Resend)
 * for every treatment completed since the last run that has no session or feedback yet.
 */
export const dailyFeedbackSweeper = onSchedule({ schedule: "0 5 * * *", timeZone: "Asia/Jerusalem", timeoutSeconds: 300 }, async () => {
  const now = admin.firestore.Timestamp.now();

  // A. Cleanup expired sessions
  const expiredQuery = await db.collection("feedback_sessions").where("expiresAt", "<", now).get();
  if (!expiredQuery.empty) {
    const batch = db.batch();
    expiredQuery.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    logger.info(`Cleaned up ${expiredQuery.size} expired feedback sessions.`);
  }

  // Fetch Config
  const configDoc = await db.collection("cfg_app_config").doc("main").get();
  const configData = configDoc.data() || {};
  const notificationSettings = configData.notificationSettings || {};

  const retentionDays = notificationSettings.feedbackRetentionDays || 7;

  // B. Treatments completed recently. Picked by completion, not creation: a treatment created
  // on one day and completed on another, or entered later for an earlier date, is still caught.
  // A treatment has no completion time of its own, but updatedTimestamp is one: once a treatment
  // is Completed the rules only let it change when feedback is recorded, and treatments with
  // feedback are skipped below. The window is 48 hours, not 24, so a run that fails or starts
  // late loses nothing; the duplicate check below keeps a treatment from being emailed twice.
  // It never reaches back past the session retention, because an expired session is deleted
  // (step A) and the duplicate check would no longer find it.
  const lookbackHours = Math.min(48, Number(retentionDays) * 24);
  const tsStart = admin.firestore.Timestamp.fromMillis(now.toMillis() - lookbackHours * 3600 * 1000);
  // One range filter on one field, so no composite index is needed; status is checked in code
  const recentSnapshot = await db.collection("treatments")
    .where("updatedTimestamp", ">=", tsStart)
    .get();
  const completedTreatments = recentSnapshot.docs.filter((d) => d.data().status === "Completed");
  const secretsDoc = await db.collection("cfg_secrets").doc("main").get();
  const apiKey = (secretsDoc.data()?.emailApiKey || "").trim();
  const senderEmail = (notificationSettings.senderEmail || "").trim() || "noreply@beelive.biz";
  const feedbackTemplates = notificationSettings.feedbackTemplateId || {};
  const defaultLang = configData.languageSettings?.defaultLanguage || "he";

  if (!apiKey) {
    logger.error("Email API Key missing in cfg_app_config/main");
    return;
  }

  const resend = new Resend(apiKey);

  const emailPromises: Promise<unknown>[] = [];
  let processedCount = 0;
  let sentCount = 0;
  let failedCount = 0;

  for (const doc of completedTreatments) {
    try {
      const treatment = doc.data();

      // Skip if feedback was already provided
      if (treatment.patientFeedbackMeasureReadingId) continue;

      // Skip if a session already exists to avoid duplicates
      const existingSession = await db.collection("feedback_sessions")
        .where("treatmentId", "==", doc.id)
        .get();

      if (!existingSession.empty) continue;

      const patientId = treatment.patientId;
      const patientDoc = await db.collection("patients").doc(patientId).get();
      const patient = patientDoc.data();

      if (!patient || !patient.email) {
        logger.warn(`Patient ${patientId} has no email. Skipping feedback email.`);
        continue;
      }

      // Determine the caretaker's preferred language
      let preferredLang = defaultLang;
      if (patient.caretakerId) {
        const caretakerDoc = await db.collection("users").doc(patient.caretakerId).get();
        if (caretakerDoc.exists) {
          preferredLang = caretakerDoc.data()?.preferredLanguage || defaultLang;
        }
      }

      // Select the template ID based on language
      const templateId = (getByLanguage<string>(feedbackTemplates, preferredLang, defaultLang) || "").trim();

      if (!templateId) {
        logger.warn(`No email template found for language ${preferredLang}. Skipping email.`);
        continue;
      }

      const sessionId = randomUUID();
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + Number(retentionDays));

      // Read the treatment's protocols once: their names go in the summary,
      // their measures make up the patient's form.
      const protocolNames: string[] = [];
      let measureIds: string[] = [];
      // A measure is required unless every protocol that has it marks it optional
      const requiredMeasureIds = new Set<string>();
      const collectMeasures = (data: admin.firestore.DocumentData) => {
        if (!Array.isArray(data.measureIds)) return;
        const optional = new Set<string>(Array.isArray(data.optionalMeasureIds) ? data.optionalMeasureIds : []);
        measureIds.push(...data.measureIds);
        data.measureIds.forEach((id: string) => { if (!optional.has(id)) requiredMeasureIds.add(id); });
      };
      const protocolIds: string[] = treatment.protocolIds || [];
      for (const pId of protocolIds) {
        const pDoc = await db.collection("cfg_protocols").doc(pId).get();
        if (pDoc.exists) {
          const data = pDoc.data() || {};
          protocolNames.push(getByLanguage<string>(data.name, preferredLang, "en") || "Unknown Protocol");
          collectMeasures(data);
        }
      }

      // A sensitivity test also asks the sensitivity protocol's measures,
      // as the caretaker's feedback screen does.
      if (treatment.isSensitivityTest) {
        const sensSnap = await db.collection("cfg_protocols").where("type", "==", "sensitivity").limit(1).get();
        if (!sensSnap.empty && !protocolIds.includes(sensSnap.docs[0].id)) {
          collectMeasures(sensSnap.docs[0].data() || {});
        }
      }

      // Measures keep the order set in each protocol definition; a measure
      // shared by two protocols is asked once, where it first appears.
      measureIds = [...new Set(measureIds)];

      // Fetch the full measure definitions because unauthenticated users
      // cannot read from cfg_measures collection.
      const measuresData: Record<string, unknown>[] = [];
      for (const mId of measureIds) {
        const mDoc = await db.collection("cfg_measures").doc(mId).get();
        if (mDoc.exists) {
          const data = mDoc.data() || {};
          measuresData.push({
            id: mDoc.id,
            name: data.name || {},
            description: data.description || {},
            type: data.type,
            compoundKind: data.compoundKind || null, // compound measures: 'frequency' | 'duration'
            // Range and direction for the patient page's number field (legacy `scale` map no longer used)
            min: typeof data.min === "number" ? data.min : null,
            max: typeof data.max === "number" ? data.max : null,
            improvementDirection: data.improvementDirection || null,
            required: requiredMeasureIds.has(mDoc.id), // false: the patient may leave it empty
          });
        }
      }

      // Persist the session and wait for the write to land before sending the
      // email, so the link is never mailed out ahead of the doc it points to.
      const sessionRef = db.collection("feedback_sessions").doc(sessionId);
      await sessionRef.set({
        treatmentId: doc.id,
        patientId: patientId,
        measures: measuresData, // Embedded array of objects
        // The measures the patient must answer; the Firestore rule refuses completing the
        // session without them (rules can't read the `required` flag inside `measures`).
        requiredMeasureIds: measuresData.filter((m) => m.required).map((m) => m.id),
        status: "pending",
        language: preferredLang, // Store the caretaker's preference
        treatmentDate: treatment.createdTimestamp || admin.firestore.FieldValue.serverTimestamp(),
        treatmentSummary: protocolNames.join(", "),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
      });

      const frontendDomain = (notificationSettings.frontendDomain || "beelive.biz").trim();
      const link = `https://${frontendDomain}/feedback/${sessionId}`;

      // Send Email
      const firstName = (patient.fullName || "").split(" ")[0] || "Patient";
      const fullName = patient.fullName || "Patient";

      emailPromises.push(
        resend.emails.send({
          to: patient.email,
          from: senderEmail,
          template: {
            id: templateId,
            variables: {
              patientName: firstName, // Maintain backward compatibility if user uses this
              firstName: firstName, // More explicit
              fullName: fullName, // Full name as requested
              sessionId: sessionId,
              feedbackLink: link,
            },
          }
        } as any).then(({ error }: { error: unknown }) => {
          // Resend reports a refused send in the result, not by throwing
          if (error) {
            failedCount++;
            logger.error(`Feedback email for treatment ${doc.id} (patient ${patientId}, template ${templateId}) refused by Resend:`, error);
          } else {
            sentCount++;
          }
        }).catch((err) => {
          failedCount++;
          logger.error(`Feedback email for treatment ${doc.id} (patient ${patientId}) could not reach Resend:`, err);
        })
      );
      processedCount++;
    } catch (err) {
      logger.error(`Failed to process feedback sweep for treatment ${doc.id}`, err);
    }
  }

  if (emailPromises.length > 0) {
    await Promise.all(emailPromises);
  }

  logger.info(`Feedback sweep complete. ${completedTreatments.length} treatments completed in the last ${lookbackHours} hours; ` +
    `generated sessions for ${processedCount}; emails accepted by Resend: ${sentCount}, failed: ${failedCount}.`);
});

/**
 * 2. Firestore Trigger
 * Fires when a feedback session is updated. If the status changes to 'completed',
 * it processes the data, saves it to measured_values, and updates the treatment document.
 */
/** A measure as embedded in a feedback session by dailyFeedbackSweeper. */
interface FeedbackSessionMeasure {
  id: string;
  type?: string;
  compoundKind?: string | null;
  min?: number | null;
  max?: number | null;
}

/**
 * Highest count per time unit for compound measures, as on the patient page
 * (src/utils/measures/compound.ts TIME_UNITS; keep the two in step).
 */
const COMPOUND_MAX_COUNT: Record<string, { frequency: number; duration: number }> = {
  second: { frequency: 59, duration: 59 },
  minute: { frequency: 59, duration: 59 },
  hour: { frequency: 59, duration: 23 },
  day: { frequency: 23, duration: 6 },
  week: { frequency: 6, duration: 4 },
  month: { frequency: 4, duration: 11 },
  year: { frequency: 11, duration: 1 },
};

/**
 * True when a patient's answer is one the feedback page could have produced: a number within the
 * measure's min–max, or for a compound measure a 0–10 score with a whole count 0 or more (up to
 * the unit's limit) and a known time unit.
 * @param {FeedbackSessionMeasure | undefined} m The measure, as stored in the session.
 * @param {unknown} value The answer's value.
 * @param {unknown} compound The compound part ({ count, unit }), if any.
 * @return {boolean} Whether the answer is kept.
 */
const isValidFeedbackReading = (m: FeedbackSessionMeasure | undefined, value: unknown, compound: unknown): boolean => {
  if (!m || typeof value !== "number" || !Number.isFinite(value)) return false;
  const kind = m.compoundKind === "duration" ? "duration" : m.compoundKind === "frequency" ? "frequency" : null;
  if (m.type === "compound" && kind) {
    if (value < 0 || value > 10 || !compound || typeof compound !== "object") return false;
    const { count, unit } = compound as { count?: unknown; unit?: unknown };
    // Own entries only (a unit from the request never reaches a built-in property)
    const limits = typeof unit === "string" ? new Map(Object.entries(COMPOUND_MAX_COUNT)).get(unit) : undefined;
    const maxCount = limits ? (kind === "duration" ? limits.duration : limits.frequency) : -1;
    return typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= maxCount;
  }
  if (compound !== undefined) return false;
  if (typeof m.min === "number" && value < m.min) return false;
  if (typeof m.max === "number" && value > m.max) return false;
  return true;
};

export const onFeedbackSessionComplete = onDocumentUpdated("feedback_sessions/{sessionId}", async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();

  if (!before || !after) return;

  // Only proceed if transition is exactly pending -> completed
  if (before.status === "pending" && after.status === "completed") {
    const patientId = after.patientId;
    const treatmentId = after.treatmentId;

    // The session's treatment must exist and belong to the session's patient (decided 18/12/2026).
    // This function writes with full rights, so without this check a session naming another
    // caretaker's treatment would change that treatment.
    const treatmentSnap = treatmentId ? await db.collection("treatments").doc(String(treatmentId)).get() : null;
    if (!patientId || !treatmentSnap?.exists || treatmentSnap.data()?.patientId !== patientId) {
      logger.error(`Feedback session ${event.params.sessionId}: treatment ${treatmentId} does not belong to patient ${patientId}; nothing written.`);
      return;
    }

    // 1. Create a measured_values document
    const timestamp = Date.now();
    const readingId = `${patientId}_${timestamp}`;

    const responses = after.responses || {};
    const sessionMeasures = after.measures || [];

    // Transform map to array of objects as expected by the frontend.
    // A response is a number (simple measure) or { value, compound } (compound measure: the
    // 0–10 score computed by the page plus the entered { count, unit }).
    // The page is public, so values not made by its own fields are dropped (and logged).
    // Each reading keeps its measure, so the check below needs no index lookup
    const readings = sessionMeasures.map((m: FeedbackSessionMeasure) => {
      const response = responses[m.id];
      if (response && typeof response === "object" && "value" in response) {
        const { value, compound } = response as { value: unknown; compound?: unknown };
        return { measure: m, reading: compound ? { measureId: m.id, value, compound } : { measureId: m.id, value } };
      }
      return {
        measure: m,
        reading: { measureId: m.id, value: response } as { measureId: string; value: unknown; compound?: unknown },
      };
    }).filter(({ measure, reading: r }: { measure: FeedbackSessionMeasure; reading: { measureId: string; value: unknown; compound?: unknown } }) => {
      if (r.value === undefined || r.value === "") return false;
      if (isValidFeedbackReading(measure, r.value, r.compound)) return true;
      logger.warn(`Feedback session ${event.params.sessionId}: dropped an invalid value for measure ${r.measureId}`);
      return false;
    }).map(({ reading }: { reading: { measureId: string; value: unknown; compound?: unknown } }) => reading);

    const usedMeasureIds = readings.map((r: { measureId: string }) => r.measureId);

    await db.collection("measured_values").doc(readingId).set({
      patientId: patientId,
      treatmentId: treatmentId,
      readings: readings,
      usedMeasureIds: usedMeasureIds, // Added
      note: after.feedbackText || "",
      createdTimestamp: admin.firestore.FieldValue.serverTimestamp(),
      updatedTimestamp: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 2. Update the treatment document with the new reference
    await db.collection("treatments").doc(treatmentId).update({
      patientFeedbackMeasureReadingId: readingId,
      patientFeedback: after.feedbackText || "",
      updatedTimestamp: admin.firestore.FieldValue.serverTimestamp(),
    });

    logger.info(`Processed completed feedback session: ${event.params.sessionId}`);
  }
});

/**
 * True when `url` is a Storage download link to a file under Patients/{patientId}/ in one of this
 * project's buckets: the app's bucket (SOURCE_MEDIA_BUCKET) or the project's default bucket, where
 * older files may be. In the emulator the Storage host is local.
 * @param {string} url The link sent by the app.
 * @param {string} patientId The patient the email is for.
 * @return {boolean} Whether the link may be emailed to that patient.
 */
function isPatientFileLink(url: string, patientId: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const emulator = process.env.FUNCTIONS_EMULATOR === "true";
  const hostOk = emulator ?
    ["127.0.0.1", "localhost"].includes(parsed.hostname) :
    parsed.protocol === "https:" && parsed.hostname === "firebasestorage.googleapis.com";
  if (!hostOk) return false;

  const projectId = process.env.GCLOUD_PROJECT || "";
  const buckets = [process.env.SOURCE_MEDIA_BUCKET, `${projectId}.firebasestorage.app`, `${projectId}.appspot.com`]
    .filter((b): b is string => !!b);
  // The path keeps the file name encoded: /v0/b/<bucket>/o/Patients%2F<patientId>%2F<file>
  const filePrefix = `/o/${encodeURIComponent(`Patients/${patientId}/`)}`;
  const inBucket = emulator ?
    // Local Storage emulator: its bucket name follows the local settings
    /^\/v0\/b\/[^/]+\//.test(parsed.pathname) && parsed.pathname.includes(filePrefix) :
    buckets.some((b) => parsed.pathname.startsWith(`/v0/b/${b}${filePrefix}`));
  return inBucket &&
    !decodeURIComponent(parsed.pathname).includes("..");
}

/**
 * 3. Callable: sendDocumentEmail
 * Sends a signed document to a patient via SendGrid.
 */
export const sendDocumentEmail = onCall({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }, async (request) => {
  // Role and User Terms acceptance check (spec §7: learners and users without valid acceptance are refused)
  await requireActive(request, PATIENT_ROLES, "sendDocumentEmail");
  // Check authentication
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "Only authenticated users can send documents."
    );
  }

  const { patientId, documentUrl, language } = request.data;

  if (!patientId || !documentUrl || !language) {
    throw new HttpsError(
      "invalid-argument",
      "Missing required parameters: patientId, documentUrl, or language."
    );
  }

  try {
    // 1. Fetch Patient Data
    const patientDoc = await db.collection("patients").doc(patientId).get();
    if (!patientDoc.exists) {
      throw new HttpsError("not-found", "Patient not found.");
    }
    const patientData = patientDoc.data() || {};

    // 2. Fetch Caretaker (Sender) Data
    const caretakerId = request.auth.uid;
    const caretakerDoc = await db.collection("users").doc(caretakerId).get();
    const caretakerData = caretakerDoc.data() || {};

    // 3. Authorization: only the patient's assigned caretaker may send documents.
    if (patientData.caretakerId !== caretakerId) {
      throw new HttpsError(
        "permission-denied",
        "Only the patient's assigned caretaker can send documents."
      );
    }

    // The link must be a file in this patient's folder in the app's own Storage bucket
    // (decided 18/12/2026): otherwise a caretaker account could send any link, e.g. a phishing
    // page, to its patients from the app's sender address.
    if (!isPatientFileLink(String(documentUrl), String(patientId))) {
      logger.warn(`sendDocumentEmail: refused a link outside patient ${patientId}'s files (user ${caretakerId})`);
      throw new HttpsError("invalid-argument", "The document link is not a file of this patient.");
    }

    const patientEmail = patientData.email;
    if (!patientEmail) {
      throw new HttpsError("failed-precondition", "Patient has no email address.");
    }

    const caretakerName = caretakerData.fullName || caretakerData.displayName || "Your Caretaker";

    // 4. Fetch Config
    const configDoc = await db.collection("cfg_app_config").doc("main").get();
    const configData = configDoc.data() || {};
    const notificationSettings = configData.notificationSettings || {};

    const secretsDoc = await db.collection("cfg_secrets").doc("main").get();
    const apiKey = (secretsDoc.data()?.emailApiKey || "").trim();
    const senderEmail = (notificationSettings.senderEmail || "").trim();

    // `language` comes from the caller's request, so it must be checked against
    // the admin-configured allowlist before it is ever used as a lookup key.
    const supportedLanguages: string[] = configData.languageSettings?.supportedLanguages || [];
    if (!supportedLanguages.includes(language)) {
      throw new HttpsError("invalid-argument", `Unsupported language: ${language}.`);
    }
    // eslint-disable-next-line -- language validated above against the admin-configured allowlist.
    const templateId = (notificationSettings.intakeDocumentsTemplateId?.[language] || "").trim();

    if (!apiKey || !templateId) {
      throw new HttpsError(
        "failed-precondition",
        "Email API Key or Template configuration missing."
      );
    }

    // 4. Send Email
    const resend = new Resend(apiKey);
    // Resend reports a refused send in the result, not by throwing
    const { error: sendError } = await resend.emails.send({
      to: patientEmail,
      from: senderEmail,
      template: {
        id: templateId,
        variables: {
          fullName: patientData.fullName || "Patient",
          caretakerName: caretakerName,
          documentUrl: documentUrl,
        },
      }
    });
    if (sendError) {
      logger.error(`Document email to patient ${patientId} (template ${templateId}) refused by Resend:`, sendError);
      throw new HttpsError("internal", "Failed to send email.");
    }

    logger.info(`Document email sent to patient ${patientId} by user ${caretakerId}`);
    return { success: true };
  } catch (error) {
    logger.error("Error sending document email:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to send email.");
  }
});

/**
 * 4. BigQuery Sync - Data Exclusion (PII Filter)
 * Target Region: europe-west1 (Belgium)
 * This function serves as a transform hook for the Firestore-to-BigQuery extension.
 */
export const filterPiiTransform = onRequest(async (req, res) => {
  const payload = req.body;

  if (!payload || !payload.data) {
    res.status(200).send({ data: [] });
    return;
  }

  // The extension sends data in an array called 'data'
  const transformedData = payload.data.map((record: { insertId: string; json: { data: Record<string, unknown> } }) => {
    // 1. Get the raw Firestore data from the record
    const docData = record.json.data;

    // 2. Define the PII fields to exclude
    const piiFields = [
      "identityNumber",
      "email",
      "mobile",
      "address",
      "fullName",
      "profession",
    ];

    // 3. Remove the sensitive fields
    piiFields.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(docData, field)) {
        // eslint-disable-next-line -- field is from the fixed piiFields list; hasOwnProperty guards the delete.
        delete docData[field];
      }
    });

    // 4. Return the record with the modified 'data' stringified
    return {
      insertId: record.insertId,
      json: {
        ...record.json,
        data: docData,
      },
    };
  });

  // Send the batch back to the extension
  res.status(200).send({ data: transformedData });
});

/**
 * 5. Data Analysis: Treatment Effectiveness
 * Securely queries the BigQuery view based on user role and drill-down level.
 */
export const getTreatmentEffectiveness = onCall({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }, async (request) => {
  // Role and User Terms acceptance check (spec §7: learners and users without valid acceptance are refused)
  await requireActive(request, PATIENT_ROLES, "getTreatmentEffectiveness");
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "User must be authenticated to run analytics."
    );
  }

  const {
    startDate,
    endDate,
    viewLevel,
    caretakerId,
    ageLow,
    ageHigh,
    problemNameEn,
    measureNameEn,
    gender,
    patientId,
    isRtl,
  } = request.data;

  if (!startDate || !endDate || !viewLevel) {
    throw new HttpsError(
      "invalid-argument",
      "Missing required parameters: startDate, endDate, viewLevel."
    );
  }

  // Determine user role and data access restriction
  const uid = request.auth.uid;
  const userDoc = await db.collection("users").doc(uid).get();
  const userData = userDoc.data();

  if (!userData) {
    throw new HttpsError("internal", "User data not found.");
  }

  const role = userData.role; // 'admin', 'superadmin', 'caretaker', etc.
  const isAdmin = role === "admin" || role === "superadmin";

  let actualCaretakerId = null;
  if (!isAdmin) {
    // Caretakers can only query their own data
    actualCaretakerId = uid;
  } else if (caretakerId) {
    // Admin is drilling down into a specific caretaker
    actualCaretakerId = caretakerId;
  }

  const bq = new BigQuery();
  let query = "";
  const queryParams: Record<string, unknown> = {
    startDate: startDate,
    endDate: endDate,
  };

  if (actualCaretakerId) queryParams.caretakerId = actualCaretakerId;
  if (ageLow !== undefined) queryParams.ageLow = ageLow;
  if (ageHigh !== undefined) queryParams.ageHigh = ageHigh;
  if (problemNameEn) queryParams.problemNameEn = problemNameEn;
  if (measureNameEn) queryParams.measureNameEn = measureNameEn;
  if (gender) queryParams.gender = gender;
  if (patientId) queryParams.patientId = patientId;

  // Build Filter Clauses
  const filters = [];
  filters.push("treatment_date >= @startDate AND treatment_date < TIMESTAMP_ADD(CAST(@endDate AS TIMESTAMP), INTERVAL 1 DAY)");

  if (actualCaretakerId) {
    filters.push("(caretaker_id = @caretakerId OR @caretakerId IS NULL)");
  }
  if (ageLow !== undefined && ageHigh !== undefined) {
    filters.push("patient_age BETWEEN @ageLow AND @ageHigh");
  } else if (ageLow !== undefined) {
    filters.push("patient_age >= @ageLow");
  } else if (ageHigh !== undefined) {
    filters.push("patient_age <= @ageHigh");
  }

  if (problemNameEn) filters.push("problem_name_en = @problemNameEn");
  if (measureNameEn) filters.push("measure_name_en = @measureNameEn");
  if (gender) filters.push("patient_gender = @gender");
  if (patientId) filters.push("patient_id = @patientId");

  const whereClause = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

  // Column names based on language/direction
  const pName = isRtl ? "problem_name_he" : "problem_name_en";
  const mName = isRtl ? "measure_name_he" : "measure_name_en";

  switch (viewLevel) {
    case "high-level":
      query = `
      SELECT
        problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        AVG(effectiveness_value) AS avg_effectiveness 
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      GROUP BY 1, 2, 3, 4
      ORDER BY ${pName} ASC, ${mName} ASC
    `;
      break;

    case "caretaker":
      if (!isAdmin) {
        throw new HttpsError("permission-denied", "Only admins can group by caretaker.");
      }
      query = `
      SELECT
        caretaker_id, problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        AVG(effectiveness_value) AS avg_effectiveness
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY caretaker_id ASC, ${pName} ASC, ${mName} ASC
    `;
      break;

    case "patient":
      query = `
      SELECT
        patient_id, problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        pre_value AS initial_reading, post_value AS final_reading, effectiveness_value AS effectiveness,
        pre_recorded_at AS initial_session_start, post_recorded_at AS final_session_start
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      ORDER BY ${pName} ASC, ${mName} ASC, patient_id ASC
    `;
      break;

    case "gender":
      query = `
      SELECT
        patient_gender, problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        AVG(effectiveness_value) AS avg_effectiveness
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY ${pName} ASC, ${mName} ASC, patient_gender ASC
    `;
      break;

    case "age_group":
      query = `
      SELECT
        CAST(FLOOR(patient_age / 10) * 10 AS STRING) || '-' || CAST(FLOOR(patient_age / 10) * 10 + 9 AS STRING) AS age_group,
        problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        AVG(effectiveness_value) AS avg_effectiveness
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY ${pName} ASC, ${mName} ASC, age_group ASC
    `;
      break;

    case "age_group_drilldown":
      query = `
      SELECT
        patient_age, problem_name_en, problem_name_he, measure_name_en, measure_name_he,
        AVG(effectiveness_value) AS avg_effectiveness
      FROM \`${BQ_DATASET}.view_treatment_effectiveness\`
      ${whereClause}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY ${pName} ASC, ${mName} ASC, patient_age ASC
    `;
      break;

    default:
      throw new HttpsError("invalid-argument", "Invalid viewLevel specified.");
  }

  try {
    const options = {
      query: query,
      params: queryParams,
    };
    logger.info("Executing BigQuery query", { query, params: queryParams });
    const [rows] = await bq.query(options);
    return { data: rows };
  } catch (err) {
    logger.error("Error executing BigQuery query:", err);
    throw new HttpsError("internal", "Error fetching analysis data.");
  }
});

/**
 * 6. Callable: sendMissingProblemEmail
 * Notifies admin when a caretaker cannot find a specific problem in the system.
 */
export const sendMissingProblemEmail = onCall({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }, async (request) => {
  // Role and User Terms acceptance check (spec §7: learners and users without valid acceptance are refused)
  await requireActive(request, PATIENT_ROLES, "sendMissingProblemEmail");
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "User must be authenticated.");
  }

  const { problemName, patientId } = request.data;
  if (!problemName || !patientId || typeof problemName !== "string" || typeof patientId !== "string" || problemName.length > 500) {
    throw new HttpsError("invalid-argument", "Missing problemName or patientId.");
  }

  try {
    // 1. Fetch Patient Data
    const patientDoc = await db.collection("patients").doc(patientId).get();
    if (!patientDoc.exists) {
      throw new HttpsError("not-found", "Patient not found.");
    }
    const patientData = patientDoc.data() || {};

    // 2. Fetch Caretaker (Sender) Data
    const caretakerId = request.auth.uid;
    const caretakerDoc = await db.collection("users").doc(caretakerId).get();
    const caretakerData = caretakerDoc.data() || {};

    // 3. Verify Caretaker Ownership or Admin Access
    const isOwner = patientData.caretakerId === caretakerId;
    const role = caretakerData.role;
    const canImpersonate = caretakerData.canImpersonate === true || role === "superadmin" || role === "admin";

    if (!isOwner && !canImpersonate) {
      throw new HttpsError(
        "permission-denied",
        "Caretaker does not own this patient."
      );
    }

    // 4. Fetch Config & Secrets
    const configDoc = await db.collection("cfg_app_config").doc("main").get();
    const configData = configDoc.data() || {};
    const notificationSettings = configData.notificationSettings || {};
    const secretsDoc = await db.collection("cfg_secrets").doc("main").get();
    const apiKey = (secretsDoc.data()?.emailApiKey || "").trim();
    const senderEmail = (notificationSettings.senderEmail || configData.senderEmail || "noreply@beelive.biz").trim();
    const adminEmail = senderEmail;

    if (!apiKey) {
      throw new HttpsError("failed-precondition", "Email API Key missing.");
    }

    const caretakerName = caretakerData.fullName || caretakerData.displayName || caretakerId;
    const preferredLang = caretakerData.preferredLanguage || configData.languageSettings?.defaultLanguage || "he";

    const addProblemTemplates = notificationSettings.addProblemTemplateId || {};
    const templateId = (getByLanguage<string>(addProblemTemplates, preferredLang, "en") || "").trim();

    const patientName = patientData.fullName || patientId;

    const resend = new Resend(apiKey);
    // Resend reports a refused send in the result, not by throwing
    let sendError: unknown = null;

    if (templateId) {
      ({ error: sendError } = await resend.emails.send({
        to: adminEmail,
        from: senderEmail,
        template: {
          id: templateId,
          variables: {
            problemName: problemName,
            problemDescription: problemName,
            caretakerName: caretakerName,
            caretakerEmail: caretakerData.email || "N/A",
            caretakerMobile: caretakerData.mobile || "N/A",
            patientName: patientName,
            caretakerId: caretakerId,
            patientId: patientId,
          },
        }
      } as any));
    } else {
      // Fallback to raw HTML if no template is configured
      ({ error: sendError } = await resend.emails.send({
        to: adminEmail,
        from: senderEmail,
        subject: `[ACTION REQUIRED] New Problem Report: ${String(problemName).replace(/[\r\n]+/g, " ")}`,
        html: `
          <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px; margin: auto; border: 1px solid #eee; border-radius: 10px;">
            <h2 style="color: #2c3e50; border-bottom: 2px solid #3498db; padding-bottom: 10px;">Missing Problem Reported</h2>
            <p>A caretaker has reported that a required problem or protocol is missing from the system.</p>
            
            <table style="width: 100%; margin: 20px 0; border-collapse: collapse;">
              <tr>
                <td style="padding: 10px; background: #f9f9f9; font-weight: bold; width: 30%;">Missing Problem:</td>
                <td style="padding: 10px; background: #f9f9f9;">${escapeHtml(String(problemName))}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border-bottom: 1px solid #eee; font-weight: bold;">Caretaker:</td>
                <td style="padding: 10px; border-bottom: 1px solid #eee;">${escapeHtml(String(caretakerName))}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border-bottom: 1px solid #eee; font-weight: bold;">Contact Email:</td>
                <td style="padding: 10px; border-bottom: 1px solid #eee;">${escapeHtml(String(caretakerData.email || "N/A"))}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border-bottom: 1px solid #eee; font-weight: bold;">Contact Mobile:</td>
                <td style="padding: 10px; border-bottom: 1px solid #eee;">${escapeHtml(String(caretakerData.mobile || "N/A"))}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border-bottom: 1px solid #eee; font-weight: bold;">Patient:</td>
                <td style="padding: 10px; border-bottom: 1px solid #eee;">${escapeHtml(String(patientName))} (ID: ${escapeHtml(String(patientId))})</td>
              </tr>
            </table>
            
            <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #eee; font-size: 12px; color: #777;">
              <p>This is an automated notification from your Apitherapy Management System.</p>
              <p>Admin Email: ${escapeHtml(adminEmail)}</p>
            </div>
          </div>
        `,
      }));
    }
    if (sendError) {
      logger.error(`Missing problem email${templateId ? ` (template ${templateId})` : ""} refused by Resend:`, sendError);
      throw new HttpsError("internal", "Failed to send email.");
    }

    logger.info(`Missing problem email sent for "${problemName}" by user ${caretakerId}`);
    return { success: true };
  } catch (error) {
    logger.error("Error sending missing problem email:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "Failed to send email.");
  }
});

/** translateText limits (decided 18/12/2026): strings per call, and the lowest per-string limit. */
const TRANSLATE_MAX_STRINGS = 300;
const TRANSLATE_MIN_MAX_LENGTH = 500;

/**
 * 7. Callable: translateText
 * Proxy for Google Translate API to avoid exposing the Translate API Key on the frontend.
 * Caretakers, admins and superadmins only; limited number and length of strings per call.
 */
export const translateText = onCall({ enforceAppCheck: process.env.FUNCTIONS_EMULATOR !== "true" }, async (request) => {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "Only authenticated users can call the translation service."
    );
  }

  const { q, target, source } = request.data;
  if (!q || !target) {
    throw new HttpsError(
      "invalid-argument",
      "Missing query (q) or target language (target)."
    );
  }

  if (!Array.isArray(q) || !q.every((s) => typeof s === "string")) {
    throw new HttpsError(
      "invalid-argument",
      "Query (q) must be an array of strings."
    );
  }
  if (q.length > TRANSLATE_MAX_STRINGS) {
    throw new HttpsError("invalid-argument", `At most ${TRANSLATE_MAX_STRINGS} strings per call.`);
  }

  // Learners may not use the translation service (decided 18/12/2026): the service is billed
  // per character, and any Google account can register as a learner. Learners still see every
  // translation already stored in cfg_translations. No User Terms check: the terms screen
  // itself is translated.
  const callerSnap = await db.collection("users").doc(request.auth.uid).get();
  if (!PATIENT_ROLES.includes(callerSnap.data()?.role)) {
    throw new HttpsError("permission-denied", "Your role does not allow the translation service.");
  }

  const effectiveSource = source || "en";

  try {
    const configDoc = await db.collection("cfg_app_config").doc("main").get();
    const configData = configDoc.data() || {};

    // `target`/`source` come from the caller's request, so they must be checked
    // against the admin-configured allowlist before being sent to Google Translate.
    const supportedLanguages: string[] = configData.languageSettings?.supportedLanguages || [];
    if (!supportedLanguages.includes(target)) {
      throw new HttpsError("invalid-argument", `Unsupported target language: ${target}.`);
    }
    if (!supportedLanguages.includes(effectiveSource)) {
      throw new HttpsError("invalid-argument", `Unsupported source language: ${effectiveSource}.`);
    }

    // Longest allowed string: the longest English string already stored for this language
    // (cfg_translations/ui_<target>, keys are the English strings), and at least
    // TRANSLATE_MIN_MAX_LENGTH so that a new, somewhat longer string still translates.
    const storedSnap = await db.collection("cfg_translations").doc(`ui_${target}`).get();
    const longestStored = Object.keys(storedSnap.data() || {}).reduce((max, k) => Math.max(max, k.length), 0);
    const maxLength = Math.max(TRANSLATE_MIN_MAX_LENGTH, longestStored);
    const tooLong = (q as string[]).find((s) => s.length > maxLength);
    if (tooLong !== undefined) {
      logger.warn(`translateText: refused a string of ${tooLong.length} characters (limit ${maxLength}, user ${request.auth.uid})`);
      throw new HttpsError("invalid-argument", `Each string may have at most ${maxLength} characters.`);
    }

    const secretsDoc = await db.collection("cfg_secrets").doc("main").get();
    const apiKey = (secretsDoc.data()?.googleTranslateApiKey || "").trim();

    if (!apiKey) {
      logger.error("Google Translate API Key missing in cfg_secrets/main");
      throw new HttpsError(
        "failed-precondition",
        "Translation API configuration is missing on the server."
      );
    }

    const response = await fetch(
      `https://translation.googleapis.com/language/translate/v2?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          q: q,
          target: target,
          source: effectiveSource,
          format: "text",
        }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      logger.error("Translation API responded with error:", errorText);
      throw new Error(`Translation API error: ${response.status} - ${errorText}`);
    }

    const data = await response.json();
    return { data };
  } catch (error: any) {
    logger.error("Error in translateText proxy:", error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError(
      "internal",
      error.message || "Failed to execute translation proxy."
    );
  }
});

/**
 * Universal Unified Backup Engine
 * Triggered automatically via Cloud Scheduler or manually forced.
 * Adapts dynamically to Staging and Production via environment variables.
 */
export const runDailyUnifiedBackup = onSchedule(
  {
    schedule: "0 3 * * *",
    timeZone: "Asia/Jerusalem",
    // region is automatically set to me-west1 by your setGlobalOptions
    timeoutSeconds: 1800, // 30 minutes window for heavy asset transfers
    memory: "512MiB",     // Breathing room to process large file arrays safely
  },
  async () => {
    // 1. Dynamic extraction of Project and Bucket coordinates from Environment variables
    const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
    const sourceMediaBucket = process.env.SOURCE_MEDIA_BUCKET;
    const targetBackupBucket = process.env.TARGET_BACKUP_BUCKET;

    // Safety fallback guards
    if (!projectId) {
      logger.error("[Backup System] Failed to resolve Google Cloud Project ID.");
      return;
    }
    if (!targetBackupBucket) {
      logger.error("[Backup System] Missing TARGET_BACKUP_BUCKET configuration.");
      return;
    }

    // 2. Exact Israel Local Time structure calculation (Matches your old Cloud Shell script)
    const options: Intl.DateTimeFormatOptions = {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    };

    const formatter = new Intl.DateTimeFormat("en-US", options);
    const parts = formatter.formatToParts(new Date());

    const partMap = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const timestampFolder = `${partMap.day}-${partMap.month}-${partMap.year}-${partMap.hour}-${partMap.minute}-${partMap.second}`;

    const baseDirectory = `ScheduledBackup/${timestampFolder}`;

    logger.info(`[Backup System] Starting operation for Project: ${projectId}`);
    logger.info(`[Backup System] Destination Root: gs://${targetBackupBucket}/${baseDirectory}`);

    try {
      // --- PART A: FIRESTORE DATABASE BACKUP ---
      const databaseName = firestoreClient.databasePath(projectId, "(default)");
      const firestoreOutputUri = `gs://${targetBackupBucket}/${baseDirectory}/Firestore`;

      logger.info(`[Backup System] Dispatching Firestore export to: ${firestoreOutputUri}`);

      await firestoreClient.exportDocuments({
        name: databaseName,
        outputUriPrefix: firestoreOutputUri,
        collectionIds: [] // Blank array instructs Firestore to dump all collections
      });

      logger.info("[Backup System] Firestore database export safely dispatched to background manager.");

      // --- PART B: APP STORAGE FILES BACKUP ---
      if (!sourceMediaBucket) {
        logger.warn("[Backup System] SOURCE_MEDIA_BUCKET variable omitted. Skipping Storage file backup step.");
      } else {
        logger.info(`[Backup System] Connecting to source media storage: gs://${sourceMediaBucket}`);
        const [files] = await storage.bucket(sourceMediaBucket).getFiles();

        if (files.length === 0) {
          logger.info("[Backup System] Source bucket is clean. No application media assets to replicate.");
        } else {
          logger.info(`[Backup System] Processing synchronization for ${files.length} binary assets...`);

          const copyPromises = files.map(file => {
            const destFile = storage.bucket(targetBackupBucket).file(`${baseDirectory}/Storage/${file.name}`);
            return file.copy(destFile);
          });

          // Await completion of all multi-threaded object file duplications
          await Promise.all(copyPromises);
          logger.info(`[Backup System] Storage payload synchronization complete. Moved ${files.length} files.`);
        }
      }

      logger.info(`[Backup System] Success: Unified backup workflow complete for ${timestampFolder}`);
    } catch (error) {
      logger.error("[Backup System] Critical environment backup layout execution error:", error);
      throw error;
    }
  }
);

/**
 * cleanupAuditLog
 * Runs nightly at 3:30 AM Israel time.
 * Deletes audit log entries older than the configured retention period.
 * Retention is read from cfg_app_config/main → auditLogSettings.retentionDays (default: 90 days).
 */
export const cleanupAuditLog = onSchedule(
  {
    schedule: "30 3 * * *",
    timeZone: "Asia/Jerusalem",
    timeoutSeconds: 300,
  },
  async () => {
    // 1. Read retention config
    const configSnap = await db.doc("cfg_app_config/main").get();
    const configData = configSnap.data();
    const retentionDays: number =
      configData?.auditLogSettings?.retentionDays ?? 90;

    // 2. Compute cutoff timestamp
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);
    logger.info(
      `[Audit Cleanup] Retention: ${retentionDays} days. Deleting entries before ${cutoff.toISOString()}`
    );

    // 3. Batch-delete in loops of 500
    let totalDeleted = 0;
    let hasMore = true;

    while (hasMore) {
      const snapshot = await db
        .collection("app_audit_log")
        .where("timestamp", "<", cutoff)
        .limit(500)
        .get();

      if (snapshot.empty) {
        hasMore = false;
        break;
      }

      const batch = db.batch();
      snapshot.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
      totalDeleted += snapshot.size;

      // If fewer than 500 returned, we're done
      if (snapshot.size < 500) {
        hasMore = false;
      }
    }

    logger.info(`[Audit Cleanup] Done. Deleted ${totalDeleted} entries.`);
  }
);
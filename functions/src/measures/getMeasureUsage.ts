/**
 * getMeasureUsage — where a measure is in use, for the measure admin screen (added 14/12/2026).
 *
 * Used to block deleting a measure that protocols list or that has recorded readings, and to lock a
 * measure's type once it has readings. Runs here because readings (measured_values) span all patients,
 * which an admin cannot query under the Firestore rules; only the protocol names and a yes/no for
 * readings are returned, never patient data.
 *
 * The caller is an admin or superadmin with valid User Terms acceptance.
 * Input: { measureId }. Output: { protocols: [{ id, name }], hasReadings }.
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { CALLABLE_OPTIONS, requireActive } from "../users/access.js";

export const getMeasureUsage = onCall(CALLABLE_OPTIONS, async (request) => {
  await requireActive(request, ["admin", "superadmin"], "getMeasureUsage");

  const measureId = String(request.data?.measureId || "");
  if (!measureId) {
    throw new HttpsError("invalid-argument", "Missing measureId.");
  }

  const db = getFirestore();
  const [protocolsSnap, readingsSnap] = await Promise.all([
    db.collection("cfg_protocols").where("measureIds", "array-contains", measureId).get(),
    db.collection("measured_values").where("usedMeasureIds", "array-contains", measureId).limit(1).get(),
  ]);

  return {
    protocols: protocolsSnap.docs.map((d) => ({ id: d.id, name: d.data().name ?? null })),
    hasReadings: !readingsSnap.empty,
  };
});

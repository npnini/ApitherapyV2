# Compound measures: event frequency and event duration

Branch: `compound-measures` (created 14/12/2026). Status tracker in §7.

## 1. Context

Until now every measure is a single number on a min–max scale (`src/types/measure.ts`: `min`, `max`, `improvementDirection`), stored as `{ measureId, value }` in `measured_values.readings`. The patient graph plots it as is (`ScaleMeasuresGraph.tsx`). The effectiveness analysis compares the first and last value per patient (BigQuery `view_treatment_effectiveness`, read by `getTreatmentEffectiveness` in `functions/src/index.ts`; negative = improvement).

The Targeted Pain Protocol needs two measures a single number can't express. Both are a **count plus a time unit**:

- **Event frequency:** how often it happens (3 times a day → 2 times a week → 1 time a month).
- **Event duration:** how long it lasts (2 hours → 20 minutes → 30 seconds).

Prod already has workarounds, which the system can't compare or chart properly:
- "תדירות", where the unit is encoded as a number (1 = hour … 5 = year)
- fixed-unit measures, such as "משך זמן של התקף בדקות" (attack duration in minutes) and "משך הזמן של תופעה בימים" (duration in days)

Every measure gets a `type` attribute:
- **simple:** the existing kind of measure.
- **compound:** new. A compound measure also has `compoundKind`, either **frequency** or **duration**.

## 2. Defining a measure (admin, measure editing page)

- **Measure type:** Simple (default) or Compound.
- **Simple:** min, max and improvement direction, as before.
- **Compound:** a required choice between **Frequency (how many times per time unit)** and **Duration (how long it lasts)**.
  - The admin enters nothing else besides name, description and document.
  - Instead of min, max and direction, the page shows a fixed explanation:
    - Frequency: "Recorded as how many times it happens per second, minute, hour, day, week, month or year. Range: from 1 time a year up to 59 times a second. Fewer times means improvement."
    - Duration: "Recorded as how long it lasts, in seconds, minutes, hours, days, weeks, months or years. Range: from 1 second up to 1 year. Shorter means improvement."
  - It is stored as `min 0`, `max 10`, `improvementDirection 'DOWN'`.
- **Locking:** once the measure has readings (`isMeasureUsed`), type and kind are read-only, with the note "Cannot be changed: this measure already has recorded values."
- **Measures list:** the Range column shows "Frequency (times per time unit)" or "Duration (time unit)" for compound measures.

## 3. Entering a value (treatment start, session opening, caretaker feedback, patient feedback page)

- **Simple measure:** one number, as before.
- **Compound measure:** a whole-number count (0 or more) and a unit (second … year), on one line.
- **Maximum count per unit:** one less than the number of the next smaller unit that fits in it. Above that, a larger or smaller unit must be chosen, and a specific message says which.

| Unit | Frequency: max times per unit | Duration: max count |
|---|---|---|
| Second | 59 (top of scale) | 59 |
| Minute | 59 | 59 |
| Hour | 59 | 23 |
| Day | 23 | 6 |
| Week | 6 | 4 |
| Month | 4 | 11 |
| Year | 11 | 1 (top of scale) |

- **Count 0** is allowed with any unit ("no longer happens" / "no longer lasts") and scores 0.
- **Known limitation:** frequency 5–8 times a month must be entered as 1–2 times a week, and duration 5–8 weeks as 1–2 months. The score error is at most about 0.2.

## 4. Stored reading

`value` stays a number, the 0–10 score. The graph, `usedMeasureIds`, BigQuery and the effectiveness view keep working. The raw answer is stored next to it, for display:

```
{ measureId, value: 3.0, compound: { count: 2, unit: 'week' } }
```

On the patient feedback page, `responses[measureId]` is either a number (simple) or `{ value, compound }`. The `onFeedbackSessionComplete` function writes the matching reading.

## 5. Method: log-scaled score 0–10

1. **Convert to seconds.** second 1, minute 60, hour 3,600, day 86,400, week 7 days, month 30 days, year 365 days.
   - Frequency: rate = count ÷ unit length.
   - Duration: length = count × unit length.
2. **Score.**
   - Count 0 → 0.
   - Otherwise: `score = 1 + 9 × (log10(x) − log10(low)) / (log10(high) − log10(low))`, clamped to 1–10 and rounded to one decimal.
   - Anchors:
     - Frequency: 1 time a year = 1, 59 times a second = 10.
     - Duration: 1 second = 1, 1 year = 10.

A logarithm makes the same ratio give the same step anywhere on the scale. Halving 2 h → 1 h moves the score as much as halving 2 min → 1 min.

| Frequency | Score | | Duration | Score |
|---|---|---|---|---|
| 59 times a second | 10.0 | | 1 year | 10.0 |
| 1 time a second | 8.3 | | 1 month | 8.7 |
| 1 time a minute | 6.6 | | 1 week | 7.9 |
| 1 time an hour | 4.8 | | 1 day | 6.9 |
| 3 times a day | 4.0 | | 1 hour | 5.3 |
| 1 time a day | 3.5 | | 5 minutes | 4.0 |
| 2 times a week | 3.0 | | 30 seconds | 2.8 |
| 1 time a week | 2.7 | | 1 second | 1.0 |
| 1 time a month | 2.1 | | 0 | 0 |
| 1 time a year | 1.0 | | | |

Because the frequency range is wide, the common patient range (monthly to several times a day) uses only about 2–4 of the scale. Comparisons between frequency measures stay consistent.

## 6. Code map

| Area | File |
|---|---|
| Score, limits, messages, labels, Hebrew for the patient page | `src/utils/measures/compound.ts` |
| Input value ↔ reading (simple / compound) | `src/utils/measures/measureInput.ts` |
| Count + unit input | `src/components/shared/CompoundInput.tsx` (+ `.module.css`) |
| Types | `src/types/measure.ts` (`type`, `compoundKind`), `src/types/patient.ts` (reading `compound`) |
| Entry points | `ProtocolSelection.tsx`, `PatientIntake/PatientIntake.tsx`, `PatientIntake/SessionOpening.tsx`, `PatientIntake/TreatmentFeedback.tsx`, `PatientIntake/FeedbackStandaloneView.tsx` |
| Cloud Functions | `functions/src/index.ts`: the feedback sweep embeds `compoundKind`; `onFeedbackSessionComplete` stores `{value, compound}` |
| Admin | `MeasureAdmin/MeasureAdmin.tsx`, `MeasureAdmin/MeasureForm.module.css` |
| Display | `PatientIntake/ScaleMeasuresGraph.tsx` (tooltip), `services/measureService.ts` (`compoundDataKey`), `TreatmentHistory.tsx`, `TreatmentExport/TreatmentExportReport.tsx` |
| Migration | `scripts/migrations/set-measure-type.js` |

## 7. Status

| Step | Status |
|---|---|
| Score logic, checked against the tables above (anchors, 0, per-unit max and max+1, monotonic) | Done 14/12/2026 |
| Entry points, Cloud Function, admin, display | Done 14/12/2026, uncommitted on `compound-measures` |
| Type check: no new errors in the frontend (`tsc --noEmit`); functions compile; no new lint errors | Done 14/12/2026 |
| Migration `set-measure-type.js`: dev → staging → prod, before deploying the code | Done 14/12/2026 on dev (39), staging (39) and prod (44); re-check 0 to change on each |
| Manual test on dev emulators (§8) | Not done |
| BigQuery: read the `view_treatment_effectiveness` definition (read-only) and confirm the export accepts `compound`, `type` and `compoundKind` | Not done |
| Data, after deploy: create "Event frequency" and "Event duration" for the Targeted Pain Protocol; review the workaround measures (keep or set inactive if they have readings; switch to Compound if not) | Not done |

## 8. Verification (dev emulators, then staging)

1. Run the migration review and apply on dev. Re-running the review lists 0 measures without `type`.
2. In admin, create a Frequency measure and a Duration measure.
   - Min, max and direction are hidden.
   - The saved values are 0, 10 and DOWN, and the kind is saved.
   - Link both to the Targeted Pain protocol.
3. Run three treatments for one test patient:
   - Frequency: 3/day → 2/week → 1/month.
   - Duration: 2 h → 20 min → 30 s.
   - The readings have falling `value` and a `compound` field.
   - Afterwards, type and kind are locked in admin.
4. Submit a patient feedback page with both compound answers. The function stores both fields.
5. The patient graph shows both lines going down, and the tooltips show the entered answers. Treatment history and its export show the answers.
6. On staging, the effectiveness analysis shows improvement (negative) for both measures.

## 9. Notes

- The feedback sweep used to copy the legacy `scale` and `categories` into `feedback_sessions`, not `min`/`max`, so the patient page always showed "0 – 10" with no limits. Fixed 14/12/2026: the sweep now copies `min`, `max` and `improvementDirection`.
- **Measure delete and type lock fixed (14/12/2026).**
  - **Before:** delete was blocked only when `reference_count > 0`. Nothing kept that counter up to date for measures: protocols link measures through `cfg_protocols.measureIds`, and the old count came from `cfg_problems`. So it was 0 everywhere (prod) and any measure could be deleted.
  - **Also before:** `isMeasureUsed` queried `measured_values` across all patients. The Firestore rules deny that query for a regular admin, and the error was swallowed as "not used".
  - **Now:** both checks go through the admin-only callable `getMeasureUsage` (`functions/src/measures/getMeasureUsage.ts`, Admin SDK). It returns the protocols that list the measure and a yes/no for readings, never patient data.
  - **Delete:** the dialog checks first and refuses, naming the protocols, or "has recorded values, set it to Inactive". It checks again right before deleting. A failed check refuses.
  - **Type lock:** a failed check keeps type and kind locked.
  - **Deployment:** the functions must be deployed with the app.
- The legacy `scale` map ({min, max}) is deleted by the migration. On dev, 4 of the 8 `scale` maps differed from the top-level min/max; the top-level values are the ones in use and are kept.
- A measure without `type` is read as simple (a safety net). The admin form always saves `type`.
- Some measures carry a legacy `type: 'Scale'` from the old Category/Scale measure feature (`docs/archive/PROBLEM_MEASURE_FEATURE.md`); on dev, 8 of 39 (14/12/2026). The code treats any type other than `compound` as simple, and the migration rewrites `Scale` to `simple`.

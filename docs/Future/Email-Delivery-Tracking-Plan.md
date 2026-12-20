# Email Delivery Tracking (future)

Status: **not started**. Decided on 20/12/2026 to leave this for later. This file records the decisions and facts gathered so far.

## Problem

The app sends four kinds of email through Resend:

| Email | Function (functions/src) |
|---|---|
| Consent / intake documents | `sendDocumentEmail` in index.ts |
| Instructions | (to be checked when planning: probably also `sendDocumentEmail`, with another template) |
| Missing problem report (to the admin) | the missing-problem function in index.ts |
| Patient feedback link | `dailyFeedbackSweeper` in index.ts |

Since branch `feedback-email-fixes` (19/12/2026), a send that **Resend refuses** (wrong template, unverified sender) is logged, and the caretaker sees an error. However, an email that Resend **accepts but cannot deliver** (a bounce, or an address on Resend's suppression list) still shows as success. Resend decides that after the send, so the function never hears about it. Tested on staging: a dummy patient address showed "success" in the app and "suppressed" in the Resend log.

## Decisions

1. **Webhook from Resend.** Resend calls an HTTPS function in our project for each email event.
2. **A separate Resend account for staging**, so staging and production each have their own webhook endpoint (see the plan limits below).
3. **The caretaker sees delivery problems as a log.** Each undelivered email is an entry the caretaker can mark as handled. The log shows what is open and what is handled.
4. **The log is linked to the patient sidebar item.** Exact placement to be designed (for example a count of open problems on the Patients item, and a log page or tab reached from there).

## Facts gathered (Resend, 19-20/12/2026)

- Every Resend plan includes webhooks, with no separate license. Endpoints per account: Free 1, Pro 5, Scale 10, Enterprise flexible. ([pricing](https://resend.com/pricing))
- One endpoint receives events for all emails of the account. The emails are told apart by:
  - `data.tags`: key-value labels attached at send time, e.g. `type: consent | instructions | missing-problem | feedback`, plus a patient or treatment id. This is the main mechanism.
  - `data.email_id`: Resend's id of the email. Save it at send time so an event can be matched to the exact record.
  - `template_id`, `subject`, `to`: also present.
- "Suppressed" arrives as an `email.bounced` event, with `data.bounce.subType: "Suppressed"` (other subtypes, e.g. MessageRejected; `type` Permanent / Temporary). ([email.bounced](https://resend.com/docs/webhooks/emails/bounced))
- The order of events is not guaranteed: sort by the top-level `created_at`.
- Webhook requests are signed and must be verified. ([verify](https://resend.com/docs/dashboard/webhooks/verify-webhooks-requests))

## Work outline (to be detailed when the plan is written)

1. A second Resend account for staging: domain or sender, API key in staging `cfg_secrets`, templates.
2. At every send: add `tags` and save the email record (Resend `email_id`, type, patient, caretaker, time).
3. A new HTTPS function that receives the webhook: verify the signature, then record bounces and failures on the email record.
4. Firestore rules for the new collection: a caretaker reads and marks only their own patients' entries.
5. The caretaker's log UI, linked to the patient sidebar item. New UI strings in every language. The open/handled state is set by the caretaker.
6. Configure the webhook in both Resend accounts. Test on staging with a suppressed address.

Open questions: which events count as a problem (bounced, failed, complained, delivery_delayed?); whether the missing-problem email (to the admin) belongs in the caretaker's log at all; and whether the admin also needs a view across all caretakers.

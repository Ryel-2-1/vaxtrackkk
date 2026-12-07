# Account safeguards, archiving and audit logs

Backend pass of 2026-12-06/07. Built and tested on emulators only; nothing deployed.

## 1. One "last Admin" rule

`functions/src/staffAccounts.js` → `assertAnotherAdminRemains(tx, db, targetUid, target)`.

| Path | Callable | Uses the rule | Self-change refused |
|---|---|---|---|
| Deactivate | `setStaffStatus` (to `disabled`, `rejected`) | yes | yes (`self-change`) |
| Demote | `setStaffRole` | yes | yes |
| Archive | `archiveStaffAccount` (new) | yes | yes |

The rule is read **inside the transaction** (a query on `users where role == admin`), so two Admins removing each other at the same moment cannot both succeed: Firestore retries the loser, which then sees one approved Admin left and is refused (`last-admin`), or finds it is no longer an approved Admin (`not-approved`). Sequentially the rule cannot fire (the acting Admin is itself a second approved Admin); what stops the last Admin removing themselves is the self-change refusal on all three paths.

Tested (`functions/test/integration/staffArchive.test.js`, `staffAccounts.test.js`): self-deactivate / self-demote / self-archive; four concurrent pairs (archive vs archive, archive vs deactivate, demote vs archive, demote vs deactivate) — exactly one wins and one approved Admin remains every time.

## 2. Archive (soft delete)

`archiveStaffAccount({ targetUid, reason })`, Admin only.

Stored on `users/{uid}`:

| Field | Meaning |
|---|---|
| `status` | set to `disabled` — every route guard and every Firestore rule already treats this as no access |
| `statusBeforeArchive` | the status it had |
| `archivedAt` / `archivedAtMs` | server time / the callable's clock |
| `archivedByUid` | the Admin |
| `archiveReason` | required; the shared "meaningful reason" rule (`policy.validateReason`) |

Also: Firebase Auth sign-in is disabled and refresh tokens revoked **after** the commit (best effort; the result says `signInDisabled`). Calling archive again on an archived account replays as `alreadyArchived: true` and only retries the Auth step.

Refused: own account (`self-change`), last approved Admin (`last-admin`), a Rider with an order `assigned` / `loading` / `in_transit` / `delayed` (`archive-blocked-open-deliveries`), missing account, non-Admin caller. Allowed for pending and rejected applicants (directory clean-up).

After archiving, `setStaffStatus` and `setStaffRole` refuse the account (`account-archived`). `firestore.rules`: the archive fields can never be written from a browser (`archiveUserFields()`), a self-application cannot carry them, and an archived **rider's** status can no longer be changed on the Riders page.

**History still resolves.** The `users/{uid}` document is kept, so every order (`createdByUid`, `assignedRiderId`), invoice, `staffAccountEvents`, `inventoryAuditEvents` and `auditLog` entry that names the account still finds it. Nothing is deleted.

**Existing accounts** have no archive fields; `isArchived()` is false for them and every path behaves exactly as before (tested).

**Normal staff queries.** The server paths that pick staff (assign rider, Med Rep clinic links, reports, the RTDB access mirror) already require `status == approved`, so archived accounts drop out. The web Staff Directory and Riders list still list every `users` document; hiding archived ones (with a "Show archived" switch) is the UI pass. A Firestore query cannot filter on "field missing", so the filter is client-side: `archivedAt == null && !Number.isFinite(archivedAtMs)`.

**Undoing an archive** is deliberately not a button. See the Super Admin proposal below.

## 3. Proposed Super Admin role — for client approval (not built)

Today every Admin can do everything, including removing other Admins (never the last one). The client asked about a Super Admin. Proposal:

| Capability | Admin | Super Admin |
|---|---|---|
| Day-to-day: stock, orders, clinics, reports, staff create/deactivate for Dispatcher / Med Rep / Rider | yes | yes |
| Create, deactivate, demote or archive an **Admin** | no | yes |
| Un-archive any account | no | yes (with reason, audited) |
| Change system settings that affect money or access (pricing convention, minimum lead time, App Check enforcement) | yes today → propose Super Admin only | yes |
| Read `auditLog` and `staffAccountEvents` | yes | yes |
| Be removed while they are the only Super Admin | — | never (same rule as "last Admin") |

Questions for the client:
1. Who should hold it (named person or position)? We recommend two people, so one can recover the other.
2. Should Admin-on-Admin changes need a Super Admin, or a second Admin's approval?
3. Which settings are "Super Admin only"?

Recovery process (proposed):
- **Lost Super Admin access** (forgot password): the person uses Forgot password; nobody else ever sees a password.
- **No Super Admin left** (both left the company): the operator runs a one-off script like `functions/scripts/createFirstAdmin.mjs` with the client's written approval, logged in `staffAccountEvents` with `actorEmail: "setup-script"`, after verifying identity by phone.
- **Un-archive**: Super Admin only, with a reason; restores `statusBeforeArchive`, keeps the archive fields in an `archiveHistory` entry, writes a `staff.unarchived` event, re-enables Auth.

Implementation once approved: a new role value `superadmin` touches the role allowlists in `firestore.rules` (`isKnownRole`, `isAdmin` would include it), `src/services/authorization.js`, the route guards, `staffAccounts.js` (new transitions) and their tests.

## 4. Audit log

### What exists (unchanged, still the source of truth for *what* changed)

| Ledger | Written by | Covers | Idempotency |
|---|---|---|---|
| `staffAccountEvents` | staffAccounts.js, same transaction | create, status, role, archive, setup link | one per committed change |
| `inventoryAuditEvents` | batchMetadata.js, inventoryRemoval.js | batch edits, corrections, voids, removals, archive | one per committed change |
| `inventoryAllocationEvents` | orderHistory.js | placed, reserved, released, consumed, returns, requeue | deterministic ids + create-only + content comparison |
| `orders/{id}/statusEvents` | trigger `recordOrderStatusEvent` | every status change from any writer | CloudEvent id |
| `orderReceipts`, `orderPriceAdjustments` | order creation | order as accepted, negotiated prices | one per order / line |

### What was added: `auditLog` (`functions/src/auditLog.js`)

One shape for everything: `{ v, actorUid, action, targetType, targetId, outcome, errorCode, correlationId, source, atMs, at, details }`.

- **Callables.** `callable()` in `functions/index.js` wraps every operation in `runAudited`. Each state-changing callable writes one entry: `outcome` `succeeded`, `refused` (a `PolicyError`, with its code) or `failed`. Read-only callables are skipped (`READ_ONLY_CALLABLES`). The audit write never changes the caller's result; if it fails it is logged (redacted).
- **Correlation id.** A client may send `_correlationId` (8–80 of `A-Z a-z 0-9 _ -`). It is stripped before the operation sees the payload; anything malformed is replaced. Otherwise the server makes one. Staff callables also pass it into `staffAccountEvents.audit.correlationId`, so the ledger entry and the log entry tie together. **Web (2026-12-07):** `src/services/auditCorrelation.js` (`sendCorrelated`) tags every state-changing callable the web calls (`correlated(name, httpsCallable(...))` in each service; read-only ones are left alone; `tests/auditCorrelation.test.js` fails if a new one is added unwrapped): one opaque id per submission, reused when the same callable is sent with the same payload again within 10 minutes before it has succeeded (a retry), new after a success or any change. It never touches business retry keys (Correct Stock's `requestId`). Proven on the emulator with the web helper's own payloads: `functions/test/integration/auditCorrelation.test.js` (C1–C9). **Rider app (2026-12-07):** `lib/utils/audit_correlation.dart` (`sendCorrelated`) does the same for `markOrderDeliveredWithInventoryConsumption`, `reportDeliveryFailure` and `validateDeliveryCompletionGeofence`. Offline records send their own id, `OfflineDeliveryRecord.correlationId` = `off_` + a hash of kind, order and recorded time: the same on every retry, across restarts and days offline, with no change to the saved file (older records get one too). Reaches riders only with a new APK; older APKs keep getting server-made ids.
- **Order changes, dispatch, proof of delivery.** `recordOrderStatusEvent` also writes `dispatch.departed`, `pod.delivered`, `pod.failed` or `order.status.<to>`, correlation id = CloudEvent id. This covers the rider app's direct writes too. Geofence refusals (`rider-location-*`) and offline-completion reviews are callables, so they are logged as `refused` / `succeeded`.
- **Inventory adjustments and reservations.** The inventory callables are logged by `runAudited`; the detailed movement stays in `inventoryAuditEvents` / `inventoryAllocationEvents` (their content was deliberately not changed: the allocation ledger compares documents for idempotency).
- **Configuration.** New triggers `auditOperationsSettingsChange` and `auditAnalyticsConfigChange` record `config.created|updated|deleted.<collection>` with the changed field names and before/after values (sensitive names redacted). The actor is the document's `updatedByUid`, which the rules pin to the writer.
- **Retries.** Document id = `{correlationId}__{action}__{outcome}`, written with `create()`; "already exists" is a no-op. A redelivered trigger or a client retry with the same id and outcome is stored once (tested, including 3 concurrent identical calls).
- **Who can read.** `firestore.rules`: `auditLog` get/list for an approved Admin only; no client writes, updates or deletes (rules test ACC9).
- **Cost.** One extra document write per state-changing callable and per order status change. At ~a few hundred actions a day this is negligible; add a TTL (e.g. 400 days) once the client sets a retention period.

### Structured, redacted error reporting

`auditLog.errorReport()` is what `toHttpsError` now logs for unexpected failures: context (callable name), correlation id, actor uid, error type and code, a masked message and the top of the stack. Masked: emails, PH mobile numbers, bearer tokens, URL secrets (`oobCode`, `apiKey`, `token`, …). `redact()` drops values of sensitive keys (password, token, link, email, phone, address, coordinates, names, notes, reasons, photos, proof). A `PolicyError`'s message is our own sentence and is kept.

## 5. Where site and deployment changes can be traced

| Change | Where it is recorded | Actor | Environment | Commit |
|---|---|---|---|---|
| Web (Netlify) | Netlify → Site → Deploys (per site: `vaxtrack-staging`, `vaxtrack-prod`) | Netlify user or Git push | the site | commit SHA and branch shown per deploy |
| Cloud Functions | Google Cloud Console → Logging → Cloud Audit Logs, "Admin Activity" (`google.cloud.functions.v2.FunctionService.UpdateFunction`) | the Google account that ran `firebase deploy` | the project id | not recorded — see recommendation |
| Firestore / Storage rules | Firebase Console → Rules → history (ruleset id + time); Audit Logs `firebaserules.*` | Google account | project | not recorded — ruleset ids are noted in `CLAUDE.md` |
| Indexes, Auth settings, IAM | Cloud Audit Logs (Admin Activity, on by default, kept 400 days) | Google account | project | — |
| In-app business changes | `auditLog`, `staffAccountEvents`, `inventoryAuditEvents` | VaxTrack user uid | the project's database | — |

Recommendations (not done; each is small):
1. Deploy only from a clean, pushed commit and tag it (`deploy/staging/2026-12-07-<sha>`).
2. Set `VAXTRACK_COMMIT` in `functions/.env.<project>` at deploy time and stamp it into `errorReport` and `auditLog` (`source` details), so every entry names the code version that wrote it.
3. Keep a `deployments` log in the repo (date, environment, commit, ruleset ids, who) — `CLAUDE.md` already does this informally.
4. Turn on Data Access audit logs for Firestore only if the client needs read auditing (it costs money).

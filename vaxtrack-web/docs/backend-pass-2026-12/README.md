# Backend pass from the capstone demo notes (2026-12-06/07)

Baseline: branch `codex/ui-changes` at `ea34c6f`, with earlier uncommitted UI work preserved (nothing reverted). Emulators and synthetic fixtures only; nothing deployed, no live data touched, nothing committed. UI work is left for a later pass.

| Topic | Document | Built |
|---|---|---|
| Last-Admin rule, archive, Super Admin proposal, audit log, error reporting, deploy traceability | [accounts-and-audit.md](accounts-and-audit.md) | `staffAccounts.js` (archive), `auditLog.js`, rules |
| Expiry trace, checkout expiry data, supplier checklist, SKU naming and migration | [inventory-expiry-and-sku.md](inventory-expiry-and-sku.md) | `checkoutExpiry.js`, `skuBackfill.js` (dry run) |
| Live GPS on Realtime Database | [rtdb-live-gps.md](rtdb-live-gps.md) | `rtdbLiveLocation.js`, `database.rules.prototype.json` |
| Reports, reorder review, repeat orders, NONFILE | [reports-and-forecasting.md](reports-and-forecasting.md) | `reports.js`, `reportsOps.js`, `repeatOrder.js` |

## Commands

| What | Command (from `vaxtrack-web`) |
|---|---|
| Functions unit tests | `cd functions && npm test` |
| New emulator suites | `cd functions && npx firebase emulators:exec --only firestore --project demo-vaxtrack-functions "node --test test/integration/staffArchive.test.js test/integration/auditLog.test.js test/integration/expiryAllocation.test.js test/integration/reports.test.js test/integration/staffAccounts.test.js"` |
| Firestore rules | `npm run test:rules` |
| RTDB prototype | `npm run test:rtdb-prototype` |
| Web unit tests | `npm test` |

On Windows `emulators:exec` can leave the emulator's Java process running; stop it only if its command line contains `--project_id demo-vaxtrack-`.

## Still to check

**Client decisions:** Super Admin (holders, powers, recovery); report measure and Med Rep scope; Top 20 allocation rule; reorder trigger, lead times, pack sizes, safety stock, promos/stockouts; repeat-order definition; supplier field requirements; whether to back-fill SKUs on old orders; meaning of "NONFILE".

**Staging (after approval, functions → `firestore:rules` → web):** deploy the four new functions (`archiveStaffAccount`, `getSalesReport`, `auditOperationsSettingsChange`, `auditAnalyticsConfigChange`) and the changed callable wrapper; diff the live ruleset against `firestore.rules` first; then archive a test account and confirm it cannot sign in or read; read `auditLog` as Admin and confirm a Dispatcher cannot; change the ordering lead time and confirm one `config.updated` entry; run a full order → dispatch → delivery and confirm `dispatch.departed` / `pod.delivered` entries; call `getSalesReport` as Admin and as a Med Rep.

**Physical phone:** none of this changes the rider app. If the RTDB prototype goes ahead: dual-write APK, a 15–20 minute locked-screen ride with both paths, airplane-mode reconnect (queued fixes), battery and data use compared with the current build.

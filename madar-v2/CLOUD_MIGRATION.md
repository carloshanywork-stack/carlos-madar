# MADAR V2 — Cloud Migration (Neon PostgreSQL + Google Drive)

Branch: `feat/cloud-neon-vercel`. `main` stays on SQLite until the cutover is signed off.

## How the dual path works

- `isNeonEnabled()` is true only when `DATABASE_URL` is set (see `server/database/neon-init.js`).
- Every converted route checks it and calls either the existing synchronous SQLite service or an
  async `neon-*` service. The SQLite path is never modified by a port, so the Ubuntu server keeps
  running exactly as before as long as `DATABASE_URL` is unset there.
- `better-sqlite3` is an `optionalDependency`: a machine running SQLite installs it normally, and a
  Vercel build that cannot install it still deploys. `connection.js` exposes a proxy that fails with
  a clear message if a SQLite-only module is reached in the cloud.
- Files live in Google Drive (`server/modules/gdrive-storage.js`); the database only stores paths.

## Ported modules

| Area | Neon implementation | Route dispatch |
| --- | --- | --- |
| Auth (status/setup/login/logout, sessions, users) | `modules/auth/neon-service.js` | `auth/routes.js`, `auth/users.js`, `auth/service.js` |
| Client directory and logos | `modules/clients/neon-service.js` | `modules/clients/routes.js` |
| Operations work queue | `modules/operations/neon-tasks.js` | `modules/operations/routes.js` |
| Treasury | `modules/finance/neon-treasury.js` | `modules/finance/routes.js` |
| Purchase invoices and settlements (sales receipts, supplier payments, operation readback) | `modules/finance/neon-invoices.js` | `modules/finance/routes.js` |
| Double-entry journal, accounting periods, reconciliation | `modules/finance/neon-ledger.js` | `modules/finance/routes.js` |
| Operational ledger configuration and production-cost release | `modules/finance/neon-operational-ledger.js` | `modules/finance/routes.js` |
| Audit browsing | `modules/auth/neon-service.js` | `modules/system/audit-routes.js` |
| Backup snapshot | `modules/system/neon-backup.js` | `api/cron/backup-to-drive.js` |

## Current branch status — 2026-12-10

The older checklist below predates the current feature branch. On `feat/cloud-neon-vercel`, additional Neon batches now cover employees and payroll; warehouse operations and stock counts; business targets; workshop and maintenance reads; supervisor radar and QA queue; rep authentication, attendance and tracking; maintenance machines, orders, cards and follow-ups; and workshop order lifecycle, production preparation, QA, designs, templates, recipes, costing rates, quotation reads, delivery invoicing and offcut issue.

These additional workshop paths now dispatch to Neon with SQLite fallbacks:

- Procurement requests and purchase orders, approval, receipts, weighted-average stock valuation, and direct cash purchase (`workshop/neon-procurement.js`).
- Workshop quotation preview, creation, approval, rejection, conversion and optional immediate invoice issue, including live material pricing, catalog-only piece estimates, and frozen cut-plan inputs with stale price checks (`workshop/neon-workshop.js`, `workshop/neon-cut-snapshots.js`).
- Workshop order traveler and measured cut-plan return records (`workshop/neon-workshop.js`).
- Workshop actual service expenses, existing-expense linking, no-expense confirmations and reversals (`finance/neon-workshop-service-expenses.js`).
- Workshop order costing, actual cost closeout, trace and profitability (`workshop/neon-costing.js`, `workshop/neon-workshop.js`).
- The modules above have PGlite coverage in `scripts/verify-neon-modules.mjs`.

Workshop service coverage was verified locally on PGlite. A deployed preview and Google Drive integration still need verification with the intended Vercel environment.

The rep route now shares its response mapping with SQLite. The Neon paths persist geofenced work claims and releases, read the signed-in rep's location confirmations and visit review, and update device installation diagnostics. GPS tracking and the compatibility `/location-ping` endpoint now persist duty sessions, attendance recovery, point receipts, canonical points, breadcrumbs, and stop calculations in Neon. First-location confirmation, supervisor approval/rejection, rep location-change requests and evidence, and admin review now also dispatch to Neon; evidence files use Google Drive. Representative maintenance-consumable custody reads and consume/return sync now dispatch to Neon with transactional stock restoration, saved idempotent responses, and audit records. Wrong-machine identity reports, evidence, admin candidate checks, unique-code approval, and duplicate-code linking also use Neon. Existing Drive photo paths stay stable during a cloud identity correction, so prior files remain readable while new uploads use the corrected machine code. Maintenance consumable issue/return and petty-cash advances also dispatch to Neon, with stock movements, treasury entries, order totals, and audit records committed together.

The Areas storage explorer now lists Google Drive folders on Neon/Vercel and keeps the existing breadcrumb, child-folder, and photo-count response shape. Drive-backed runtime use still depends on Google Drive OAuth credentials being configured in Vercel.

Maintenance area completion analysis and the Excel analysis export now query Neon with archive-month, date, reason, category, and action filters; exported reportable inspection-line snapshots are shared with the existing workbook builder.

Machine-level and latest-card maintenance notes now dispatch to Neon, including per-machine history, area note grouping and filters, note clearing, and Excel export. The workbook builder accepts Neon groups and note history as inputs while retaining its SQLite defaults.

Machine workbook and CSV imports now share the existing parser across SQLite and Neon; Neon upserts by normalized business code, preserves IDs and relations, reactivates matching inactive rows, audits each row, and prepares its Google Drive folders.

Maintenance archive-month changes and order unarchiving now dispatch to Neon. Archive-month updates retain the SQLite admin/status validation and audit behavior; unarchiving preserves the original settlement and selected archive month while recording the transition.

Maintenance archive print data and PPTX/DOCX exports now load their selections, cards, photos and machine data from Neon and Google Drive. Vercel PPTX jobs persist progress and completed bytes in Neon so later progress/download requests can reach the same result; the API function is configured for a 300-second maximum and uses Vercel `waitUntil` for background continuation.

Maintenance trip-folder imports, Drive folder matching, unmatched-folder binding/deletion, and machine decommission now have Neon paths. Cloud ZIP uploads are capped at 4 MiB by the Vercel request limit; larger batches use the Drive folder picker. Cloud decommission keeps source photos in Drive. Offline map packages remain unavailable in the cloud runtime, as previously approved.

Representative support reports now use Neon for submissions, idempotent retry lookup, attachments, report history, admin queue and status updates, diagnosis events, GitHub issue state, exports, automatic diagnostics, and the device dashboard. Cloud attachment and diagnostic files use Google Drive; the daily photo purge cron also enforces the existing 180-day support-attachment retention and tombstones the database row. SQLite retains its local-storage implementations.

The supervisor approved-visits Excel report now loads visits, active reasons, and inspection-line snapshots from Neon; it reuses the existing workbook builder and reads the configured reporting time zone from the selected database.

APK release history, registration, withdrawal, artifact-digest comparison, and representative minimum-version enforcement now read and write Neon. SQLite remains the fallback. A verified release published from a build host with Neon and Google Drive configured uploads its APK and manifest to `ApplicationReleases/` in Drive; Vercel status and download routes read those durable files, recheck the SHA-256 and approved signer, enforce the Neon distribution registry, and support byte ranges.

Maintenance machine and card route history now uses Neon for machine coordinates, pending proposals, visit arrival, duty-session selection, bounded breadcrumb projection, route segmentation, distance, and speed summaries.

CIB public-site import preview, idempotent site upsert, confirmed-code linking, manual link review, and related audit entries now dispatch to Neon. Excel parsing is shared with SQLite.

The admin machine map and latest-photo summary now read machine coordinates, correction proposals, latest visits, CIB public-site links, coverage counts, and stored photo references from Neon. SQLite routes remain the fallback.

Visit submission now accepts the existing multipart format on Neon, writes the photos to Google Drive, and commits visit, photo, review and audit records together. The supervisor queue lists field submissions and system-uploaded card photos and reads their Drive photos. Individual approve/reshoot decisions and mixed field/office bulk approval update Neon with transactional audit and durable review events. System card uploads queue a review in the same transaction, and office or approved representative photo deletions keep their source bytes for seven-day undo. A separate daily Vercel cron purges expired office originals that have no live references, while retaining representative originals. Photo rotation stores a derived image in Drive and leaves the source unchanged. Same-card phase moves and same-client card retagging preserve the Drive object and queue reviews for affected cards. PGlite verification uses synthetic photos and an injected storage adapter. The deployed integration still needs a preview check, and photo bundles larger than Vercel's request limit need separate upload requests.

The coordinator has not merged this branch into `main`; wait for Carlos's explicit instruction before doing so.

## Remaining work before Neon/Vercel cutover

The old rollout's port checklist is stale. The current feature branch contains Neon dispatches for the listed application modules, with SQLite fallbacks retained. New Neon service work is not complete until its PGlite assertions and the focused SQLite regression suite pass.

The remaining work is environment and cutover verification:

1. Configure `DATABASE_URL` for Vercel Development and all intended Preview branches. Use the pooled Neon URL for Vercel runtime traffic and keep `DATABASE_URL_UNPOOLED` for migration/admin scripts.
2. Configure Google Drive OAuth credentials, `CRON_SECRET`, and `MADAR_REP_SIGNER_CERT_SHA256` on each Vercel environment that needs media, APK artifacts, or scheduled backups. Publish signed APKs from a build host with Neon and Drive configured so their verified bytes reach immutable, versioned paths under `ApplicationReleases/`.
3. Review Neon production branch protection, restore retention, and preview data handling; retain external backups and test a restore before operational cutover.
4. Import the SQLite database and storage into the cloud targets, then exercise login, representative sync, maintenance media and reports, workshop transactions, supervisor review, APK download, and both crons against a protected Preview deployment.
5. Keep `main` and the Ubuntu SQLite deployment unchanged until Carlos explicitly asks for the merge and cutover.

No Neon or Vercel dashboard settings are changed by this code migration.

## Schema generation

`schema.postgres.sql` is generated from a freshly initialized SQLite database; never edit it by hand.

```bash
# from madar-v2/
MADAR_V2_DATABASE_PATH=/tmp/madar-schema/schema.sqlite node server/database/init.js
node scripts/generate-postgres-schema.mjs /tmp/madar-schema/schema.sqlite
npm run db:postgres:verify          # PGlite: schema + triggers + 20 assertions
npm run db:postgres:verify:modules  # PGlite: real Neon service SQL
```

Generator rules that matter when adding a table or column:

- `INTEGER PRIMARY KEY` becomes `BIGINT GENERATED BY DEFAULT AS IDENTITY`; explicit ids are allowed
  and `scripts/migrate-sqlite-to-neon.js` resets every sequence after the import.
- `TEXT ... _at` and `locked_until` become `TIMESTAMPTZ`. Date-only columns (`work_date`,
  `clock_in_time`, `*_date`) stay `TEXT` so existing string comparisons keep working.
- `COLLATE NOCASE` becomes `lower(column)` unique indexes, so lookups must use `lower(x) = lower($1)`.
- `json_valid(...)` checks and `GLOB` patterns are SQLite-only; validate JSON in the service layer.
- Column overrides live in `COLUMN_TYPE_OVERRIDES` (for example `audit_log.entity_id` is `TEXT`
  because setting keys are stored there).
- The whole file runs in one transaction, is idempotent, and records `POSTGRES_SCHEMA_VERSION`.
  Changing the baseline requires bumping that version and planning how existing rows are migrated.

## Rules for a new Neon service

1. Accept an executor as the last argument, defaulting to `pgExecutor` from
   `server/database/neon-executor.js` (or a plain `runQuery` function for read-only modules).
2. Use `$1` placeholders. `pg` returns `BIGINT`/`NUMERIC` as strings, so wrap them in `Number()` or
   `BigInt()`; `COUNT(*)` needs `::int`.
3. Normalize `TIMESTAMPTZ` with `toIsoString()` before returning JSON.
4. Open a transaction with `withTransaction(executor, ...)`. Pass the `tx` down to helpers; nested
   calls detect `inTransaction` and join instead of committing early.
5. `user`, `order`, `group`, and similar SQL keywords cannot be table aliases in PostgreSQL. Use
   `actor_user`, `order_record`, etc.
6. Keep SQLite's invariants: idempotent `source_key` posting, `ON CONFLICT DO NOTHING` imports,
   BigInt cash comparisons, and rollback on any failed guard.
7. Add assertions to `scripts/verify-neon-modules.mjs` for every new service; a port without a
   passing PGlite assertion is not finished.

## Cutover checklist

1. Create the Neon project and set `DATABASE_URL` plus `MADAR_PG_DRIVER=pg` for scripts.
2. `node scripts/migrate-sqlite-to-neon.js ./data/madar-v2.sqlite --dry-run`, then run it for real
   with the API stopped.
3. Run `npm run db:postgres:verify:modules` and the focused SQLite regression suites.
4. Set the Vercel environments described above: database URLs, JWT secret, Google Drive credentials, and `CRON_SECRET`.
5. Run `GET /api/health` on the deployment; it applies the schema on the first call and reports the
   driver.
6. Keep the Ubuntu deployment and its daily ZIP backups running until the cloud instance has served
   a full business week without a rollback.

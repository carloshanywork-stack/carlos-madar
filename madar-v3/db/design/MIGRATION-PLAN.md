# MADAR V3 migration and reconciliation design

## V3 runtime schema version 2 — report internal-note selection

Version 2 extends only the `report_selections` CHECK constraints so a report may record an explicitly selected `internal_note` linked to a visit. Existing report rows, their snapshots, and source visit/follow-up text remain unchanged. Fresh local databases are created at version 2. A local version 1 database must be upgraded with `npm run migrate:local-schema:v2`; the command supports only the recorded version 1 schema fingerprint, verifies the fixed `127.0.0.1:55432` / `madar_v3_local` boundary, writes a `pg_dump` under `.local-data/schema-migration-backups/`, and then changes the constraints and schema fingerprint transactionally. The migration was rehearsed on temporary PGlite, not applied to the persistent local database. This migration does not read or alter MADAR V2 or the Ubuntu server.

The existing persistent local database was checked read-only at the fixed V3 loopback boundary on 2026-12-14. Its state row reports version 1 with a different fingerprint than the exact supported migration source; it contains 151 tables, 1208 columns, 1778 constraints, and 323 indexes, and its `report_selections` checks predate the supported v1 shape. `npm run migrate:local-schema:v2` therefore refused before writing or creating a backup. Do not extend the migration based only on the state fingerprint. A separately reviewed, data-preserving upgrade from this older local schema is required before starting the persistent local runtime; use temporary databases for tests meanwhile.

Status: no V2 database, storage, export, secret, backup, or device data has been read. The persistent database is V3-local and was not modified. A synthetic-only importer has been exercised with PGlite and a temporary local PostgreSQL database; these runs do not constitute a V2 migration or prove historical completeness.

## Source catalog and row disposition

`SOURCE-SCHEMA-INVENTORY-LOCAL.md` captures parsed local source DDL, table constraints, indexes, and literal `ensureColumn` declarations. `SOURCE-FIELD-MAPPING.md` has one row per parsed source field, a target candidate, and explicit review state. Those files are inventory evidence, not proof of a live schema.

The converter must require a reviewed table/field rule before writing a source field as operational V3 data. Current `SAME-NAME-REVIEW` rows still require semantic, type, unit, key, date and value review. `REVIEW-FIELD`, `REVIEW-TABLE`, `SPLIT-REVIEW`, and `ARCHIVE-REVIEW` rows stop or quarantine only the synthetic batch; the converter must not drop, guess, or merge them silently. A legacy order is split into a maintenance or workshop order only when its discriminator and all dependent references agree. If a decision is absent, preserve the sample and emit a reconciliation issue.

## Deterministic, repeatable import

1. Accept an explicit synthetic manifest that names `normalized-json-v1`, a `synthetic-` source key, batch key, SHA-256 schema fingerprint, fixed reviewed rule ID per source table, and target schema version. The importer accepts an in-memory object only; it has no filesystem or connection-string input. Reject extra manifest properties, unreviewed rules, schema drift, and non-synthetic sources.
2. Validate source field names and types against the approved map. Preserve source keys as text; generate stable V3 UUIDs from a fixed V3 namespace plus `source_system/table/old_id`, without exporting that namespace as a secret.
3. Validate and normalize rows before opening a write transaction: UUIDs, enumerations, month/timezone interpretation, money in piasters, decimal scale, IDs and nullability. Attach a source ID map to every imported target row.
4. Write a batch using deterministic upsert keys and a single isolated target transaction. Insert parent identities before references, then perform a second linking pass for cycles. Re-running an identical batch returns the same IDs and creates no duplicate journals, receipts, visits, or file links.
5. Never replay an operational side effect: no email, n8n, GitHub issue, payment, backup, cron, push notification, APK release, or real file copy. Imported events are history only and have no enabled delivery target.
6. Record per-source-table row counts, deterministic content hashes, target mapping, import/reuse/issue dispositions, and exception-code counts in `migration_batch_tables`. Reconcile FK, unique, enum, amount, month, source-map, and file-manifest counts. Differences remain named issues with source IDs and redacted evidence.
7. A failed synthetic run rolls back only its isolated target transaction and retains its test log. A repair batch is explicit, versioned, repeatable, and never deletes the source fixture or production data.

## Known split/merge rules to prove with fixtures

The test/migration/migration-plan-review.test.mjs test supplies 20 source table names and 34 synthetic rows spanning these cases. Every row is expected to remain REVIEW_TABLE until its table and field mappings receive approval; two identical runs must leave target entities and source_id_map empty, retain one reconciliation issue per row, and never expose sentinel values in issue evidence. This proves safe quarantine and replay only. It does not prove a source mapping, replace a historical snapshot, or authorize filesystem input; the importer remains in-memory by design.

| Source pattern | Candidate V3 treatment | Required synthetic evidence |
|---|---|---|
| V2 `maintenance_orders` and old `orders` | map to `maintenance_orders` only if cycle/client/month and type prove maintenance; otherwise REVIEW | valid maintenance and manufacturing rows plus dependent card/order references |
| Old `orders` with `type=operation` | map to `workshop_orders` through a reviewed quote/order conversion; do not invent a quote | complete and incomplete reference graphs |
| V2 `client_machines` and `machines` | resolve identity by source ID and reviewed client key; do not join by similar name | exact and conflicting codes, duplicate client links, historical site changes |
| V2 `rep_visits`/inspection/review tables | preserve separate visit, inspection and review events, including true actors | multiple visits per card, self-review, missing review and deleted parent |
| Legacy `order_machines` | candidate maintenance card only when its parent is confirmed maintenance; never create a visit | duplicate order/machine and archived/deleted order |
| invoice lines/installments/payments | keep invoice, version, installment, payment and allocation separate; cash posting is a distinct approved event | partial, repeated and over-allocated payment attempts |
| material consumption/offcuts | preserve a stock movement and unique offcut identity; quantity and unit must be convertible | issue, return, partial use and double reservation |
| photos and file rows | initially preserve only synthetic manifest/hash/link state; do not copy bytes in this goal | same hash/different size, missing path, multiple links and deleted parent |
| old tokens/password/session values | do not import; emit a redacted security disposition and require V3 credential recovery | synthetic token/hash values are absent from target logs and reports |
| integration delivery/event outbox | import as non-replayable history or quarantine; never publish the event | retry/delivered/pending states cannot invoke a sender |

## Blockers and cutover boundary

- The actual deployed V2 table/column set, values, file manifests, hashes, and key relationships remain unverified under the explicit protection boundary.
- Current local V2 files are modified and unpublished; source-level compatibility does not assert production behavior.
- The importer currently has explicit rules for `clients`, `machines`, and a limited synthetic employee sample. Other tables and ambiguous fields remain reconciliation issues. The live PostgreSQL integration confirms only the compiled schema, repeatable synthetic fixtures, atomic rollback, auth/device approval and sync receipts; it does not validate the source snapshot or finish the migration card.
- `npm run rehearse:migration` creates a fresh PGlite database in memory from the local V3 draft schemas, imports one built-in synthetic fixture twice, and exits nonzero unless the second pass reuses all three mapped rows without adding target rows or reconciliation issues. It accepts no source file, URL, connection string, or runtime data. This is a reproducible target rebuild rehearsal only, not a source-data comparison.
- A future owner-authorized migration review must compare a consistent read-only source snapshot against an isolated target, reconcile every table/column and file, then rehearse an independently approved recovery. This document gives no authority for a real source connection, a production write, or cutover.


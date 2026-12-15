# V3 migration engine scope (synthetic fixtures only)

The current adapter is `src/migration/synthetic-import.mjs`. It writes through an injected target adapter and accepts only an in-memory fixture whose manifest explicitly sets `synthetic: true` and names a `synthetic-*` source. It has no V2 connector, no source path reader, no database URL, no file reader, and no network code.

## Explicit rules currently implemented

| Source table | Source field | V3 target | Conversion |
|---|---|---|---|
| `clients` | `id` | `source_id_map.old_id` | stable V3 UUIDv5 from synthetic source/table/key; never reuse integer ID as target ID |
| `clients` | `code` | `clients.client_code` | trimmed exact code; collision halts the row with a reconciliation issue |
| `clients` | `name`, `name_ar`, `name_en`, `contact_name`, `phone`, `email`, `address`, `notes`, colors | corresponding V3 client fields | preserve text; null stays null |
| `clients` | `storage_code` | `clients.legacy_storage_code` | retain as a code only; do not open or construct a storage path |
| `clients` | `created_at` | `created_at`, `updated_at` | strict timezone-bearing timestamp normalized to UTC |
| `clients` | `deleted_at` | `status`, `deleted_at` | archived when present; otherwise active |
| `clients` | `logo_path` | none | blank/null accepted; nonblank path creates `SOURCE_FILE_REFERENCE_PRESENT` and row is not imported |
| `machines` | `id` | `source_id_map.old_id` | stable V3 UUIDv5 identity |
| `machines` | `client_id` | `machines.client_id` | resolves only through the client source identity map; orphan blocks the row |
| `machines` | `code`, `name_ar`, `name_en`, `area`, `area_name`, `maintenance_note` | corresponding V3 machine fields | preserve text; area labels remain labels and do not invent a site link |
| `machines` | `latitude`, `longitude` | `NUMERIC(9,6)` | finite in-range numeric value rounded to six decimal places |
| `machines` | `is_location_locked`, `geofence_radius_meters` | `location_locked`, `geofence_radius_meters` | checked boolean and positive safe integer; absent nullable values use the explicit schema default |
| `machines` | `active`, `deleted_at` | `status`, `deleted_at` | deleted rows become archived; otherwise active/inactive from 1/0 or boolean |
| `machines` | `created_at`, `updated_at` | corresponding UTC timestamps | strict timezone-bearing timestamp normalized to UTC |

Any unlisted field makes that row `UNMAPPED_FIELD`. Any unlisted table makes each row `UNMAPPED_TABLE`. The evidence stores source table/key, issue code and field names only; it never stores source field values. No target row or identity map is written for a blocked row.

## Test evidence and limit

`test/migration/synthetic-import.test.mjs` tests two stable import runs, unresolved fields/tables, orphan references, file-path refusal, redacted issues, and changed content under an existing batch key. The target is an ephemeral PGlite instance in memory. These rules are a working V3 sample adapter, not approval to migrate any V2 database or a claim that every source table has a conversion rule. Extend the map only with a reviewed target, explicit conversion, synthetic fixture and repeat-run assertion.

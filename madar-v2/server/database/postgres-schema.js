/**
 * Version marker recorded in `schema_migrations` after the full PostgreSQL
 * baseline (`schema.postgres.sql`) has been applied to Neon.
 *
 * The generated schema is idempotent (tables, indexes, foreign keys, triggers),
 * but skipping it entirely on warm cold starts keeps `ensureNeonSchema()` cheap.
 */
export const POSTGRES_SCHEMA_VERSION = '20261210-postgres-baseline-v1';

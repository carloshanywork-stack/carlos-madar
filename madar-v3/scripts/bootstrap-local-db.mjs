import { bootstrapLocalV3Database } from '../src/db/local-runtime-database.mjs';

try {
  const result = await bootstrapLocalV3Database();
  process.stdout.write(`MADAR V3 local database ready: ${result.database}; created=${result.created}; schema=${result.schema.version}; roles=${result.authorization.roles}; permissions=${result.authorization.permissions}; adminGrants=${result.authorization.admin_grants}.\n`);
} catch (error) {
  process.stderr.write(`MADAR V3 local database bootstrap failed: ${error?.code ?? 'LOCAL_DATABASE_BOOTSTRAP_FAILED'}\n`);
  process.exitCode = 1;
}

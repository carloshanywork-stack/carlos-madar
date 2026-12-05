import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

function requiredPath(name) {
  const value = process.env[name]?.trim();
  if (!value || !isAbsolute(value)) throw new Error(`${name} must be an explicit absolute test path.`);
  return resolve(value);
}

function isWithin(path, root) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

if (process.env.NODE_ENV !== 'test') throw new Error('Demo catalog loading is permitted only with NODE_ENV=test.');
if (process.env.MADAR_DEMO_CATALOG_ENABLED !== 'true') {
  throw new Error('Set MADAR_DEMO_CATALOG_ENABLED=true explicitly for the isolated trial batch.');
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const executionRoot = requiredPath('MADAR_RADAR_EXECUTION_ROOT');
const databasePath = requiredPath('MADAR_V2_DATABASE_PATH');
const storageRoot = requiredPath('MADAR_V2_STORAGE_ROOT');
const isolatedRuntime = resolve(executionRoot, 'runtime');
const expectedProject = resolve(executionRoot, 'madar-v2');
if (projectRoot !== expectedProject) throw new Error('This script must run from the isolated execution worktree.');
if (!isWithin(databasePath, resolve(isolatedRuntime, 'db')) || !databasePath.endsWith('.sqlite')) {
  throw new Error('The test database must be a .sqlite file under execution runtime/db.');
}
if (!isWithin(storageRoot, resolve(isolatedRuntime, 'storage'))) {
  throw new Error('The file storage path must remain under execution runtime/storage.');
}
if (!existsSync(databasePath) || !lstatSync(databasePath).isFile() || lstatSync(databasePath).isSymbolicLink()) {
  throw new Error('The initialized isolated SQLite database must be a regular file, not a symlink.');
}
for (const directory of [executionRoot, isolatedRuntime, dirname(databasePath), storageRoot]) {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) {
    throw new Error(`Isolated path cannot be a symlink: ${directory}`);
  }
}
if (realpathSync(executionRoot) !== executionRoot) throw new Error('Execution root must not resolve through a symlink.');

const [{ db }, { databasePath: configuredDatabasePath }, { seedDemoWorkshopBatch }] = await Promise.all([
  import('../server/database/connection.js'),
  import('../server/config/paths.js'),
  import('../server/modules/workshop/demo-batch.js'),
]);
if (resolve(configuredDatabasePath) !== databasePath || resolve(db.name) !== databasePath) {
  throw new Error('Loaded SQLite connection does not match the explicitly approved isolated database path.');
}

const action = process.argv.slice(2);
if (action.some((argument) => !['--enable', '--disable'].includes(argument)) || action.length > 1) {
  throw new Error('Usage: npm run demo:workshop:load [-- --enable|--disable]');
}
const enabled = !action.includes('--disable');
const result = seedDemoWorkshopBatch(db, { enabled });
console.log(JSON.stringify({ action: enabled ? 'enabled' : 'disabled', databasePath, ...result }, null, 2));
db.close();

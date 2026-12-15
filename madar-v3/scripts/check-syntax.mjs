import { readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve('.');
const roots = ['apps', 'src', 'scripts', 'test'];
const files = [];

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile() && ['.mjs', '.cjs', '.js'].includes(extname(entry.name))) files.push(path);
  }
}

for (const name of roots) {
  try {
    await walk(join(root, name));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
process.stdout.write('Syntax check passed for ' + files.length + ' local modules.\n');

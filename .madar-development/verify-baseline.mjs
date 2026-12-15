import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tracker = dirname(fileURLToPath(import.meta.url));
const repo = resolve(tracker, '..');
const baseline = readFileSync(resolve(tracker, 'BASELINE.md'), 'utf8');

function section(start, end) {
  const from = baseline.indexOf(start);
  const to = baseline.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error('Baseline section missing: ' + start);
  return baseline.slice(from + start.length, to).split(/\r?\n/).filter((line) => line.length > 0);
}

const fingerprintLines = section('### Changed file fingerprints\n', '## Local branch comparison');
const expectedPaths = new Set();
let verified = 0;
const failures = [];

for (const line of fingerprintLines) {
  const match = line.match(/^(.{2}) \| (.+?) \| (.+)$/);
  if (!match) continue;
  const status = match[1];
  const path = match[2];
  const details = match[3];
  expectedPaths.add(path);
  const absolute = resolve(repo, path);
  if (details.startsWith('absent ')) {
    if (awaitPathExists(absolute)) failures.push('expected deleted path returned: ' + path);
    else verified += 1;
    continue;
  }
  const expectedHash = details.match(/sha256:([0-9a-f]{64})/i)?.[1]?.toLowerCase();
  if (!expectedHash) { failures.push('missing hash: ' + path); continue; }
  try {
    const actualHash = createHash('sha256').update(readFileSync(absolute)).digest('hex');
    if (actualHash !== expectedHash) failures.push('changed protected fingerprint: ' + path);
    else verified += 1;
  } catch {
    failures.push('pre-existing path cannot be read: ' + path);
  }
}

function awaitPathExists(path) {
  try { readFileSync(path); return true; } catch { return false; }
}

const gitEnv = { ...process.env };
delete gitEnv.GIT_PREFIX;
const statusResult = spawnSync('git', ['-c', 'status.relativePaths=false', 'status', '--short', '--untracked-files=all'], {
  cwd: repo,
  encoding: 'utf8',
  env: gitEnv
});
if (statusResult.status !== 0) throw new Error('Could not read local Git status');
const currentPaths = statusResult.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3));
const unexpected = currentPaths.filter((path) => !expectedPaths.has(path)
  && !path.startsWith('.madar-development/')
  && !path.startsWith('madar-v3/')
  && !path.startsWith('MADAR-V3-DELIVERY/'));
if (unexpected.length) failures.push('new changed paths outside authorized roots: ' + unexpected.join(', '));

const branch = spawnSync('git', ['branch', '--show-current'], { cwd: repo, encoding: 'utf8' });
const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
if (branch.status !== 0 || head.status !== 0) throw new Error('Could not verify local branch and HEAD');
if (branch.stdout.trim() !== 'feat/cloud-neon-vercel') failures.push('branch changed from authorized feature branch');
if (head.stdout.trim() !== '7bf30cbe1a9601fa09958481f91f84aa589a13bc') failures.push('HEAD changed from baseline');

if (failures.length) {
  process.stderr.write('Baseline verification failed: ' + failures.join('; ') + '\n');
  process.exitCode = 1;
} else {
  process.stdout.write('Baseline verified: ' + verified + ' pre-existing path fingerprints match; only .madar-development/ and madar-v3/ contain new worktree paths.\n');
}

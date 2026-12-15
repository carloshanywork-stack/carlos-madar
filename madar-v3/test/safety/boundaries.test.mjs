import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  assertLoopbackUrl,
  readLocalConfig,
  resolveV3Path,
  V3_ROOT
} from '../../src/safety/boundaries.mjs';

test('all permitted runtime paths stay under madar-v3', () => {
  const target = resolveV3Path('test/synthetic/sample.json');
  assert.equal(target.startsWith(V3_ROOT), true);
  assert.throws(() => resolveV3Path('../madar-v2/data/madar-v2.sqlite'), /escapes madar-v3/);
  assert.throws(() => resolveV3Path('C:\\Users\\someone\\Desktop\\data.sqlite'), /relative path/);
});

test('only fixed loopback web and API endpoints are accepted', () => {
  assert.equal(assertLoopbackUrl('http://127.0.0.1:4174/api/v3/health', 4174).hostname, '127.0.0.1');
  assert.throws(() => assertLoopbackUrl('https://example.invalid/api', 4174), /loopback allowlist/);
  assert.throws(() => assertLoopbackUrl('http://127.0.0.1:3000/api', 4174), /loopback allowlist/);
  assert.throws(() => assertLoopbackUrl('http://user:pass@127.0.0.1:4174/api', 4174), /credentials/);
});

test('runtime config rejects V2-style external database and deploy variables', () => {
  assert.equal(readLocalConfig({}).mode, 'local-test');
  assert.throws(() => readLocalConfig({ DATABASE_URL: 'redacted' }), /DATABASE_URL/);
  assert.throws(() => readLocalConfig({ VERCEL_TOKEN: 'redacted' }), /VERCEL_TOKEN/);
  assert.throws(() => readLocalConfig({ MADAR_V3_HOST: '0.0.0.0' }), /127.0.0.1/);
  assert.throws(() => readLocalConfig({ MADAR_V3_API_PORT: '3000' }), /fixed isolated ports/);
  assert.throws(
    () => readLocalConfig({ MADAR_V3_DATA_ROOT: '../madar-v2' }),
    (error) => error.message === 'V3 data must stay in madar-v3/.local-data'
  );
});

test('API module import is inert and direct start requires explicit local flag', () => {
  const result = spawnSync(process.execPath, [resolve(V3_ROOT, 'apps/api/server.mjs')], {
    cwd: V3_ROOT,
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /explicit --start-local flag/);
});

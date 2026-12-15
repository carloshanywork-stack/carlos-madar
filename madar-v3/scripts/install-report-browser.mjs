import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'node_modules/playwright/cli.js');
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve(root, '.tools/playwright-browsers');

const child = spawn(process.execPath, [cli, 'install', 'chromium', '--only-shell'], {
  cwd: root,
  env: process.env,
  stdio: 'inherit',
  windowsHide: true
});

child.once('error', (error) => {
  process.stderr.write(`Unable to start the local Chromium installer: ${error.message}\n`);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`Local Chromium installer stopped by ${signal}.\n`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});

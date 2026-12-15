import { assertBlockedOutsideTarget, assertBlockedRemoteUrl, readLocalConfig, V3_ROOT } from '../src/safety/boundaries.mjs';

const config = readLocalConfig(process.env);
const blockedPaths = ['../madar-v2', '../system', '../../'];
for (const path of blockedPaths) assertBlockedOutsideTarget(path);

const blockedUrls = [
  'https://example.com/api',
  'http://127.0.0.1:3000/api',
  'http://user:pass@127.0.0.1:4174/api'
];
for (const url of blockedUrls) assertBlockedRemoteUrl(url);

process.stdout.write('V3 boundaries verified.\n');
process.stdout.write('Root: ' + V3_ROOT + '\n');
process.stdout.write('Mode: ' + config.mode + '; bind: ' + config.host + ':' + config.apiPort + '\n');
process.stdout.write('Blocked paths: ' + blockedPaths.length + '; blocked endpoints: ' + blockedUrls.length + '\n');

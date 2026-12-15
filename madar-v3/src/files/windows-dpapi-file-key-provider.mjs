import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { resolveV3Path } from '../safety/boundaries.mjs';

const MARKER = Buffer.from('MADAR-V3-DPAPI-FILE-KEY-1\n', 'ascii');
const MAX_PROTECTED_BYTES = 8192;
const POWERSHELL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try { Add-Type -AssemblyName System.Security.Cryptography.ProtectedData } catch { Add-Type -AssemblyName System.Security }',
  '$requestJson = [Console]::In.ReadToEnd()',
  '$request = ConvertFrom-Json -InputObject $requestJson',
  '$data = [Convert]::FromBase64String([string]$request.data)',
  '$entropy = [Text.Encoding]::UTF8.GetBytes(\'MADAR-V3-local-file-key-v1\')',
  "if ([string]$request.mode -eq 'protect') {",
  '  $result = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '} else {',
  '  $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '}',
  '[Console]::Out.Write([Convert]::ToBase64String($result))'
].join('\n');

function protectedPath(relativePath) {
  const dataRoot = resolveV3Path('.local-data');
  const filename = resolveV3Path(relativePath);
  const relativeTarget = relative(dataRoot, filename);
  if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith('..' + sep) || isAbsolute(relativeTarget)) {
    throw new Error('DPAPI file key must stay inside madar-v3/.local-data');
  }
  return filename;
}

function runDpapi(mode, data, executable = 'powershell.exe') {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdout = [];
    let outputBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill();
      fail(new Error('Windows DPAPI helper timed out'));
    }, 10_000);
    timeout.unref?.();
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_PROTECTED_BYTES) {
        child.kill();
        fail(new Error('Windows DPAPI returned an oversized response'));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_PROTECTED_BYTES) child.kill();
    });
    child.once('error', () => fail(new Error('Windows DPAPI helper is unavailable')));
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (settled) return;
      if (code !== 0) return fail(new Error('Windows DPAPI could not access the protected file key'));
      try {
        const encoded = Buffer.concat(stdout).toString('ascii').trim();
        const result = Buffer.from(encoded, 'base64');
        if (result.length === 0 || result.toString('base64') !== encoded) throw new Error('invalid DPAPI response');
        settled = true;
        resolve(result);
      } catch {
        fail(new Error('Windows DPAPI returned an invalid protected key'));
      }
    });
    child.stdin.on('error', () => fail(new Error('Windows DPAPI request could not be sent')));
    child.stdin.end(JSON.stringify({ mode, data: Buffer.from(data).toString('base64') }), 'utf8');
  });
}

function writeNewFile(filename, content) {
  let descriptor;
  let created = false;
  try {
    descriptor = openSync(filename, 'wx', 0o600);
    created = true;
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
      descriptor = undefined;
    }
    if (created) {
      try { unlinkSync(filename); } catch {}
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function createWindowsDpapiFileKeyProvider({
  keyRelativePath = '.local-data/private-file-key.dpapi',
  platform = process.platform,
  protector = runDpapi
} = {}) {
  if (typeof protector !== 'function') throw new TypeError('DPAPI protector must be callable');
  const filename = protectedPath(keyRelativePath);
  return async function getWindowsFileKey() {
    if (platform !== 'win32') throw new Error('Windows DPAPI file keys are available only on Windows');
    if (!existsSync(filename)) {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
      const key = randomBytes(32);
      try {
        const protectedBytes = await protector('protect', key);
        if (!Buffer.isBuffer(protectedBytes) || protectedBytes.length === 0 || protectedBytes.length > MAX_PROTECTED_BYTES) {
          throw new Error('Windows DPAPI returned invalid protected file key bytes');
        }
        try {
          writeNewFile(filename, Buffer.concat([MARKER, protectedBytes]));
          return key;
        } catch (error) {
          key.fill(0);
          if (error?.code === 'EEXIST') return getWindowsFileKey();
          throw error;
        }
      } catch (error) {
        key.fill(0);
        throw error;
      }
    }

    const stored = readFileSync(filename);
    if (stored.length <= MARKER.length || stored.length > MARKER.length + MAX_PROTECTED_BYTES
        || !stored.subarray(0, MARKER.length).equals(MARKER)) {
      throw new Error('Windows DPAPI file key is invalid; refusing to replace it');
    }
    const key = await protector('unprotect', stored.subarray(MARKER.length));
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      key?.fill?.(0);
      throw new Error('Windows DPAPI returned an invalid file key');
    }
    const result = Buffer.from(key);
    key.fill(0);
    return result;
  };
}

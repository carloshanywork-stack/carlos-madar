import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_SCAN_MS = 60_000;
const MAX_SIGNATURE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const AMSI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
public enum MadarAmsiResult : uint { Clean = 0, NotDetected = 1, Detected = 32768 }
public static class MadarAmsi {
  [DllImport("amsi.dll", CharSet=CharSet.Unicode)]
  public static extern int AmsiInitialize([MarshalAs(UnmanagedType.LPWStr)] string appName, out IntPtr context);
  [DllImport("amsi.dll")]
  public static extern int AmsiOpenSession(IntPtr context, out IntPtr session);
  [DllImport("amsi.dll", CharSet=CharSet.Unicode)]
  public static extern int AmsiScanBuffer(IntPtr context, byte[] buffer, uint length,
    [MarshalAs(UnmanagedType.LPWStr)] string contentName, IntPtr session, out MadarAmsiResult result);
  [DllImport("amsi.dll")]
  public static extern void AmsiCloseSession(IntPtr context, IntPtr session);
  [DllImport("amsi.dll")]
  public static extern void AmsiUninitialize(IntPtr context);
}
'@
Add-Type -TypeDefinition $source
$length = [int]__BYTE_LENGTH__
$bytes = New-Object byte[] $length
$stdinStream = [Console]::OpenStandardInput()
$offset = 0
while ($offset -lt $length) {
  $read = $stdinStream.Read($bytes, $offset, $length - $offset)
  if ($read -le 0) { throw 'Incomplete scanner input' }
  $offset += $read
}
$context = [IntPtr]::Zero
$session = [IntPtr]::Zero
$hr = [MadarAmsi]::AmsiInitialize('MADAR V3 local file review', [ref]$context)
if ($hr -lt 0) { throw ('AMSI initialize failed: ' + $hr) }
try {
  $hr = [MadarAmsi]::AmsiOpenSession($context, [ref]$session)
  if ($hr -lt 0) { throw ('AMSI session failed: ' + $hr) }
  $result = [MadarAmsiResult]::Clean
  $hr = [MadarAmsi]::AmsiScanBuffer($context, $bytes, [uint32]$bytes.Length, 'MADAR-V3 encrypted-file content', $session, [ref]$result)
  if ($hr -lt 0) { throw ('AMSI scan failed: ' + $hr) }
  [Console]::Out.WriteLine([uint32]$result)
} finally {
  if ($session -ne [IntPtr]::Zero) { [MadarAmsi]::AmsiCloseSession($context, $session) }
  [MadarAmsi]::AmsiUninitialize($context)
}
`;

function runPowerShell(args, { input = null, timeoutMs = MAX_SCAN_MS, maxOutputBytes = MAX_OUTPUT_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new DomainError('FILE_SCANNER_TIMEOUT', 503, 'انتهت مهلة فحص الملف المحلي.'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill();
        finish(new DomainError('FILE_SCANNER_OUTPUT_INVALID', 503, 'خرج ماسح الملفات أكبر من الحد.'));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (Buffer.concat(stderr).length < maxOutputBytes) stderr.push(chunk.subarray(0, maxOutputBytes));
    });
    child.once('error', () => finish(new DomainError('FILE_SCANNER_UNAVAILABLE', 503, 'PowerShell/AMSI المحلي غير متاح لفحص الملف.')));
    child.once('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new DomainError('FILE_SCANNER_FAILED', 503, 'فشل ماسح المحتوى المحلي؛ سيظل الملف محجوبًا.', {
          exitCode: code,
          diagnostic: Buffer.concat(stderr).toString('utf8').slice(0, 1000)
        }));
        return;
      }
      finish(null, Buffer.concat(stdout).toString('utf8').trim());
    });
    if (input) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function parseDefenderStatus(json, nowMs) {
  let status;
  try {
    status = JSON.parse(json);
  } catch {
    throw new DomainError('FILE_SCANNER_STATUS_INVALID', 503, 'تعذر قراءة حالة Microsoft Defender المحلية.');
  }
  const rawUpdatedAt = status.AntivirusSignatureLastUpdated;
  const serializedDate = typeof rawUpdatedAt === 'string' ? /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(rawUpdatedAt) : null;
  const updatedAt = new Date(serializedDate ? Number(serializedDate[1]) : rawUpdatedAt);
  const now = nowMs;
  if (status.AMServiceEnabled !== true || status.AntivirusEnabled !== true
      || status.RealTimeProtectionEnabled !== true
      || typeof status.AntivirusSignatureVersion !== 'string' || !status.AntivirusSignatureVersion
      || Number.isNaN(updatedAt.getTime()) || updatedAt.getTime() > now + 5 * 60_000
      || now - updatedAt.getTime() > MAX_SIGNATURE_AGE_MS) {
    throw new DomainError('FILE_SCANNER_NOT_HEALTHY', 503, 'Microsoft Defender غير مفعّل أو تعريفاته قديمة؛ الملف سيظل محجوبًا.');
  }
  return Object.freeze({
    engine: 'Microsoft Defender AMSI',
    engineVersion: 'Windows Defender AMSI provider',
    signatureVersion: status.AntivirusSignatureVersion,
    signatureUpdatedAt: updatedAt.toISOString()
  });
}

export function createWindowsDefenderAmsiScanner({ platform = process.platform, now = () => Date.now() } = {}) {
  if (platform !== 'win32') {
    return Object.freeze({
      async scan() {
        throw new DomainError('FILE_SCANNER_UNAVAILABLE', 503, 'ماسح Microsoft Defender عبر AMSI متاح على Windows فقط.');
      }
    });
  }
  return Object.freeze({
    async scan({ bytes, sha256, byteSize }) {
      if (!Buffer.isBuffer(bytes) || !Number.isSafeInteger(byteSize) || byteSize !== bytes.length
          || byteSize > MAX_FILE_BYTES || !/^[0-9a-f]{64}$/.test(sha256 ?? '')) {
        throw new DomainError('FILE_SCANNER_INPUT_INVALID', 400, 'بايتات أو بصمة فحص الملف غير صالحة.');
      }
      const statusText = await runPowerShell([
        '-Command',
        'Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,AntivirusSignatureVersion,AntivirusSignatureLastUpdated | ConvertTo-Json -Compress'
      ], { timeoutMs: 20_000 });
      const status = parseDefenderStatus(statusText, now());
      const expectedDigest = sha256;
      const command = AMSI_SCRIPT.replace('__BYTE_LENGTH__', String(byteSize));
      const encodedCommand = Buffer.from(command, 'utf16le').toString('base64');
      const resultText = await runPowerShell(['-EncodedCommand', encodedCommand], { input: bytes });
      if (!/^(0|1|[1-9][0-9]*)$/.test(resultText)) {
        throw new DomainError('FILE_SCANNER_RESULT_INVALID', 503, 'نتيجة AMSI المحلية غير معروفة؛ سيظل الملف محجوبًا.');
      }
      const amsiResult = Number(resultText);
      if (amsiResult !== 0 && amsiResult !== 1 && amsiResult !== 32768) {
        throw new DomainError('FILE_SCANNER_RESULT_INVALID', 503, 'AMSI أعاد نتيجة غير حاسمة؛ سيظل الملف محجوبًا.');
      }
      const afterDigest = createHash('sha256').update(bytes).digest('hex');
      if (afterDigest !== expectedDigest) throw new DomainError('FILE_SCANNER_INPUT_CHANGED', 409, 'بايتات الملف اتغيرت أثناء الفحص.');
      return Object.freeze({
        ...status,
        result: amsiResult === 32768 ? 'detected' : 'clean',
        amsiResult,
        scannedAt: new Date(now()).toISOString()
      });
    }
  });
}

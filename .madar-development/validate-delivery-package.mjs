import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const packageRoot = path.resolve(process.argv[2] ?? 'C:/Users/Carlos.wok/Desktop/MADAR-V3-DELIVERY');
const sourceRoot = path.resolve(process.argv[3] ?? 'C:/Users/Carlos.wok/Desktop/carlos-madar/madar-v3');
const mirrorRoot = path.join(packageRoot, '00-SOURCE');
const manifestPath = path.join(packageRoot, 'SHA256SUMS.txt');
const excludedSegments = new Set(['node_modules', '.artifacts', '.local-data', '.tools', '.gradle', 'build']);

function walkFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.isFile()) files.push(fullPath);
    }
  };
  visit(root);
  return files;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

const payload = walkFiles(packageRoot).filter((file) => file !== manifestPath);
if (process.argv.includes('--write-manifest')) {
  const lines = payload
    .map((file) => `${sha256(file)}  ${relative(packageRoot, file)}`)
    .sort((left, right) => left.localeCompare(right));
  fs.writeFileSync(manifestPath, `${lines.join('\n')}\n`, 'utf8');
}
const manifest = fs.readFileSync(manifestPath, 'utf8').trimEnd().split(/\r?\n/).filter(Boolean);
const entries = new Map();
for (const line of manifest) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
  if (!match || entries.has(match[2])) throw new Error(`Invalid or duplicate manifest line: ${line}`);
  entries.set(match[2], match[1]);
}
const payloadPaths = new Set(payload.map((file) => relative(packageRoot, file)));
const manifestPaths = new Set(entries.keys());
const manifestMissing = [...payloadPaths].filter((file) => !manifestPaths.has(file));
const manifestExtras = [...manifestPaths].filter((file) => !payloadPaths.has(file));
const manifestMismatches = [...entries].filter(([file, digest]) => {
  const fullPath = path.join(packageRoot, file.split('/').join(path.sep));
  return !fs.existsSync(fullPath) || sha256(fullPath) !== digest;
}).map(([file]) => file);

const sourceFiles = walkFiles(sourceRoot).filter((file) => {
  const parts = relative(sourceRoot, file).split('/');
  return !parts.some((part) => excludedSegments.has(part));
});
const mirrorFiles = walkFiles(mirrorRoot);
const sourceMap = new Map(sourceFiles.map((file) => [relative(sourceRoot, file), sha256(file)]));
const mirrorMap = new Map(mirrorFiles.map((file) => [relative(mirrorRoot, file), sha256(file)]));
const sourceMissing = [...sourceMap.keys()].filter((file) => !mirrorMap.has(file));
const sourceExtras = [...mirrorMap.keys()].filter((file) => !sourceMap.has(file));
const sourceMismatches = [...sourceMap].filter(([file, digest]) => mirrorMap.has(file) && mirrorMap.get(file) !== digest).map(([file]) => file);

const brokenLinks = [];
for (const file of payload.filter((candidate) => candidate.toLowerCase().endsWith('.md'))) {
  const content = fs.readFileSync(file, 'utf8');
  for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    let target = match[1].trim().replace(/^<|>$/g, '');
    target = target.replace(/\s+['"][^'"]*['"]$/, '');
    if (!target || target.startsWith('#') || /^(?:[a-z]+:|\/\/)/i.test(target)) continue;
    const withoutFragment = target.split('#', 1)[0].split('?', 1)[0];
    if (!withoutFragment) continue;
    let decoded;
    try { decoded = decodeURIComponent(withoutFragment); } catch { decoded = withoutFragment; }
    const resolved = path.resolve(path.dirname(file), decoded);
    if (!fs.existsSync(resolved)) brokenLinks.push(`${relative(packageRoot, file)} -> ${target}`);
  }
}

const emptyFiles = payload.filter((file) => fs.statSync(file).size === 0).map((file) => relative(packageRoot, file));
const prohibitedFiles = payload.filter((file) => {
  const rel = relative(packageRoot, file).split('/');
  const name = path.basename(file).toLowerCase();
  return rel.some((part) => excludedSegments.has(part))
    || name === '.env'
    || /\.(?:sqlite3?|db|pem|p12|pfx|jks|keystore)$/i.test(name)
    || name === 'id_rsa';
}).map((file) => relative(packageRoot, file));

const result = {
  package: packageRoot,
  payloadFiles: payload.length,
  manifestEntries: entries.size,
  manifestMissing,
  manifestExtras,
  manifestMismatches,
  sourceFiles: sourceFiles.length,
  sourceMirrorFiles: mirrorFiles.length,
  sourceMissing,
  sourceExtras,
  sourceMismatches,
  brokenRelativeMarkdownLinks: brokenLinks,
  emptyFiles,
  prohibitedFiles,
};
console.log(JSON.stringify(result, null, 2));
if (manifestMissing.length || manifestExtras.length || manifestMismatches.length
  || sourceMissing.length || sourceExtras.length || sourceMismatches.length
  || brokenLinks.length || emptyFiles.length || prohibitedFiles.length) process.exitCode = 1;

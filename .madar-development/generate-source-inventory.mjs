import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverRoot = join(repo, 'madar-v2', 'server');
const moduleMounts = new Map([
  ['server/modules/auth/routes.js', ['/api/auth']],
  ['server/modules/auth/users.js', ['/api/users', '/api/auth/users']],
  ['server/modules/system/backup.js', ['/api/system']],
  ['server/modules/system/audit-routes.js', ['/api/system']],
  ['server/modules/system/rep-support-routes.js', ['/api/system']],
  ['server/modules/system/rep-release-routes.js', ['/api/system']],
  ['server/modules/clients/routes.js', ['/api/clients']],
  ['server/modules/maintenance/routes.js', ['/api/maintenance']],
  ['server/modules/workshop/routes.js', ['/api/workshop']],
  ['server/modules/warehouse/routes.js', ['/api/warehouse']],
  ['server/modules/finance/routes.js', ['/api/finance']],
  ['server/modules/employees/routes.js', ['/api/employees']],
  ['server/modules/employees/staff-routes.js', ['/api/staff']],
  ['server/modules/employees/attendance-routes.js', ['/api/attendance']],
  ['server/modules/rep/routes.js', ['/api/rep']],
  ['server/modules/supervisor/routes.js', ['/api/supervisor']],
  ['server/modules/notifications/routes.js', ['/api/notifications']],
  ['server/modules/operations/routes.js', ['/api/operations']]
]);

function walk(directory) {
  const files = [];
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) files.push(...walk(path));
    else if (item.isFile() && /\.(?:mjs|js)$/.test(item.name)) files.push(path);
  }
  return files;
}

function mountPath(prefix, route) {
  route = route.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, ':$1');
  if (route.startsWith('/api/') || route.startsWith('/download/')) return route;
  return (prefix.replace(/\/$/, '') + '/' + route.replace(/^\//, '')).replace(/\/$/, '') || '/';
}

function parseLiteralPaths(source, openParenIndex) {
  let cursor = openParenIndex + 1;
  while (/\s/.test(source[cursor] ?? '')) cursor += 1;
  const first = source[cursor];
  const quote = (value) => value === "'" || value === '"' || value === '`';
  const readString = (start) => {
    const delimiter = source[start];
    let end = start + 1;
    while (end < source.length) {
      if (source[end] === '\\') { end += 2; continue; }
      if (source[end] === delimiter) return { value: source.slice(start + 1, end), end: end + 1 };
      end += 1;
    }
    return null;
  };
  if (quote(first)) {
    const parsed = readString(cursor);
    return parsed ? [parsed.value] : [];
  }
  if (first !== '[') return [];
  const close = source.indexOf(']', cursor + 1);
  if (close < 0) return [];
  const values = [];
  for (let index = cursor + 1; index < close; index += 1) {
    if (!quote(source[index])) continue;
    const parsed = readString(index);
    if (parsed && parsed.end <= close) {
      values.push(parsed.value);
      index = parsed.end - 1;
    }
  }
  return values;
}

const declarations = [];
const routePattern = /(?<![\w.])(app|router)\.(get|post|put|patch|delete|all)\s*\(/g;
for (const file of walk(serverRoot)) {
  const content = readFileSync(file, 'utf8');
  const rel = relative(join(repo, 'madar-v2'), file).replaceAll('\\', '/');
  routePattern.lastIndex = 0;
  for (const match of content.matchAll(routePattern)) {
    const method = match[2].toUpperCase();
    const line = content.slice(0, match.index).split(/\r?\n/).length;
    const prefixes = rel === 'server/app.js' ? [''] : (moduleMounts.get(rel) ?? []);
    if (prefixes.length === 0) continue;
    for (const localPath of parseLiteralPaths(content, match.index + match[0].lastIndexOf('('))) {
      if (!localPath.startsWith('/')) continue;
      for (const prefix of prefixes) {
        declarations.push({ method, path: mountPath(prefix, localPath), source: rel + ':' + line });
      }
    }
  }
}

const uiPath = join(repo, 'madar-v2', 'client', 'src', 'App.jsx');
const uiSource = readFileSync(uiPath, 'utf8');
const uiRoutes = [...uiSource.matchAll(/<Route\s+path="([^"]+)"/g)].map((match) => {
  const line = uiSource.slice(0, match.index).split(/\r?\n/).length;
  const end = uiSource.indexOf('\n', match.index);
  const sourceLine = uiSource.slice(match.index, end < 0 ? undefined : end).trim();
  return { path: match[1], source: 'madar-v2/client/src/App.jsx:' + line, excerpt: sourceLine };
});

const legacyAppPath = join(repo, 'system', 'src', 'App.jsx');
const legacyAppSource = readFileSync(legacyAppPath, 'utf8');
const legacyUiRoutes = [...legacyAppSource.matchAll(/<Route\s+path="([^"]+)"/g)].map((match) => {
  const line = legacyAppSource.slice(0, match.index).split(/\r?\n/).length;
  return { path: match[1], source: 'system/src/App.jsx:' + line };
});
const legacyDeclarations = [];
const legacyPattern = /(?<![\w.])(api|router)\.(get|post|put|patch|delete|all)\s*\(/g;
const legacyFiles = [join(repo, 'system', 'src', 'server.js'), ...walk(join(repo, 'system', 'src', 'routes'))];
for (const file of legacyFiles) {
  if (!/\.(?:mjs|js)$/.test(file)) continue;
  const content = readFileSync(file, 'utf8');
  const rel = relative(repo, file).replaceAll('\\', '/');
  legacyPattern.lastIndex = 0;
  for (const match of content.matchAll(legacyPattern)) {
    const line = content.slice(0, match.index).split(/\r?\n/).length;
    for (const route of parseLiteralPaths(content, match.index + match[0].lastIndexOf('('))) {
      if (!route.startsWith('/')) continue;
      legacyDeclarations.push({ method: match[2].toUpperCase(), path: '/api' + route, source: rel + ':' + line });
    }
  }
}

const apiRoot = join(repo, 'madar-v2', 'api', 'cron');
const scheduledFunctions = readdirSync(apiRoot, { withFileTypes: true })
  .filter((item) => item.isFile() && item.name.endsWith('.js'))
  .map((item) => {
    const rel = 'madar-v2/api/cron/' + item.name;
    const source = readFileSync(join(apiRoot, item.name), 'utf8');
    const methods = [...source.matchAll(/req\.method\s*!==\s*'([A-Z]+)'/g)].map((match) => match[1]);
    const methodList = methods.length > 0 ? [...new Set(methods)].sort().join('/') : 'GET (index default)';
    return { method: 'GET', methods: methodList, path: '/api/cron/' + item.name.replace(/\.js$/, ''), source: rel };
  });

const indexPath = join(repo, 'MADAR-API-INDEX-2026-12-11.md');
const indexSource = readFileSync(indexPath, 'utf8');
const historicalRows = indexSource.split(/\r?\n/).flatMap((line) => {
  if (!/^\| (GET|POST|PUT|PATCH|DELETE|ALL) \|/.test(line)) return [];
  const columns = line.split('|');
  return [{ method: columns[1].trim(), path: columns[2].trim().replaceAll('`', '') }];
});
const key = (item) => item.method + ' ' + item.path;

function cloudDisposition(path) {
  if (path.startsWith('/download/')) return 'إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2';
  const domain = path.split('/')[2] ?? '';
  const map = {
    'app-version': 'إعادة بناء فحص إصدار محلي منقح؛ بلا تحديث أو كشف إعدادات',
    health: 'إعادة بناء فحص صحة محلي منقح؛ بلا اتصالات أو أسرار',
    auth: 'إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة',
    users: 'إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط',
    clients: 'إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية',
    maintenance: 'إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ',
    rep: 'إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة',
    supervisor: 'دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي',
    attendance: 'تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر',
    employees: 'إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية',
    staff: 'إعادة بناء الأدوات والعهد وسجل الموظف دون تكرار الدليل',
    finance: 'إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق',
    workshop: 'إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل',
    warehouse: 'إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة',
    notifications: 'إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي',
    operations: 'إعادة بناء تدفق أحداث محلي منقح؛ لا موصل خارجي',
    system: 'إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط'
  };
  return map[domain] ?? 'مراجعة المصدر والاعتماديات قبل إعادة بناء الوظيفة؛ لا نقل مباشر';
}

function legacyDisposition(path) {
  const domain = path.split('/')[2] ?? '';
  if (['clients', 'machines', 'areas'].includes(domain)) return 'إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها';
  if (['orders', 'maintenance', 'visits'].includes(domain)) return 'إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم';
  if (['manufacturing', 'workshop', 'quotations'].includes(domain)) return 'إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ';
  if (['materials', 'inventory', 'warehouse', 'purchases'].includes(domain)) return 'إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي';
  if (['finance', 'accounting', 'invoices', 'other-invoices', 'payroll', 'treasury', 'sales'].includes(domain)) return 'إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد';
  if (['staff', 'employees', 'workers', 'users'].includes(domain)) return 'توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي';
  if (['storage', 'files'].includes(domain)) return 'إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية';
  if (['reports', 'archive', 'analysis'].includes(domain)) return 'إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية';
  if (['auth', 'sessions'].includes(domain)) return 'إعادة بناء الهوية والجلسات والأجهزة مستقلة؛ لا نقل أسرار أو رموز';
  return 'مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي';
}

function legacyScreenDisposition(path) {
  const exact = {
    '/': 'لوحة إدارة V3 بأرقام من الدفاتر ودورات الصيانة ومؤشرات حقيقية',
    '/clients': 'دليل عميل/موقع/ماكينة موحد؛ فصل عميل الصيانة عن الورشة والبيع',
    '/maintenance': 'دورة صيانة شهرية وتوزيع يدوي وحالات معلقة',
    '/orders': 'توافق إلى قائمة دورات وأوامر الصيانة مع حفظ التاريخ',
    '/orders/:orderId': 'تفاصيل أمر وكروت وزيارات متعددة وصور وإصدارات',
    '/manufacturing': 'عروض وتصميمات واستهلاك وورشة؛ معادلات التسعير القديمة لا تنتقل',
    '/machines': 'دليل الماكينات وتاريخ الهوية والموقع والكود',
    '/inventory': 'عرض مخزون يفصل الكميات المعدودة عن خامات الورشة والبواقي',
    '/warehouse': 'مخزن الصيانة وخامات الورشة والعهد بعقود مستقلة',
    '/finance': 'فواتير ودفعات مع فصل الفاتورة عن حركة النقد',
    '/accounting': 'دفتر وخزنة ومراكز تكلفة بقيود متوازنة قابلة للعكس',
    '/staff': 'دليل موظفين موحد وأدوات/عهد/تاريخ حسب الصلاحية',
    '/archive': 'أرشيف ملفات وروابط وإصدارات وسلة حذف قابلة للمراجعة',
    '/analysis': 'تقارير مبنية على سجلات V3 المنشأة؛ لا إعادة عرض أرقام وهمية',
    '/reports': 'واجهة تقارير V3؛ مع تصدير منقح وتاريخ مصدر',
    '/settings': 'إعدادات V3 وثلاثة أدوار واعتماد جهاز وجلسات',
    '/users': 'توجيه إلى إدارة الحسابات والأدوار دون دليل منفصل',
    '/employees': 'توجيه إلى دليل الموظفين الموحد دون جدول مكرر',
    '/workers': 'توجيه حسب الدور إلى مساحة العامل أو دليل الموظفين',
    '*': 'صفحة عربية واضحة مع روابط مسموحة؛ لا تحويل صامت للرئيسية'
  };
  return exact[path] ?? 'مراجعة المسار قبل إسناده إلى شاشة V3';
}
const currentCounts = new Map();
const historicalCounts = new Map();
for (const item of declarations) currentCounts.set(key(item), (currentCounts.get(key(item)) ?? 0) + 1);
for (const item of scheduledFunctions) currentCounts.set(key(item), (currentCounts.get(key(item)) ?? 0) + 1);
for (const item of historicalRows) historicalCounts.set(key(item), (historicalCounts.get(key(item)) ?? 0) + 1);
const currentOnly = [...currentCounts].filter(([k, count]) => count > (historicalCounts.get(k) ?? 0));
const historicalOnly = [...historicalCounts].filter(([k, count]) => count > (currentCounts.get(k) ?? 0));
const domainCounts = new Map();
for (const item of declarations) {
  const domain = item.path.startsWith('/api/') ? item.path.split('/')[2] : item.path.startsWith('/download/') ? 'download' : '(root)';
  domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
}

const lines = [
  '# Local V2 route and screen inventory for MADAR V3 planning',
  '',
  'Generated read-only on 2026-12-13 from the current local worktree. It does not claim that V2 is deployed or that an endpoint is permission-correct.',
  '',
  '## UI routes',
  '',
  '| Path | Local source |',
  '|---|---|',
  ...uiRoutes.map((item) => '| `' + item.path + '` | `' + item.source + '` |'),
  '',
  'UI route count: ' + uiRoutes.length + '.',
  '',
  '## Legacy system UI routes',
  '',
  '| Path | Local source |',
  '|---|---|',
  ...legacyUiRoutes.map((item) => '| `' + item.path + '` | `' + item.source + '` |'),
  '',
  'Legacy UI route count: ' + legacyUiRoutes.length + '.',
  '',
  '## V3 disposition matrix for every legacy system screen',
  '',
  '| Legacy path | V3 destination/decision | Local source |',
  '|---|---|---|',
  ...legacyUiRoutes.map((item) => '| `' + item.path + '` | ' + legacyScreenDisposition(item.path) + ' | `' + item.source + '` |'),
  '',
  '## API registrations by mounted domain',
  '',
  '| Domain | Static registration count |',
  '|---|---:|',
  ...[...domainCounts].sort(([a], [b]) => a.localeCompare(b)).map(([domain, count]) => '| `' + (domain === 'download' ? '/download' : '/api/' + domain) + '` | ' + count + ' |'),
  '| Total server registrations | ' + declarations.length + ' |',
  '| Scheduled cron functions | ' + scheduledFunctions.length + ' |',
  '| Total current static paths/functions | ' + (declarations.length + scheduledFunctions.length) + ' |',
  '| Legacy system API declarations | ' + legacyDeclarations.length + ' |',
  '',
  'The current worktree has ' + declarations.length + ' mounted Express path entries and ' + scheduledFunctions.length + ' Vercel cron functions. The historical index MADAR-API-INDEX-2026-12-11.md lists ' + historicalRows.length + ' rows. Comparing GET path keys with cron filenames found ' + currentOnly.length + ' current-only keys and ' + historicalOnly.length + ' historical-only keys.',
  '',
  '## Current API registrations',
  '',
  '| Method | Mounted path | Local source |',
  '|---|---|---|',
  ...declarations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.source.localeCompare(b.source)).map((item) => '| ' + item.method + ' | `' + item.path + '` | `' + item.source + '` |'),
  '',
  '## V3 disposition matrix for every current cloud registration',
  '',
  'The disposition is a design direction from MADAR-V3-MASTER-PLAN.md §§03–10, not proof that the V2 handler is safe, deployed, or compatible.',
  '',
  '| Method | Mounted path | V3 disposition | Local source |',
  '|---|---|---|---|',
  ...declarations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.source.localeCompare(b.source)).map((item) => '| ' + item.method + ' | `' + item.path + '` | ' + cloudDisposition(item.path) + ' | `' + item.source + '` |'),
  ...scheduledFunctions.map((item) => '| ' + item.methods + ' | `' + item.path + '` | لا تشغيل تلقائي؛ محاكاة حدث اختبار محلي مع سجل تدقيق | `' + item.source + '` |'),
  '',
  '## Scheduled functions (source only; no job was run)',
  '',
  '| Accepted methods | Function path | Local source |',
  '|---|---|---|',
  ...scheduledFunctions.map((item) => '| ' + item.methods + ' | `' + item.path + '` | `' + item.source + '` |'),
  '',
  '## Legacy system API declarations',
  '',
  '| Method | Mounted path | Local source |',
  '|---|---|---|',
  ...legacyDeclarations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.source.localeCompare(b.source)).map((item) => '| ' + item.method + ' | `' + item.path + '` | `' + item.source + '` |'),
  '',
  '## V3 disposition matrix for every legacy system API registration',
  '',
  'Legacy registrations are read-only source evidence. Dispositions preserve function/history, not implementation or data-copy authorization.',
  '',
  '| Method | Mounted path | V3 disposition | Local source |',
  '|---|---|---|---|',
  ...legacyDeclarations.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.source.localeCompare(b.source)).map((item) => '| ' + item.method + ' | `' + item.path + '` | ' + legacyDisposition(item.path) + ' | `' + item.source + '` |'),
  '',
  '## Current-only registrations vs 2026-12-11 index',
  '',
  ...currentOnly.map(([entry, count]) => '- ' + entry + ' (current count ' + count + ')'),
  ...(currentOnly.length === 0 ? ['- None.'] : []),
  '',
  '## Historical-only registrations vs current source scan',
  '',
  ...historicalOnly.map(([entry, count]) => '- ' + entry + ' (historical count ' + count + ')'),
  ...(historicalOnly.length === 0 ? ['- None.'] : []),
  '',
  '## Audit limits',
  '',
  '- Module prefixes were read from the local server/app.js mounts; direct route declarations and static literal paths were scanned from source.',
  '- This scan expands literal route arrays and known Express mount points; it does not expand generated routes, dynamic middleware, cron schedule timing, database functions, or authorization helpers.',
  '- The legacy system API scan covers local literal registrations on the /api router and its route helpers; dynamically generated paths may not appear.',
  '- The old index is an audit artifact, not evidence of V3 completion. Current local route differences must be reviewed before any compatibility adapter is selected.',
  '- Do not execute migration, build, deploy, or server scripts from MADAR V2 during this inventory.'
];

const outputPath = join(dirname(fileURLToPath(import.meta.url)), 'SOURCE-INVENTORY-LOCAL.md');
writeFileSync(outputPath, lines.join('\n') + '\n', 'utf8');
process.stdout.write('Wrote ' + outputPath + '\n');
process.stdout.write('Cloud UI routes: ' + uiRoutes.length + '; legacy UI routes: ' + legacyUiRoutes.length + '; cloud Express paths: ' + declarations.length + '; cron files: ' + scheduledFunctions.length + '; legacy API declarations: ' + legacyDeclarations.length + '; historical index rows: ' + historicalRows.length + '\n');
process.stdout.write('Route keys differing from historical index: current-only ' + currentOnly.length + ', historical-only ' + historicalOnly.length + '\n');

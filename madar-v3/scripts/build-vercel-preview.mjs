import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = resolve(root, 'apps/web');
const output = resolve(root, '.artifacts/vercel-preview');

await rm(output, { recursive: true, force: true });
await mkdir(resolve(output, 'assets'), { recursive: true });
for (const file of ['index.html', 'assets/app.css', 'assets/app.mjs', 'assets/gps-track-presentation.mjs']) {
  await copyFile(resolve(web, file), resolve(output, file));
}

const htmlPath = resolve(output, 'index.html');
const html = await readFile(htmlPath, 'utf8');
const previewBanner = `
    <aside id="preview-banner" role="status" dir="rtl">
      <strong>معاينة MADAR V3</strong>
      <span>واجهة عرض ببيانات صناعية فقط — لا يوجد خادم أو قاعدة بيانات، وأي إرسال تجريبي لا يُحفظ.</span>
    </aside>
    <style>
      #preview-banner{position:fixed;z-index:99999;inset:0 0 auto;min-height:44px;box-sizing:border-box;
        display:flex;align-items:center;justify-content:center;gap:10px;padding:8px 16px;
        color:#fff;background:#8b2f19;border-bottom:2px solid #f0b45c;font:600 14px/1.5 system-ui,sans-serif;text-align:center}
      #preview-banner strong{white-space:nowrap}
      body{padding-top:48px!important}
      @media(max-width:600px){#preview-banner{font-size:12px;gap:6px;flex-wrap:wrap;padding:5px 8px}body{padding-top:58px!important}}
    </style>
    <script type="module" src="/assets/preview-shim.mjs"></script>`;
const updatedHtml = html.replace('    <script type="module" src="/assets/app.mjs"></script>', previewBanner + '\n    <script type="module" src="/assets/app.mjs"></script>');
if (updatedHtml === html) throw new Error('Could not insert the preview-only banner and shim.');
await writeFile(htmlPath, updatedHtml);

await writeFile(resolve(output, 'README.txt'), [
  'MADAR V3 static preview',
  'This deployment contains only the web UI and synthetic responses from preview-shim.mjs.',
  'There is no API server, database, real account, customer record, or persistence.',
  'Every write request is acknowledged as a simulation and discarded.',
  ''
].join('\n'));
console.log(`Built isolated static preview at ${output}`);

const previewShim = String.raw`const permissions = [
  'directory.manage','finance.manage','maintenance.manage','payroll.manage','workshop.production',
  'users.manage','conflicts.manage','approvals.manage','diagnostics.read','diagnostics.manage',
  'devices.manage','audit.read'
];
const now = '2026-12-16T10:00:00.000Z';
const client = { id:'demo-client', clientCode:'CIB-DEMO', code:'CIB-DEMO', name:'عميل تجريبي', nameAr:'عميل تجريبي', status:'active', version:1 };
const area = { id:'demo-area', clientId:client.id, clientCode:client.clientCode, clientName:client.name, name:'القاهرة التجريبية', status:'active', version:1 };
const site = { id:'demo-site', clientId:client.id, clientCode:client.clientCode, clientName:client.name, areaId:area.id, areaName:area.name, name:'الموقع الرئيسي', address:'عنوان صناعي للعرض', latitude:30.0444, longitude:31.2357 };
const machine = { id:'demo-machine', clientId:client.id, clientCode:client.clientCode, clientName:client.name, areaId:area.id, areaName:area.name, siteId:site.id, siteName:site.name, code:'DEMO-001', nameAr:'ماكينة تجريبية', status:'active', version:1 };
const invoice = { id:'demo-invoice', client_id:client.id, client_name:client.name, document_number:'INV-DEMO-001', status:'partially_paid', total_piasters:125000, paid_piasters:50000, remaining_piasters:75000, due_date:'2026-12-20', issued_at:now, created_at:now, items:[{description:'خدمة تجريبية',quantity:'1',unit_price_piasters:125000}] };
const employee = { id:'demo-employee', employee_id:'demo-employee', employee_code:'EMP-001', code:'EMP-001', full_name:'موظف تجريبي', name:'موظف تجريبي', employeeName:'موظف تجريبي', departmentName:'التشغيل', status:'active' };
const release = { id:'demo-release', appCode:'web', versionCode:30100, versionName:'3.1.0-demo', sourceRevision:'synthetic-preview', sourceTreeDirty:false, artifactSha256:'a'.repeat(64), signerCertificateSha256:null, status:'draft', createdAt:now, targets:[{platform:'web',schemaVersion:1,minimumVersionCode:null,maximumVersionCode:null,optionalUpdate:true}] };
const report = {
  reportVersionId:'demo-report-v1', version:1, reportKind:'pdf', status:'draft', month:'2026-12', createdAt:now,
  snapshot:{pdfSnapshot:{client:{name:client.name},month:'2026-12',counts:{areas:1,cards:1,visits:1,photos:1},areas:[{areaName:area.name,cards:[{machineCode:machine.code,machineName:machine.nameAr,visits:[{outcome:'completed',publicReason:'فحص وصيانة تجريبية'}],photos:[]}]}],internalNotes:[]}}
};
const reportCandidate = {
  client:{id:client.id,name:client.name,code:client.clientCode},
  cards:[{cardId:'demo-card',machineCode:machine.code,machineName:machine.nameAr,areaName:area.name,
    visits:[{visitId:'demo-visit',startedAt:now}],photos:[{fileId:'demo-photo',sourceType:'rep_visit',sourceId:'demo-visit',role:'before',displayName:'صورة تجريبية.jpg',byteSize:24000}],
    reasons:[{reasonVersionId:'demo-reason',sourceVisitId:'demo-visit',label:'فحص صناعي'}],
    actions:[{actionTypeId:'demo-action',sourceVisitId:'demo-visit',label:'تنظيف تجريبي'}],internalNotes:[]}]
};
const user = { id:'demo-user', login:'demo', employeeName:'', employeeCode:'', roleLabel:['أدمن'], assignments:[{role:'admin',appCode:'web'}], apps:['web'], status:'active', lastLoginAt:now, version:1 };
const device = { id:'demo-device', userLogin:'demo', appCode:'web', platform:'web', status:'approved', registeredAt:now, version:1 };
const gpsSession = { dutySessionId:'demo-duty', employee:{id:employee.id,code:employee.code,name:employee.name}, trackingState:'points_available', startedAt:now, endedAt:'2026-12-16T12:30:00.000Z',
  estimatedDistanceMeters:820, points:[{latitude:30.0444,longitude:31.2357,observedAt:now},{latitude:30.0452,longitude:31.2371,observedAt:'2026-12-16T10:20:00.000Z'},{latitude:30.0500,longitude:31.2410,observedAt:'2026-12-16T10:50:00.000Z'}], gaps:[] };
const stock = { warehouseKind:'maintenance_stock',warehouseCode:'MAIN',warehouseName:'المخزن الرئيسي',materialId:'demo-material',materialCode:'MAT-01',materialName:'خامة تجريبية',quantity:'24',unit:'قطعة',valuePiasters:'360000' };
const emptyPage = (key) => ({[key]:[],hasMore:false,nextCursor:null});
const json = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8'}});
const binary = (type) => new Response(new Uint8Array([37,80,68,70,45,49,46,52,10,37,83,89,78,84,72,69,84,73,67,10]),{headers:{'content-type':type}});
function route(url,method='GET') {
  const path=url.pathname, q=url.searchParams;
  if(path==='/api/v3/health') return json({status:'ok'});
  if(path==='/api/v3/setup/status') return json({setupRequired:false});
  if(path==='/api/v3/auth/sessions'&&method==='POST') return json({status:'authenticated',accessToken:'synthetic-preview-token'});
  if(path==='/api/v3/auth/me') return json({profile:{userId:user.id,login:'demo',role:'admin',permissionCodes:permissions}});
  if(path==='/api/v3/auth/logout') return json({status:'ok'});
  if(path==='/api/v3/maintenance/directory') {
    const lists={clients:[client],areas:[area],sites:[site],machines:[machine]};
    return json({items:lists[q.get('entity')]||[],hasMore:false,nextCursor:null});
  }
  if(path.startsWith('/api/v3/maintenance/machines/')) return json({events:[],hasMore:false,nextCursor:null});
  if(path==='/api/v3/maintenance/reports/clients') return json({clients:[{id:client.id,code:client.clientCode,name:client.name}]});
  if(path==='/api/v3/maintenance/reports/candidates') return json(reportCandidate);
  if(path==='/api/v3/maintenance/reports/photo-preview') return new Response(new Blob([new Uint8Array([137,80,78,71,13,10,26,10])],{type:'image/png'}),{headers:{'content-type':'image/png'}});
  if(path==='/api/v3/maintenance/reports'&&method==='GET') return json({reports:[report]});
  if(path==='/api/v3/maintenance/reports'&&method==='POST') return json(report);
  if(path==='/api/v3/maintenance/reports/demo-report-v1') return json(report);
  if(path.includes('/maintenance/reports/')&&path.endsWith('/export')) return binary(q.get('format')==='pdf'?'application/pdf':'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  if(path==='/api/v3/admin/gps/duty-sessions') return json({serviceDate:q.get('serviceDate')||'2026-12-16',sessions:[gpsSession]});
  if(path==='/api/v3/admin/gps/routes/propose') return json({dutySessionId:'demo-duty',routeMethod:'nearest_site_by_haversine',stops:[{siteName:site.name,machines:[{machineCode:machine.code}]}],unplaced:[]});
  if(path==='/api/v3/admin/users'||path==='/api/v3/admin/users/') return json({users:[user],hasMore:false,nextCursor:null});
  if(path==='/api/v3/admin/devices') return json({devices:[device],hasMore:false,nextCursor:null});
  if(path==='/api/v3/admin/employees/options') return json({employees:[{id:employee.id,employeeCode:employee.code,fullName:employee.name,departmentName:employee.departmentName}]});
  if(path==='/api/v3/admin/conflicts') return json(emptyPage('conflicts'));
  if(path==='/api/v3/admin/approvals') return json(emptyPage('approvals'));
  if(path==='/api/v3/admin/diagnostics') return json(emptyPage('diagnostics'));
  if(path==='/api/v3/admin/releases'||path==='/api/v3/admin/releases/') return json({releases:[release],hasMore:false,nextCursor:null});
  if(path==='/api/v3/admin/audit') return json({events:[{action:'preview.synthetic',entityType:'release',entityId:release.id,actorId:user.id,occurredAt:now,before:null,after:{status:'draft'}}],hasMore:false,nextCursor:null});
  if(path==='/api/v3/admin/health-center') return json({checks:[{label:'واجهة المعاينة',status:'synthetic',detail:'لا يوجد اتصال بخادم أو قاعدة بيانات.'}]});
  if(path==='/api/v3/admin/emergency/status') return json({status:'inactive',active:false});
  if(path==='/api/v3/admin/files/unlinked') return json({files:[]});
  if(path==='/api/v3/admin/files/pending-scan') return json({files:[]});
  if(path==='/api/v3/inventory/overview') return json({
    stockBalances:[stock],lastActualPrices:[],lastReferencePrices:[],workshopMaterialPurchases:[],
    custodyAccounts:[],custodyMaterials:[],custodySettlements:[],offcuts:[],offcutCutConfirmations:[],
    recentStockMovements:[],recentCustodyMovements:[],
    references:{truncated:{},materials:[{id:'demo-material',code:'MAT-01',name:'خامة تجريبية',unit:'قطعة'}],
      warehouses:[{id:'demo-warehouse',code:'MAIN',name:'المخزن الرئيسي',kind:'maintenance_stock'}],employees:[employee],
      maintenanceOrders:[],workshopOrders:[],costCenters:[]},
    truncated:{}
  });
  if(path==='/api/v3/inventory/offcuts') return json({candidates:[]});
  if(path==='/api/v3/dashboard/overview') return json({operations:{clients:1,areas:1,machines:1,active_cycles:1,open_cards:1,completed_visits:4,wk_queued:2,wk_in_progress:1,wk_ready:1,wk_delivered:8,pending_conflicts:0,pending_approvals:0},
    finance:{invoiceCount:1,invoiceTotalPiasters:125000,treasuryInPiasters:50000,treasuryOutPiasters:10000,treasuryNetPiasters:40000}});
  if(path==='/api/v3/sales/invoices'||path==='/api/v3/sales/invoices/') return json({invoices:[invoice]});
  if(path==='/api/v3/sales/clients') return json({clients:[{id:client.id,code:client.clientCode,name:client.name}]});
  if(path==='/api/v3/sales/overdue') return json({invoices:[{clientId:client.id,clientName:client.name,documentNumber:invoice.document_number,dueDate:invoice.due_date,totalPiasters:invoice.total_piasters,remainingPiasters:invoice.remaining_piasters}]});
  if(path==='/api/v3/sales/quotations') return json({quotations:[{id:'demo-quote',display_number:'QT-DEMO-001',displayNumber:'QT-DEMO-001',client_name:client.name,status:'draft',version:1,description:'عرض تجريبي',created_at:now,total_piasters:250000}]});
  if(path==='/api/v3/sales/invoices/demo-invoice/versions') return json({versions:[{version:1,createdAt:now,documentNumber:invoice.document_number,status:'current'}]});
  if(path==='/api/v3/sales/invoices/demo-invoice/document') return json({invoice,items:invoice.items,entityVersion:1});
  if(path==='/api/v3/sales/invoices/demo-invoice/pdf'||path.endsWith('/statement/pdf')) return binary('application/pdf');
  if(path==='/api/v3/sales/invoices/demo-invoice/resend') return json({documentNumber:invoice.document_number});
  if(path==='/api/v3/treasury/overview') return json({totals:{totalInPiasters:50000,totalOutPiasters:10000,netPiasters:40000,totalEntries:1},entries:[{direction:'in',kind:'receipt',amount_piasters:50000,status:'posted',occurred_at:now}]});
  if(path==='/api/v3/finance/profitability') return json({
    profitAndLoss:{revenuePiasters:125000,expensePiasters:50000,netProfitPiasters:75000,profitMarginPercent:60,markupOnCostPercent:150},
    treasury:{inflowPiasters:50000,outflowPiasters:10000,netMovementPiasters:40000},
    receivables:{invoicedPiasters:125000,allocatedPiasters:50000,remainingPiasters:75000,customerCreditPiasters:0},
    costCenters:[{name:'التشغيل',revenuePiasters:125000,expensePiasters:50000,allocatedAdminPiasters:5000,profitBeforeAdminPiasters:75000,profitAfterAdminPiasters:70000,profitMarginPercent:60,profitMarginAfterAdminPercent:56}],
    orderProfitability:[{displayNumber:'WO-DEMO-001',status:'in_progress',revenuePiasters:125000,directCostPiasters:50000,directProfitPiasters:75000,profitMarginPercent:60}]
  });
  if(path==='/api/v3/workshop/orders/admin') return json({orders:[{id:'demo-order',display_number:'WO-DEMO-001',accepted_scope:{itemDescription:'تصنيع تجريبي',quantity:'1'},employee_name:employee.name,status:'in_progress',version:1}]});
  if(path==='/api/v3/workshop/extra-costs') return json({extraCosts:[]});
  if(path==='/api/v3/payroll/overview') return json({runs:[{id:'demo-run',month:'2026-12',status:'draft',employee_count:1,total_net_piasters:500000}],advances:[{id:'demo-advance',employee_code:employee.code,employee_name:employee.name,amount_piasters:25000,status:'open',issue_date:'2026-12-01'}],employees:[employee]});
  if(path==='/api/v3/payroll/cost-centers') return json({month:'2026-12',costCenters:[{code:'OPS',name:'التشغيل',employeeCount:1,basicPiasters:500000,additionsPiasters:0,deductionsPiasters:0,advancePiasters:0,netPiasters:450000}]});
  if(path.startsWith('/api/v3/payroll/runs/demo-run/report')) return json({run:{id:'demo-run',month:'2026-12',status:'draft',statusLabel:'مسودة'},lines:[{id:'demo-line',employeeId:employee.id,employeeCode:employee.code,employeeName:employee.name,departmentName:employee.departmentName,costCenterName:'التشغيل',basicPiasters:500000,additionsPiasters:0,deductionsPiasters:0,advancePiasters:0,netPiasters:450000,paidPiasters:0,settledPiasters:0,remainingPiasters:450000}]});
  if(path==='/api/v3/payroll/employees/demo-employee/file') return json({employee:{id:employee.id,fullName:employee.name,code:employee.code,departmentName:employee.departmentName,costCenterName:'التشغيل',costCenterCode:'OPS',startDate:'2024-01-01'},salaryHistory:[],adjustments:[],payrollLines:[],settlements:[],advances:[]});
  if(path==='/api/v3/payroll/cost-centers/'||path.startsWith('/api/v3/payroll/cost-centers/')) return binary(path.endsWith('xlsx')?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'application/pdf');
  if(path.startsWith('/api/v3/payroll/')&&path.endsWith('/pdf')) return binary('application/pdf');
  if(path.startsWith('/api/v3/payroll/')&&path.endsWith('/xlsx')) return binary('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  if(path==='/api/v3/pricing/calculate') return json({pricingCostPiasters:'10000',actualCostPiasters:'8000',proposedPricePiasters:'30000',profitAgainstActualCostPiasters:'22000'});
  if(path==='/api/v3/pricing/packaging-estimate') return json({totalPiasters:'5000',rolls:[]});
  if(path==='/api/v3/pricing/quotes') return json({quotationId:'demo-quote',displayNumber:'QT-DEMO-002',version:1,calculation:{finalPricePiasters:'30000',actualCostPiasters:'10000'}});
  if(path.startsWith('/api/v3/pricing/quotes/')) return json({changedMaterials:[],impactPiasters:'0'});
  if(path==='/api/v3/sync/push') return json({results:[{response:{status:'applied'}}]});
  if(path.startsWith('/api/v3/files/links')) return json({links:[]});
  if(path==='/api/v3/files/downloads') return json({transferId:'demo-transfer'});
  if(path.includes('/chunks')) return new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'application/octet-stream'}});
  if(path==='/api/v3/files/transfers') return json({transferId:'demo-transfer',completedBytes:0});
  if(path.includes('/files/transfers/')&&path.endsWith('/complete')) return json({fileId:'demo-file'});
  if(path.endsWith('/links')&&method==='POST') return json({id:'demo-link'});
  if(path.startsWith('/api/v3/')) return json({});
  return null;
}
const nativeFetch=window.fetch.bind(window);
window.fetch=async (input,init={})=>{
  const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url,location.href);
  if(url.pathname.startsWith('/api/v3/')) {
    const response=route(url,(init.method||'GET').toUpperCase());
    if(response) return response;
    return json({error:{code:'synthetic_route_not_found',message:'مسار غير متاح في بيانات المعاينة.'}},404);
  }
  return nativeFetch(input,init);
};
const loginAutomation=new MutationObserver(()=>{
  const form=document.querySelector('#login-form');
  if(!form||form.dataset.previewAutofill) return;
  form.dataset.previewAutofill='true';
  const login=form.querySelector('#login'), password=form.querySelector('#password');
  login.value='demo'; password.value='demo-preview-only';
  const note=document.createElement('p');
  note.className='login-tip'; note.textContent='دخول تجريبي تلقائي — هذه بيانات صناعية ولا تُرسل إلى خادم.';
  form.querySelector('button[type="submit"]')?.before(note);
  queueMicrotask(()=>form.requestSubmit());
});
loginAutomation.observe(document.documentElement,{childList:true,subtree:true});
`;
await writeFile(resolve(output, 'assets/preview-shim.mjs'), previewShim);

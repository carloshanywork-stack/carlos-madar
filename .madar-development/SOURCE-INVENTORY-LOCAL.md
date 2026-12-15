# Local V2 route and screen inventory for MADAR V3 planning

Generated read-only on 2026-12-13 from the current local worktree. It does not claim that V2 is deployed or that an endpoint is permission-correct.

## UI routes

| Path | Local source |
|---|---|
| `/` | `madar-v2/client/src/App.jsx:74` |
| `/clients` | `madar-v2/client/src/App.jsx:75` |
| `/maintenance` | `madar-v2/client/src/App.jsx:76` |
| `/maintenance/:id` | `madar-v2/client/src/App.jsx:77` |
| `/supervisor` | `madar-v2/client/src/App.jsx:78` |
| `/attendance` | `madar-v2/client/src/App.jsx:79` |
| `/workshop` | `madar-v2/client/src/App.jsx:80` |
| `/workshop/procurement` | `madar-v2/client/src/App.jsx:81` |
| `/workshop/:id` | `madar-v2/client/src/App.jsx:82` |
| `/my-workshop` | `madar-v2/client/src/App.jsx:83` |
| `/warehouse` | `madar-v2/client/src/App.jsx:84` |
| `/finance` | `madar-v2/client/src/App.jsx:85` |
| `/accounting` | `madar-v2/client/src/App.jsx:86` |
| `/staff` | `madar-v2/client/src/App.jsx:90` |
| `/rep-support` | `madar-v2/client/src/App.jsx:91` |
| `/archive` | `madar-v2/client/src/App.jsx:92` |
| `/settings` | `madar-v2/client/src/App.jsx:93` |
| `*` | `madar-v2/client/src/App.jsx:94` |

UI route count: 18.

## Legacy system UI routes

| Path | Local source |
|---|---|
| `/` | `system/src/App.jsx:358` |
| `/clients` | `system/src/App.jsx:360` |
| `/maintenance` | `system/src/App.jsx:361` |
| `/orders` | `system/src/App.jsx:362` |
| `/orders/:orderId` | `system/src/App.jsx:363` |
| `/manufacturing` | `system/src/App.jsx:364` |
| `/machines` | `system/src/App.jsx:365` |
| `/inventory` | `system/src/App.jsx:366` |
| `/warehouse` | `system/src/App.jsx:367` |
| `/finance` | `system/src/App.jsx:368` |
| `/accounting` | `system/src/App.jsx:369` |
| `/staff` | `system/src/App.jsx:370` |
| `/archive` | `system/src/App.jsx:371` |
| `/analysis` | `system/src/App.jsx:379` |
| `/reports` | `system/src/App.jsx:380` |
| `/settings` | `system/src/App.jsx:381` |
| `/users` | `system/src/App.jsx:382` |
| `/employees` | `system/src/App.jsx:383` |
| `/workers` | `system/src/App.jsx:384` |
| `*` | `system/src/App.jsx:385` |

Legacy UI route count: 20.

## V3 disposition matrix for every legacy system screen

| Legacy path | V3 destination/decision | Local source |
|---|---|---|
| `/` | لوحة إدارة V3 بأرقام من الدفاتر ودورات الصيانة ومؤشرات حقيقية | `system/src/App.jsx:358` |
| `/clients` | دليل عميل/موقع/ماكينة موحد؛ فصل عميل الصيانة عن الورشة والبيع | `system/src/App.jsx:360` |
| `/maintenance` | دورة صيانة شهرية وتوزيع يدوي وحالات معلقة | `system/src/App.jsx:361` |
| `/orders` | توافق إلى قائمة دورات وأوامر الصيانة مع حفظ التاريخ | `system/src/App.jsx:362` |
| `/orders/:orderId` | تفاصيل أمر وكروت وزيارات متعددة وصور وإصدارات | `system/src/App.jsx:363` |
| `/manufacturing` | عروض وتصميمات واستهلاك وورشة؛ معادلات التسعير القديمة لا تنتقل | `system/src/App.jsx:364` |
| `/machines` | دليل الماكينات وتاريخ الهوية والموقع والكود | `system/src/App.jsx:365` |
| `/inventory` | عرض مخزون يفصل الكميات المعدودة عن خامات الورشة والبواقي | `system/src/App.jsx:366` |
| `/warehouse` | مخزن الصيانة وخامات الورشة والعهد بعقود مستقلة | `system/src/App.jsx:367` |
| `/finance` | فواتير ودفعات مع فصل الفاتورة عن حركة النقد | `system/src/App.jsx:368` |
| `/accounting` | دفتر وخزنة ومراكز تكلفة بقيود متوازنة قابلة للعكس | `system/src/App.jsx:369` |
| `/staff` | دليل موظفين موحد وأدوات/عهد/تاريخ حسب الصلاحية | `system/src/App.jsx:370` |
| `/archive` | أرشيف ملفات وروابط وإصدارات وسلة حذف قابلة للمراجعة | `system/src/App.jsx:371` |
| `/analysis` | تقارير مبنية على سجلات V3 المنشأة؛ لا إعادة عرض أرقام وهمية | `system/src/App.jsx:379` |
| `/reports` | واجهة تقارير V3؛ مع تصدير منقح وتاريخ مصدر | `system/src/App.jsx:380` |
| `/settings` | إعدادات V3 وثلاثة أدوار واعتماد جهاز وجلسات | `system/src/App.jsx:381` |
| `/users` | توجيه إلى إدارة الحسابات والأدوار دون دليل منفصل | `system/src/App.jsx:382` |
| `/employees` | توجيه إلى دليل الموظفين الموحد دون جدول مكرر | `system/src/App.jsx:383` |
| `/workers` | توجيه حسب الدور إلى مساحة العامل أو دليل الموظفين | `system/src/App.jsx:384` |
| `*` | صفحة عربية واضحة مع روابط مسموحة؛ لا تحويل صامت للرئيسية | `system/src/App.jsx:385` |

## API registrations by mounted domain

| Domain | Static registration count |
|---|---:|
| `/api/app-version` | 1 |
| `/api/attendance` | 10 |
| `/api/auth` | 9 |
| `/api/clients` | 8 |
| `/download` | 10 |
| `/api/employees` | 20 |
| `/api/finance` | 36 |
| `/api/health` | 1 |
| `/api/maintenance` | 93 |
| `/api/notifications` | 7 |
| `/api/operations` | 1 |
| `/api/rep` | 37 |
| `/api/staff` | 3 |
| `/api/supervisor` | 16 |
| `/api/system` | 27 |
| `/api/users` | 5 |
| `/api/warehouse` | 22 |
| `/api/workshop` | 62 |
| Total server registrations | 368 |
| Scheduled cron functions | 3 |
| Total current static paths/functions | 371 |
| Legacy system API declarations | 154 |

The current worktree has 368 mounted Express path entries and 3 Vercel cron functions. The historical index MADAR-API-INDEX-2026-12-11.md lists 360 rows. Comparing GET path keys with cron filenames found 11 current-only keys and 0 historical-only keys.

## Current API registrations

| Method | Mounted path | Local source |
|---|---|---|
| GET | `/api/app-version` | `server/app.js:204` |
| POST | `/api/attendance/:id/approve-overtime` | `server/modules/employees/attendance-routes.js:180` |
| POST | `/api/attendance/:id/reject-overtime` | `server/modules/employees/attendance-routes.js:188` |
| POST | `/api/attendance/cancel` | `server/modules/employees/attendance-routes.js:160` |
| POST | `/api/attendance/clock-out` | `server/modules/employees/attendance-routes.js:131` |
| POST | `/api/attendance/mark` | `server/modules/employees/attendance-routes.js:116` |
| GET | `/api/attendance/overtime-requests` | `server/modules/employees/attendance-routes.js:49` |
| POST | `/api/attendance/overtime-requests/:id/approve` | `server/modules/employees/attendance-routes.js:58` |
| POST | `/api/attendance/overtime-requests/:id/reject` | `server/modules/employees/attendance-routes.js:77` |
| GET | `/api/attendance/pending-overtime` | `server/modules/employees/attendance-routes.js:44` |
| GET | `/api/attendance/today` | `server/modules/employees/attendance-routes.js:96` |
| POST | `/api/auth/login` | `server/modules/auth/routes.js:71` |
| POST | `/api/auth/logout` | `server/modules/auth/routes.js:96` |
| POST | `/api/auth/setup` | `server/modules/auth/routes.js:63` |
| GET | `/api/auth/status` | `server/modules/auth/routes.js:41` |
| GET | `/api/auth/users` | `server/modules/auth/users.js:104` |
| POST | `/api/auth/users` | `server/modules/auth/users.js:118` |
| DELETE | `/api/auth/users/:id` | `server/modules/auth/users.js:306` |
| PATCH | `/api/auth/users/:id` | `server/modules/auth/users.js:303` |
| PUT | `/api/auth/users/:id` | `server/modules/auth/users.js:304` |
| GET | `/api/clients` | `server/modules/clients/routes.js:38` |
| POST | `/api/clients` | `server/modules/clients/routes.js:47` |
| DELETE | `/api/clients/:id` | `server/modules/clients/routes.js:61` |
| GET | `/api/clients/:id` | `server/modules/clients/routes.js:100` |
| PUT | `/api/clients/:id` | `server/modules/clients/routes.js:54` |
| GET | `/api/clients/:id/logo` | `server/modules/clients/routes.js:68` |
| POST | `/api/clients/:id/logo` | `server/modules/clients/routes.js:89` |
| GET | `/api/clients/:id/statement` | `server/modules/clients/routes.js:96` |
| GET | `/api/employees` | `server/modules/employees/routes.js:53` |
| POST | `/api/employees` | `server/modules/employees/routes.js:73` |
| DELETE | `/api/employees/:id` | `server/modules/employees/routes.js:85` |
| PATCH | `/api/employees/:id` | `server/modules/employees/routes.js:79` |
| POST | `/api/employees/:id/advances` | `server/modules/employees/routes.js:168` |
| POST | `/api/employees/:id/attendance/revoke` | `server/modules/employees/routes.js:139` |
| POST | `/api/employees/:id/payroll-adjustments` | `server/modules/employees/routes.js:175` |
| GET | `/api/employees/:id/tools` | `server/modules/employees/routes.js:183` |
| POST | `/api/employees/:id/tools` | `server/modules/employees/routes.js:186` |
| GET | `/api/employees/attendance` | `server/modules/employees/routes.js:92` |
| POST | `/api/employees/attendance` | `server/modules/employees/routes.js:131` |
| GET | `/api/employees/attendance/export-monthly` | `server/modules/employees/routes.js:121` |
| POST | `/api/employees/attendance/mark-all-present` | `server/modules/employees/routes.js:114` |
| GET | `/api/employees/attendance/monthly` | `server/modules/employees/routes.js:95` |
| POST | `/api/employees/attendance/monthly` | `server/modules/employees/routes.js:107` |
| GET | `/api/employees/payroll` | `server/modules/employees/routes.js:156` |
| POST | `/api/employees/payroll/disburse` | `server/modules/employees/routes.js:162` |
| POST | `/api/employees/payroll/finalize` | `server/modules/employees/routes.js:159` |
| POST | `/api/employees/payroll/reconcile` | `server/modules/employees/routes.js:165` |
| POST | `/api/employees/tools/:toolId/return` | `server/modules/employees/routes.js:192` |
| GET | `/api/finance/accounting-periods` | `server/modules/finance/routes.js:222` |
| POST | `/api/finance/accounting-periods/:yearMonth/close` | `server/modules/finance/routes.js:234` |
| GET | `/api/finance/accounting-periods/:yearMonth/events` | `server/modules/finance/routes.js:226` |
| POST | `/api/finance/accounting-periods/:yearMonth/reopen` | `server/modules/finance/routes.js:243` |
| GET | `/api/finance/business-targets` | `server/modules/finance/routes.js:86` |
| POST | `/api/finance/business-targets` | `server/modules/finance/routes.js:98` |
| GET | `/api/finance/invoices` | `server/modules/finance/routes.js:152` |
| GET | `/api/finance/invoices/:id` | `server/modules/finance/routes.js:156` |
| POST | `/api/finance/invoices/:id/charges` | `server/modules/finance/routes.js:164` |
| PATCH | `/api/finance/invoices/:id/due-date` | `server/modules/finance/routes.js:176` |
| PUT | `/api/finance/invoices/:id/installments` | `server/modules/finance/routes.js:170` |
| POST | `/api/finance/invoices/:id/payment` | `server/modules/finance/routes.js:214` |
| POST | `/api/finance/invoices/:id/receipt` | `server/modules/finance/routes.js:208` |
| GET | `/api/finance/invoices/:id/versions` | `server/modules/finance/routes.js:160` |
| POST | `/api/finance/invoices/purchase` | `server/modules/finance/routes.js:196` |
| POST | `/api/finance/invoices/purchase/matched` | `server/modules/finance/routes.js:202` |
| GET | `/api/finance/ledger/configuration` | `server/modules/finance/routes.js:280` |
| PUT | `/api/finance/ledger/configuration/enabled` | `server/modules/finance/routes.js:292` |
| PUT | `/api/finance/ledger/configuration/mappings` | `server/modules/finance/routes.js:286` |
| GET | `/api/finance/ledger/entries` | `server/modules/finance/routes.js:252` |
| GET | `/api/finance/ledger/entries/:id` | `server/modules/finance/routes.js:257` |
| POST | `/api/finance/ledger/entries/:id/reverse` | `server/modules/finance/routes.js:262` |
| POST | `/api/finance/ledger/production-costs/:id/release` | `server/modules/finance/routes.js:306` |
| GET | `/api/finance/ledger/production-costs/pending` | `server/modules/finance/routes.js:298` |
| GET | `/api/finance/ledger/reconciliation` | `server/modules/finance/routes.js:276` |
| GET | `/api/finance/purchase-invoice-operations/:operationId` | `server/modules/finance/routes.js:190` |
| GET | `/api/finance/settlement-operations/:operationId` | `server/modules/finance/routes.js:184` |
| GET | `/api/finance/treasury` | `server/modules/finance/routes.js:82` |
| POST | `/api/finance/treasury/entries` | `server/modules/finance/routes.js:104` |
| GET | `/api/finance/workshop-service-expense-operations/:operationId` | `server/modules/finance/routes.js:116` |
| POST | `/api/finance/workshop-service-expenses` | `server/modules/finance/routes.js:122` |
| POST | `/api/finance/workshop-service-expenses/link` | `server/modules/finance/routes.js:128` |
| POST | `/api/finance/workshop-service-expenses/links/:id/reverse` | `server/modules/finance/routes.js:140` |
| POST | `/api/finance/workshop-service-expenses/no-expense` | `server/modules/finance/routes.js:134` |
| POST | `/api/finance/workshop-service-expenses/no-expense/:id/revoke` | `server/modules/finance/routes.js:146` |
| GET | `/api/finance/workshop-service-expenses/unlinked` | `server/modules/finance/routes.js:110` |
| GET | `/api/health` | `server/app.js:130` |
| GET | `/api/maintenance/analysis/areas` | `server/modules/maintenance/routes.js:603` |
| GET | `/api/maintenance/analysis/export.xlsx` | `server/modules/maintenance/routes.js:606` |
| GET | `/api/maintenance/archived-cards` | `server/modules/maintenance/routes.js:1157` |
| GET | `/api/maintenance/area-notes` | `server/modules/maintenance/routes.js:297` |
| GET | `/api/maintenance/area-notes/export.xlsx` | `server/modules/maintenance/routes.js:262` |
| GET | `/api/maintenance/areas` | `server/modules/maintenance/routes.js:258` |
| PUT | `/api/maintenance/areas/notes` | `server/modules/maintenance/routes.js:531` |
| POST | `/api/maintenance/cib-sites/:siteId/link` | `server/modules/maintenance/routes.js:395` |
| POST | `/api/maintenance/cib-sites/import` | `server/modules/maintenance/routes.js:385` |
| POST | `/api/maintenance/cib-sites/import-preview` | `server/modules/maintenance/routes.js:370` |
| POST | `/api/maintenance/export/archive-report-data` | `server/modules/maintenance/routes.js:833` |
| GET | `/api/maintenance/export/pptx` | `server/modules/maintenance/routes.js:840` |
| POST | `/api/maintenance/export/pptx` | `server/modules/maintenance/routes.js:844` |
| GET | `/api/maintenance/export/pptx/download/:exportId` | `server/modules/maintenance/routes.js:820` |
| GET | `/api/maintenance/export/pptx/progress` | `server/modules/maintenance/routes.js:809` |
| GET | `/api/maintenance/follow-up-assignees` | `server/modules/maintenance/routes.js:1086` |
| GET | `/api/maintenance/machine-corrections` | `server/modules/maintenance/routes.js:428` |
| GET | `/api/maintenance/machine-corrections/:id/candidates` | `server/modules/maintenance/routes.js:435` |
| GET | `/api/maintenance/machine-corrections/:id/evidence` | `server/modules/maintenance/routes.js:442` |
| PATCH | `/api/maintenance/machine-corrections/:id/review` | `server/modules/maintenance/routes.js:453` |
| GET | `/api/maintenance/machines` | `server/modules/maintenance/routes.js:334` |
| POST | `/api/maintenance/machines` | `server/modules/maintenance/routes.js:475` |
| DELETE | `/api/maintenance/machines/:id` | `server/modules/maintenance/routes.js:504` |
| PATCH | `/api/maintenance/machines/:id` | `server/modules/maintenance/routes.js:482` |
| PATCH | `/api/maintenance/machines/:id/geofence` | `server/modules/maintenance/routes.js:489` |
| GET | `/api/maintenance/machines/:id/latest-photos` | `server/modules/maintenance/routes.js:365` |
| DELETE | `/api/maintenance/machines/:id/maintenance-note` | `server/modules/maintenance/routes.js:516` |
| PUT | `/api/maintenance/machines/:id/maintenance-note` | `server/modules/maintenance/routes.js:522` |
| GET | `/api/maintenance/machines/:id/notes-history` | `server/modules/maintenance/routes.js:540` |
| POST | `/api/maintenance/machines/:id/reset-location` | `server/modules/maintenance/routes.js:496` |
| GET | `/api/maintenance/machines/:id/route` | `server/modules/maintenance/routes.js:404` |
| DELETE | `/api/maintenance/machines/:id/test-mock` | `server/modules/maintenance/routes.js:511` |
| POST | `/api/maintenance/machines/import` | `server/modules/maintenance/routes.js:469` |
| POST | `/api/maintenance/machines/import/preview` | `server/modules/maintenance/routes.js:464` |
| GET | `/api/maintenance/machines/map` | `server/modules/maintenance/routes.js:353` |
| GET | `/api/maintenance/orders` | `server/modules/maintenance/routes.js:618` |
| POST | `/api/maintenance/orders` | `server/modules/maintenance/routes.js:626` |
| DELETE | `/api/maintenance/orders/:id` | `server/modules/maintenance/routes.js:676` |
| GET | `/api/maintenance/orders/:id` | `server/modules/maintenance/routes.js:1180` |
| POST | `/api/maintenance/orders/:id/archive` | `server/modules/maintenance/routes.js:1168` |
| PATCH | `/api/maintenance/orders/:id/archive-month` | `server/modules/maintenance/routes.js:1174` |
| POST | `/api/maintenance/orders/:id/cards` | `server/modules/maintenance/routes.js:691` |
| DELETE | `/api/maintenance/orders/:id/cards/:cardId` | `server/modules/maintenance/routes.js:698` |
| PATCH | `/api/maintenance/orders/:id/cards/:cardId` | `server/modules/maintenance/routes.js:1139` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/archive` | `server/modules/maintenance/routes.js:1162` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase` | `server/modules/maintenance/routes.js:966` |
| DELETE | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename` | `server/modules/maintenance/routes.js:973` |
| GET | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename` | `server/modules/maintenance/routes.js:979` |
| GET | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename/thumbnail` | `server/modules/maintenance/routes.js:1046` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/client-token/:phase` | `server/modules/maintenance/routes.js:939` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/finalize/:phase` | `server/modules/maintenance/routes.js:956` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/move` | `server/modules/maintenance/routes.js:876` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/rotate` | `server/modules/maintenance/routes.js:894` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/undo` | `server/modules/maintenance/routes.js:924` |
| POST | `/api/maintenance/orders/:id/consumables/issue` | `server/modules/maintenance/routes.js:859` |
| POST | `/api/maintenance/orders/:id/consumables/return` | `server/modules/maintenance/routes.js:864` |
| POST | `/api/maintenance/orders/:id/custody-advance` | `server/modules/maintenance/routes.js:870` |
| GET | `/api/maintenance/orders/:id/export.docx` | `server/modules/maintenance/routes.js:853` |
| GET | `/api/maintenance/orders/:id/export.pptx` | `server/modules/maintenance/routes.js:848` |
| POST | `/api/maintenance/orders/:id/import-server-folder` | `server/modules/maintenance/routes.js:718` |
| DELETE | `/api/maintenance/orders/:id/machines/:machineId` | `server/modules/maintenance/routes.js:705` |
| GET | `/api/maintenance/orders/:id/photos/tag-targets` | `server/modules/maintenance/routes.js:890` |
| POST | `/api/maintenance/orders/:id/populate-area` | `server/modules/maintenance/routes.js:711` |
| POST | `/api/maintenance/orders/:id/process-folder` | `server/modules/maintenance/routes.js:728` |
| PUT | `/api/maintenance/orders/:id/representatives` | `server/modules/maintenance/routes.js:658` |
| PATCH | `/api/maintenance/orders/:id/status` | `server/modules/maintenance/routes.js:1150` |
| DELETE | `/api/maintenance/orders/:id/test-mock` | `server/modules/maintenance/routes.js:680` |
| GET | `/api/maintenance/orders/:id/trip-progress` | `server/modules/maintenance/routes.js:724` |
| POST | `/api/maintenance/orders/:id/unarchive` | `server/modules/maintenance/routes.js:685` |
| DELETE | `/api/maintenance/orders/:id/unmatched/:folderId` | `server/modules/maintenance/routes.js:754` |
| POST | `/api/maintenance/orders/:id/unmatched/:folderId/bind` | `server/modules/maintenance/routes.js:748` |
| GET | `/api/maintenance/orders/:id/unmatched/:folderId/photos/:filename` | `server/modules/maintenance/routes.js:760` |
| GET | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups` | `server/modules/maintenance/routes.js:1091` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups` | `server/modules/maintenance/routes.js:1099` |
| PATCH | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId` | `server/modules/maintenance/routes.js:1107` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/cancel` | `server/modules/maintenance/routes.js:1131` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/complete` | `server/modules/maintenance/routes.js:1115` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/reopen` | `server/modules/maintenance/routes.js:1123` |
| GET | `/api/maintenance/orders/:orderId/cards/:cardId/route` | `server/modules/maintenance/routes.js:416` |
| POST | `/api/maintenance/orders/test-mock` | `server/modules/maintenance/routes.js:644` |
| POST | `/api/maintenance/photos/rotate` | `server/modules/maintenance/routes.js:908` |
| GET | `/api/maintenance/reasons` | `server/modules/maintenance/routes.js:547` |
| POST | `/api/maintenance/reasons` | `server/modules/maintenance/routes.js:575` |
| DELETE | `/api/maintenance/reasons/:id` | `server/modules/maintenance/routes.js:581` |
| PATCH | `/api/maintenance/reasons/:id` | `server/modules/maintenance/routes.js:578` |
| GET | `/api/maintenance/reasons/actions` | `server/modules/maintenance/routes.js:565` |
| POST | `/api/maintenance/reasons/actions` | `server/modules/maintenance/routes.js:569` |
| PATCH | `/api/maintenance/reasons/actions/:id` | `server/modules/maintenance/routes.js:572` |
| GET | `/api/maintenance/reasons/categories` | `server/modules/maintenance/routes.js:555` |
| POST | `/api/maintenance/reasons/categories` | `server/modules/maintenance/routes.js:559` |
| PATCH | `/api/maintenance/reasons/categories/:id` | `server/modules/maintenance/routes.js:562` |
| GET | `/api/maintenance/representatives` | `server/modules/maintenance/routes.js:459` |
| GET | `/api/maintenance/storage-explorer` | `server/modules/maintenance/routes.js:301` |
| GET | `/api/notifications` | `server/modules/notifications/routes.js:25` |
| DELETE | `/api/notifications/:id` | `server/modules/notifications/routes.js:46` |
| POST | `/api/notifications/:id/dismiss` | `server/modules/notifications/routes.js:63` |
| POST | `/api/notifications/:id/read` | `server/modules/notifications/routes.js:39` |
| GET | `/api/notifications/invoice-due-settings` | `server/modules/notifications/routes.js:53` |
| PUT | `/api/notifications/invoice-due-settings` | `server/modules/notifications/routes.js:58` |
| POST | `/api/notifications/read-all` | `server/modules/notifications/routes.js:32` |
| GET | `/api/operations/tasks` | `server/modules/operations/routes.js:9` |
| POST | `/api/rep/attendance/clock-in` | `server/modules/rep/routes.js:350` |
| POST | `/api/rep/attendance/clock-out` | `server/modules/rep/routes.js:363` |
| POST | `/api/rep/attendance/mock-location` | `server/modules/rep/routes.js:393` |
| POST | `/api/rep/attendance/overtime-request` | `server/modules/rep/routes.js:320` |
| POST | `/api/rep/attendance/overtime-request/cancel` | `server/modules/rep/routes.js:335` |
| POST | `/api/rep/attendance/sync` | `server/modules/rep/routes.js:385` |
| GET | `/api/rep/attendance/today` | `server/modules/rep/routes.js:312` |
| GET | `/api/rep/custody` | `server/modules/rep/routes.js:288` |
| POST | `/api/rep/custody/sync` | `server/modules/rep/routes.js:293` |
| POST | `/api/rep/device-heartbeat` | `server/modules/rep/routes.js:305` |
| POST | `/api/rep/device/revoke` | `server/modules/rep/routes.js:226` |
| GET | `/api/rep/events` | `server/modules/rep/routes.js:301` |
| GET | `/api/rep/fault-reasons` | `server/modules/rep/routes.js:539` |
| GET | `/api/rep/location-change-requests` | `server/modules/rep/routes.js:431` |
| GET | `/api/rep/location-change-requests/:requestId/evidence` | `server/modules/rep/routes.js:439` |
| GET | `/api/rep/location-confirmations` | `server/modules/rep/routes.js:424` |
| POST | `/api/rep/location-ping` | `server/modules/rep/routes.js:573` |
| POST | `/api/rep/login` | `server/modules/rep/routes.js:140` |
| POST | `/api/rep/machines/:cardId/start-work` | `server/modules/rep/routes.js:410` |
| POST | `/api/rep/machines/:cardId/stop-work` | `server/modules/rep/routes.js:417` |
| POST | `/api/rep/machines/:machineId/confirm-location` | `server/modules/rep/routes.js:501` |
| POST | `/api/rep/machines/:machineId/corrections` | `server/modules/rep/routes.js:516` |
| POST | `/api/rep/machines/:machineId/location-change-requests` | `server/modules/rep/routes.js:450` |
| GET | `/api/rep/map/packs` | `server/modules/rep/routes.js:246` |
| GET | `/api/rep/map/packs/:packId/manifest` | `server/modules/rep/routes.js:255` |
| GET | `/api/rep/map/points` | `server/modules/rep/routes.js:544` |
| GET | `/api/rep/map/tiles/:packId/:z/:x/:y` | `server/modules/rep/routes.js:265` |
| POST | `/api/rep/refresh` | `server/modules/rep/routes.js:202` |
| POST | `/api/rep/support/diagnostics` | `server/modules/rep/routes.js:468` |
| GET | `/api/rep/support/reports` | `server/modules/rep/routes.js:461` |
| POST | `/api/rep/support/reports` | `server/modules/rep/routes.js:490` |
| GET | `/api/rep/support/reports/:reportId/attachments/:attachmentId` | `server/modules/rep/routes.js:475` |
| POST | `/api/rep/sync-visit` | `server/modules/rep/routes.js:592` |
| GET | `/api/rep/today-route` | `server/modules/rep/routes.js:401` |
| POST | `/api/rep/track-location` | `server/modules/rep/routes.js:560` |
| POST | `/api/rep/tracking` | `server/modules/rep/routes.js:560` |
| GET | `/api/rep/visits/:visitUuid/review-status` | `server/modules/rep/routes.js:586` |
| GET | `/api/staff` | `server/modules/employees/staff-routes.js:19` |
| POST | `/api/staff` | `server/modules/employees/staff-routes.js:25` |
| PATCH | `/api/staff/:id` | `server/modules/employees/staff-routes.js:33` |
| POST | `/api/supervisor/card-photos/:id/review` | `server/modules/supervisor/routes.js:204` |
| POST | `/api/supervisor/corrections/:id/approve` | `server/modules/supervisor/routes.js:139` |
| POST | `/api/supervisor/corrections/:id/reject` | `server/modules/supervisor/routes.js:132` |
| GET | `/api/supervisor/events` | `server/modules/supervisor/routes.js:100` |
| GET | `/api/supervisor/location-confirmations` | `server/modules/supervisor/routes.js:123` |
| GET | `/api/supervisor/map/overview/:z/:x/:y` | `server/modules/supervisor/routes.js:49` |
| GET | `/api/supervisor/map/status` | `server/modules/supervisor/routes.js:60` |
| GET | `/api/supervisor/map/tiles/:z/:x/:y` | `server/modules/supervisor/routes.js:74` |
| GET | `/api/supervisor/qa/queue` | `server/modules/supervisor/routes.js:146` |
| GET | `/api/supervisor/radar` | `server/modules/supervisor/routes.js:104` |
| GET | `/api/supervisor/reports/approved-visits.xlsx` | `server/modules/supervisor/routes.js:229` |
| GET | `/api/supervisor/reps/:id/route` | `server/modules/supervisor/routes.js:109` |
| GET | `/api/supervisor/visits/:id/photos/:phase` | `server/modules/supervisor/routes.js:187` |
| GET | `/api/supervisor/visits/:id/photos/:phase/:ordinal` | `server/modules/supervisor/routes.js:188` |
| POST | `/api/supervisor/visits/:id/review` | `server/modules/supervisor/routes.js:190` |
| POST | `/api/supervisor/visits/approve-all` | `server/modules/supervisor/routes.js:214` |
| GET | `/api/system/apk-info` | `server/modules/system/backup.js:867` |
| GET | `/api/system/audit-log` | `server/modules/system/audit-routes.js:77` |
| POST | `/api/system/backup` | `server/modules/system/backup.js:846` |
| POST | `/api/system/backup/restore` | `server/modules/system/backup.js:853` |
| GET | `/api/system/backups` | `server/modules/system/backup.js:851` |
| GET | `/api/system/backups/:filename/download` | `server/modules/system/backup.js:852` |
| GET | `/api/system/daily-digest` | `server/modules/system/audit-routes.js:182` |
| GET | `/api/system/health` | `server/modules/system/backup.js:761` |
| POST | `/api/system/manager-releases/publish` | `server/modules/system/rep-release-routes.js:130` |
| GET | `/api/system/rep-devices` | `server/modules/system/rep-support-routes.js:331` |
| GET | `/api/system/rep-location-changes` | `server/modules/system/rep-support-routes.js:224` |
| POST | `/api/system/rep-location-changes/:requestId/:decision` | `server/modules/system/rep-support-routes.js:259` |
| GET | `/api/system/rep-location-changes/:requestId/evidence` | `server/modules/system/rep-support-routes.js:233` |
| GET | `/api/system/rep-releases` | `server/modules/system/rep-release-routes.js:71` |
| POST | `/api/system/rep-releases/:releaseId/withdraw` | `server/modules/system/rep-release-routes.js:141` |
| POST | `/api/system/rep-releases/publish` | `server/modules/system/rep-release-routes.js:118` |
| GET | `/api/system/rep-support/:reportId/attachments/:attachmentId` | `server/modules/system/rep-support-routes.js:199` |
| GET | `/api/system/rep-support/devices` | `server/modules/system/rep-support-routes.js:267` |
| GET | `/api/system/rep-support/diagnostics` | `server/modules/system/rep-support-routes.js:57` |
| GET | `/api/system/rep-support/diagnostics/:reportId/report.json` | `server/modules/system/rep-support-routes.js:62` |
| GET | `/api/system/rep-support/reports` | `server/modules/system/rep-support-routes.js:161` |
| GET | `/api/system/rep-support/reports/:reportId` | `server/modules/system/rep-support-routes.js:173` |
| PATCH | `/api/system/rep-support/reports/:reportId` | `server/modules/system/rep-support-routes.js:179` |
| POST | `/api/system/rep-support/reports/:reportId/diagnose` | `server/modules/system/rep-support-routes.js:193` |
| POST | `/api/system/rep-support/reports/:reportId/github-issue` | `server/modules/system/rep-support-routes.js:186` |
| GET | `/api/system/rep-support/reports/:reportId/package.zip` | `server/modules/system/rep-support-routes.js:117` |
| GET | `/api/system/rep-support/reports/export.xlsx` | `server/modules/system/rep-support-routes.js:70` |
| GET | `/api/users` | `server/modules/auth/users.js:104` |
| POST | `/api/users` | `server/modules/auth/users.js:118` |
| DELETE | `/api/users/:id` | `server/modules/auth/users.js:306` |
| PATCH | `/api/users/:id` | `server/modules/auth/users.js:303` |
| PUT | `/api/users/:id` | `server/modules/auth/users.js:304` |
| GET | `/api/warehouse/catalog/conflicts` | `server/modules/warehouse/routes.js:86` |
| GET | `/api/warehouse/export.xlsx` | `server/modules/warehouse/routes.js:75` |
| POST | `/api/warehouse/issue` | `server/modules/warehouse/routes.js:159` |
| GET | `/api/warehouse/material-categories` | `server/modules/warehouse/routes.js:95` |
| POST | `/api/warehouse/material-categories` | `server/modules/warehouse/routes.js:99` |
| PATCH | `/api/warehouse/material-categories/:id` | `server/modules/warehouse/routes.js:106` |
| GET | `/api/warehouse/materials` | `server/modules/warehouse/routes.js:90` |
| POST | `/api/warehouse/materials` | `server/modules/warehouse/routes.js:118` |
| GET | `/api/warehouse/materials/:id/cost-figures` | `server/modules/warehouse/routes.js:147` |
| POST | `/api/warehouse/materials/:id/replacement-cost` | `server/modules/warehouse/routes.js:139` |
| POST | `/api/warehouse/materials/catalogs` | `server/modules/warehouse/routes.js:125` |
| POST | `/api/warehouse/materials/catalogs/:catalogId/grades` | `server/modules/warehouse/routes.js:132` |
| GET | `/api/warehouse/materials/low-stock` | `server/modules/warehouse/routes.js:113` |
| GET | `/api/warehouse/movements` | `server/modules/warehouse/routes.js:154` |
| GET | `/api/warehouse/offcuts` | `server/modules/warehouse/routes.js:199` |
| POST | `/api/warehouse/offcuts` | `server/modules/warehouse/routes.js:205` |
| POST | `/api/warehouse/offcuts/scrap-sales` | `server/modules/warehouse/routes.js:212` |
| POST | `/api/warehouse/reservations` | `server/modules/warehouse/routes.js:185` |
| POST | `/api/warehouse/reservations/:id/release` | `server/modules/warehouse/routes.js:192` |
| POST | `/api/warehouse/return` | `server/modules/warehouse/routes.js:178` |
| POST | `/api/warehouse/stock-counts/:id/reconcile` | `server/modules/warehouse/routes.js:226` |
| POST | `/api/warehouse/stock-counts/start` | `server/modules/warehouse/routes.js:219` |
| GET | `/api/workshop/costing-rates` | `server/modules/workshop/routes.js:233` |
| PUT | `/api/workshop/costing-rates` | `server/modules/workshop/routes.js:238` |
| POST | `/api/workshop/cut-plan/preview` | `server/modules/workshop/routes.js:340` |
| GET | `/api/workshop/designs/:fileId/download` | `server/modules/workshop/routes.js:751` |
| GET | `/api/workshop/job-templates` | `server/modules/workshop/routes.js:178` |
| POST | `/api/workshop/job-templates` | `server/modules/workshop/routes.js:192` |
| POST | `/api/workshop/job-templates/:code/deactivate` | `server/modules/workshop/routes.js:210` |
| POST | `/api/workshop/job-templates/:code/duplicate` | `server/modules/workshop/routes.js:198` |
| POST | `/api/workshop/job-templates/:code/versions` | `server/modules/workshop/routes.js:204` |
| GET | `/api/workshop/job-templates/manage` | `server/modules/workshop/routes.js:185` |
| GET | `/api/workshop/orders` | `server/modules/workshop/routes.js:598` |
| POST | `/api/workshop/orders` | `server/modules/workshop/routes.js:618` |
| GET | `/api/workshop/orders/:id` | `server/modules/workshop/routes.js:949` |
| PATCH | `/api/workshop/orders/:id/archive-month` | `server/modules/workshop/routes.js:609` |
| POST | `/api/workshop/orders/:id/cancel-production-preparation` | `server/modules/workshop/routes.js:666` |
| POST | `/api/workshop/orders/:id/confirm-cut-plan-offcuts` | `server/modules/workshop/routes.js:706` |
| POST | `/api/workshop/orders/:id/confirm-cut-plan-returns` | `server/modules/workshop/routes.js:718` |
| GET | `/api/workshop/orders/:id/costing` | `server/modules/workshop/routes.js:801` |
| GET | `/api/workshop/orders/:id/cut-plan-offcuts` | `server/modules/workshop/routes.js:678` |
| POST | `/api/workshop/orders/:id/deliver` | `server/modules/workshop/routes.js:739` |
| POST | `/api/workshop/orders/:id/designs` | `server/modules/workshop/routes.js:630` |
| GET | `/api/workshop/orders/:id/invoice` | `server/modules/workshop/routes.js:933` |
| PUT | `/api/workshop/orders/:id/production-preparation` | `server/modules/workshop/routes.js:642` |
| POST | `/api/workshop/orders/:id/qa-review` | `server/modules/workshop/routes.js:581` |
| POST | `/api/workshop/orders/:id/qa-submit` | `server/modules/workshop/routes.js:502` |
| POST | `/api/workshop/orders/:id/ready` | `server/modules/workshop/routes.js:727` |
| POST | `/api/workshop/orders/:id/stage-log` | `server/modules/workshop/routes.js:471` |
| POST | `/api/workshop/orders/:id/start-production` | `server/modules/workshop/routes.js:654` |
| GET | `/api/workshop/orders/:id/trace` | `server/modules/workshop/routes.js:806` |
| GET | `/api/workshop/orders/:id/traveler` | `server/modules/workshop/routes.js:811` |
| GET | `/api/workshop/orders/:id/work-session` | `server/modules/workshop/routes.js:456` |
| POST | `/api/workshop/orders/:id/work-session` | `server/modules/workshop/routes.js:463` |
| POST | `/api/workshop/orders/convert` | `server/modules/workshop/routes.js:427` |
| POST | `/api/workshop/procurement/cash-purchase` | `server/modules/workshop/routes.js:924` |
| GET | `/api/workshop/procurement/orders` | `server/modules/workshop/routes.js:870` |
| POST | `/api/workshop/procurement/orders` | `server/modules/workshop/routes.js:861` |
| GET | `/api/workshop/procurement/orders/:id` | `server/modules/workshop/routes.js:879` |
| POST | `/api/workshop/procurement/orders/:id/approve` | `server/modules/workshop/routes.js:888` |
| GET | `/api/workshop/procurement/receipts` | `server/modules/workshop/routes.js:906` |
| POST | `/api/workshop/procurement/receipts` | `server/modules/workshop/routes.js:897` |
| GET | `/api/workshop/procurement/receipts/:id` | `server/modules/workshop/routes.js:915` |
| GET | `/api/workshop/procurement/requests` | `server/modules/workshop/routes.js:852` |
| POST | `/api/workshop/procurement/requests` | `server/modules/workshop/routes.js:843` |
| GET | `/api/workshop/production-settings` | `server/modules/workshop/routes.js:245` |
| POST | `/api/workshop/production-settings/machines` | `server/modules/workshop/routes.js:250` |
| PUT | `/api/workshop/production-settings/machines/:machineId/materials/:materialId` | `server/modules/workshop/routes.js:264` |
| PUT | `/api/workshop/production-settings/materials/:materialId` | `server/modules/workshop/routes.js:257` |
| GET | `/api/workshop/profitability` | `server/modules/workshop/routes.js:794` |
| GET | `/api/workshop/quotations` | `server/modules/workshop/routes.js:308` |
| POST | `/api/workshop/quotations` | `server/modules/workshop/routes.js:349` |
| GET | `/api/workshop/quotations/:id` | `server/modules/workshop/routes.js:358` |
| POST | `/api/workshop/quotations/:id/approve` | `server/modules/workshop/routes.js:367` |
| POST | `/api/workshop/quotations/:id/convert-to-order` | `server/modules/workshop/routes.js:413` |
| POST | `/api/workshop/quotations/:id/reject` | `server/modules/workshop/routes.js:391` |
| POST | `/api/workshop/quotations/estimate-preview` | `server/modules/workshop/routes.js:319` |
| GET | `/api/workshop/recipes` | `server/modules/workshop/routes.js:271` |
| POST | `/api/workshop/recipes` | `server/modules/workshop/routes.js:283` |
| POST | `/api/workshop/recipes/:code/deactivate` | `server/modules/workshop/routes.js:301` |
| POST | `/api/workshop/recipes/:code/duplicate` | `server/modules/workshop/routes.js:295` |
| POST | `/api/workshop/recipes/:code/versions` | `server/modules/workshop/routes.js:289` |
| GET | `/api/workshop/recipes/manage` | `server/modules/workshop/routes.js:277` |
| GET | `/api/workshop/technician/jobs` | `server/modules/workshop/routes.js:444` |
| GET | `/download/:filename` | `server/app.js:1066` |
| GET | `/download/apk` | `server/app.js:567` |
| GET | `/download/apk/debug-transition` | `server/app.js:608` |
| GET | `/download/apk/status` | `server/app.js:616` |
| GET | `/download/desktop` | `server/app.js:845` |
| GET | `/download/desktop/:filename` | `server/app.js:1066` |
| GET | `/download/desktop/install.ps1` | `server/app.js:859` |
| GET | `/download/desktop/latest.yml` | `server/app.js:1002` |
| GET | `/download/desktop/status` | `server/app.js:1029` |
| GET | `/download/latest.yml` | `server/app.js:1002` |

## V3 disposition matrix for every current cloud registration

The disposition is a design direction from MADAR-V3-MASTER-PLAN.md §§03–10, not proof that the V2 handler is safe, deployed, or compatible.

| Method | Mounted path | V3 disposition | Local source |
|---|---|---|---|
| GET | `/api/app-version` | إعادة بناء فحص إصدار محلي منقح؛ بلا تحديث أو كشف إعدادات | `server/app.js:204` |
| POST | `/api/attendance/:id/approve-overtime` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:180` |
| POST | `/api/attendance/:id/reject-overtime` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:188` |
| POST | `/api/attendance/cancel` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:160` |
| POST | `/api/attendance/clock-out` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:131` |
| POST | `/api/attendance/mark` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:116` |
| GET | `/api/attendance/overtime-requests` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:49` |
| POST | `/api/attendance/overtime-requests/:id/approve` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:58` |
| POST | `/api/attendance/overtime-requests/:id/reject` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:77` |
| GET | `/api/attendance/pending-overtime` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:44` |
| GET | `/api/attendance/today` | تقسيم الحضور للأدمن والدوام/GPS للمندوب؛ لا ربط تلقائي بالأجر | `server/modules/employees/attendance-routes.js:96` |
| POST | `/api/auth/login` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/routes.js:71` |
| POST | `/api/auth/logout` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/routes.js:96` |
| POST | `/api/auth/setup` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/routes.js:63` |
| GET | `/api/auth/status` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/routes.js:41` |
| GET | `/api/auth/users` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/users.js:104` |
| POST | `/api/auth/users` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/users.js:118` |
| DELETE | `/api/auth/users/:id` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/users.js:306` |
| PATCH | `/api/auth/users/:id` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/users.js:303` |
| PUT | `/api/auth/users/:id` | إعادة بناء جلسات وأجهزة وصلاحيات V3 مستقلة | `server/modules/auth/users.js:304` |
| GET | `/api/clients` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:38` |
| POST | `/api/clients` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:47` |
| DELETE | `/api/clients/:id` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:61` |
| GET | `/api/clients/:id` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:100` |
| PUT | `/api/clients/:id` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:54` |
| GET | `/api/clients/:id/logo` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:68` |
| POST | `/api/clients/:id/logo` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:89` |
| GET | `/api/clients/:id/statement` | إعادة بناء الدليل الموحد مع حفظ الأكواد وتاريخ الهوية | `server/modules/clients/routes.js:96` |
| GET | `/api/employees` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:53` |
| POST | `/api/employees` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:73` |
| DELETE | `/api/employees/:id` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:85` |
| PATCH | `/api/employees/:id` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:79` |
| POST | `/api/employees/:id/advances` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:168` |
| POST | `/api/employees/:id/attendance/revoke` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:139` |
| POST | `/api/employees/:id/payroll-adjustments` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:175` |
| GET | `/api/employees/:id/tools` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:183` |
| POST | `/api/employees/:id/tools` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:186` |
| GET | `/api/employees/attendance` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:92` |
| POST | `/api/employees/attendance` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:131` |
| GET | `/api/employees/attendance/export-monthly` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:121` |
| POST | `/api/employees/attendance/mark-all-present` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:114` |
| GET | `/api/employees/attendance/monthly` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:95` |
| POST | `/api/employees/attendance/monthly` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:107` |
| GET | `/api/employees/payroll` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:156` |
| POST | `/api/employees/payroll/disburse` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:162` |
| POST | `/api/employees/payroll/finalize` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:159` |
| POST | `/api/employees/payroll/reconcile` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:165` |
| POST | `/api/employees/tools/:toolId/return` | إعادة بناء دليل موظف موحد وربطه بالحساب بقرار هوية | `server/modules/employees/routes.js:192` |
| GET | `/api/finance/accounting-periods` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:222` |
| POST | `/api/finance/accounting-periods/:yearMonth/close` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:234` |
| GET | `/api/finance/accounting-periods/:yearMonth/events` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:226` |
| POST | `/api/finance/accounting-periods/:yearMonth/reopen` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:243` |
| GET | `/api/finance/business-targets` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:86` |
| POST | `/api/finance/business-targets` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:98` |
| GET | `/api/finance/invoices` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:152` |
| GET | `/api/finance/invoices/:id` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:156` |
| POST | `/api/finance/invoices/:id/charges` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:164` |
| PATCH | `/api/finance/invoices/:id/due-date` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:176` |
| PUT | `/api/finance/invoices/:id/installments` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:170` |
| POST | `/api/finance/invoices/:id/payment` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:214` |
| POST | `/api/finance/invoices/:id/receipt` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:208` |
| GET | `/api/finance/invoices/:id/versions` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:160` |
| POST | `/api/finance/invoices/purchase` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:196` |
| POST | `/api/finance/invoices/purchase/matched` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:202` |
| GET | `/api/finance/ledger/configuration` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:280` |
| PUT | `/api/finance/ledger/configuration/enabled` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:292` |
| PUT | `/api/finance/ledger/configuration/mappings` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:286` |
| GET | `/api/finance/ledger/entries` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:252` |
| GET | `/api/finance/ledger/entries/:id` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:257` |
| POST | `/api/finance/ledger/entries/:id/reverse` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:262` |
| POST | `/api/finance/ledger/production-costs/:id/release` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:306` |
| GET | `/api/finance/ledger/production-costs/pending` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:298` |
| GET | `/api/finance/ledger/reconciliation` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:276` |
| GET | `/api/finance/purchase-invoice-operations/:operationId` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:190` |
| GET | `/api/finance/settlement-operations/:operationId` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:184` |
| GET | `/api/finance/treasury` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:82` |
| POST | `/api/finance/treasury/entries` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:104` |
| GET | `/api/finance/workshop-service-expense-operations/:operationId` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:116` |
| POST | `/api/finance/workshop-service-expenses` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:122` |
| POST | `/api/finance/workshop-service-expenses/link` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:128` |
| POST | `/api/finance/workshop-service-expenses/links/:id/reverse` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:140` |
| POST | `/api/finance/workshop-service-expenses/no-expense` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:134` |
| POST | `/api/finance/workshop-service-expenses/no-expense/:id/revoke` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:146` |
| GET | `/api/finance/workshop-service-expenses/unlinked` | إعادة بناء الفواتير والتحصيل والدفتر بمعاملات وإصدارات قابلة للتدقيق | `server/modules/finance/routes.js:110` |
| GET | `/api/health` | إعادة بناء فحص صحة محلي منقح؛ بلا اتصالات أو أسرار | `server/app.js:130` |
| GET | `/api/maintenance/analysis/areas` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:603` |
| GET | `/api/maintenance/analysis/export.xlsx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:606` |
| GET | `/api/maintenance/archived-cards` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1157` |
| GET | `/api/maintenance/area-notes` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:297` |
| GET | `/api/maintenance/area-notes/export.xlsx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:262` |
| GET | `/api/maintenance/areas` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:258` |
| PUT | `/api/maintenance/areas/notes` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:531` |
| POST | `/api/maintenance/cib-sites/:siteId/link` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:395` |
| POST | `/api/maintenance/cib-sites/import` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:385` |
| POST | `/api/maintenance/cib-sites/import-preview` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:370` |
| POST | `/api/maintenance/export/archive-report-data` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:833` |
| GET | `/api/maintenance/export/pptx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:840` |
| POST | `/api/maintenance/export/pptx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:844` |
| GET | `/api/maintenance/export/pptx/download/:exportId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:820` |
| GET | `/api/maintenance/export/pptx/progress` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:809` |
| GET | `/api/maintenance/follow-up-assignees` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1086` |
| GET | `/api/maintenance/machine-corrections` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:428` |
| GET | `/api/maintenance/machine-corrections/:id/candidates` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:435` |
| GET | `/api/maintenance/machine-corrections/:id/evidence` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:442` |
| PATCH | `/api/maintenance/machine-corrections/:id/review` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:453` |
| GET | `/api/maintenance/machines` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:334` |
| POST | `/api/maintenance/machines` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:475` |
| DELETE | `/api/maintenance/machines/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:504` |
| PATCH | `/api/maintenance/machines/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:482` |
| PATCH | `/api/maintenance/machines/:id/geofence` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:489` |
| GET | `/api/maintenance/machines/:id/latest-photos` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:365` |
| DELETE | `/api/maintenance/machines/:id/maintenance-note` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:516` |
| PUT | `/api/maintenance/machines/:id/maintenance-note` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:522` |
| GET | `/api/maintenance/machines/:id/notes-history` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:540` |
| POST | `/api/maintenance/machines/:id/reset-location` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:496` |
| GET | `/api/maintenance/machines/:id/route` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:404` |
| DELETE | `/api/maintenance/machines/:id/test-mock` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:511` |
| POST | `/api/maintenance/machines/import` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:469` |
| POST | `/api/maintenance/machines/import/preview` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:464` |
| GET | `/api/maintenance/machines/map` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:353` |
| GET | `/api/maintenance/orders` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:618` |
| POST | `/api/maintenance/orders` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:626` |
| DELETE | `/api/maintenance/orders/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:676` |
| GET | `/api/maintenance/orders/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1180` |
| POST | `/api/maintenance/orders/:id/archive` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1168` |
| PATCH | `/api/maintenance/orders/:id/archive-month` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1174` |
| POST | `/api/maintenance/orders/:id/cards` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:691` |
| DELETE | `/api/maintenance/orders/:id/cards/:cardId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:698` |
| PATCH | `/api/maintenance/orders/:id/cards/:cardId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1139` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/archive` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1162` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:966` |
| DELETE | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:973` |
| GET | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:979` |
| GET | `/api/maintenance/orders/:id/cards/:cardId/photos/:phase/:filename/thumbnail` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1046` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/client-token/:phase` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:939` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/finalize/:phase` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:956` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/move` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:876` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/rotate` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:894` |
| POST | `/api/maintenance/orders/:id/cards/:cardId/photos/undo` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:924` |
| POST | `/api/maintenance/orders/:id/consumables/issue` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:859` |
| POST | `/api/maintenance/orders/:id/consumables/return` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:864` |
| POST | `/api/maintenance/orders/:id/custody-advance` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:870` |
| GET | `/api/maintenance/orders/:id/export.docx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:853` |
| GET | `/api/maintenance/orders/:id/export.pptx` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:848` |
| POST | `/api/maintenance/orders/:id/import-server-folder` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:718` |
| DELETE | `/api/maintenance/orders/:id/machines/:machineId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:705` |
| GET | `/api/maintenance/orders/:id/photos/tag-targets` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:890` |
| POST | `/api/maintenance/orders/:id/populate-area` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:711` |
| POST | `/api/maintenance/orders/:id/process-folder` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:728` |
| PUT | `/api/maintenance/orders/:id/representatives` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:658` |
| PATCH | `/api/maintenance/orders/:id/status` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1150` |
| DELETE | `/api/maintenance/orders/:id/test-mock` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:680` |
| GET | `/api/maintenance/orders/:id/trip-progress` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:724` |
| POST | `/api/maintenance/orders/:id/unarchive` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:685` |
| DELETE | `/api/maintenance/orders/:id/unmatched/:folderId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:754` |
| POST | `/api/maintenance/orders/:id/unmatched/:folderId/bind` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:748` |
| GET | `/api/maintenance/orders/:id/unmatched/:folderId/photos/:filename` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:760` |
| GET | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1091` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1099` |
| PATCH | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1107` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/cancel` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1131` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/complete` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1115` |
| POST | `/api/maintenance/orders/:orderId/cards/:cardId/follow-ups/:followUpId/reopen` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:1123` |
| GET | `/api/maintenance/orders/:orderId/cards/:cardId/route` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:416` |
| POST | `/api/maintenance/orders/test-mock` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:644` |
| POST | `/api/maintenance/photos/rotate` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:908` |
| GET | `/api/maintenance/reasons` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:547` |
| POST | `/api/maintenance/reasons` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:575` |
| DELETE | `/api/maintenance/reasons/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:581` |
| PATCH | `/api/maintenance/reasons/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:578` |
| GET | `/api/maintenance/reasons/actions` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:565` |
| POST | `/api/maintenance/reasons/actions` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:569` |
| PATCH | `/api/maintenance/reasons/actions/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:572` |
| GET | `/api/maintenance/reasons/categories` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:555` |
| POST | `/api/maintenance/reasons/categories` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:559` |
| PATCH | `/api/maintenance/reasons/categories/:id` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:562` |
| GET | `/api/maintenance/representatives` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:459` |
| GET | `/api/maintenance/storage-explorer` | إعادة بناء دورة الصيانة والزيارات مع حفظ الأحداث والتاريخ | `server/modules/maintenance/routes.js:301` |
| GET | `/api/notifications` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:25` |
| DELETE | `/api/notifications/:id` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:46` |
| POST | `/api/notifications/:id/dismiss` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:63` |
| POST | `/api/notifications/:id/read` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:39` |
| GET | `/api/notifications/invoice-due-settings` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:53` |
| PUT | `/api/notifications/invoice-due-settings` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:58` |
| POST | `/api/notifications/read-all` | إعادة بناء إشعارات محلية/داخل التطبيق؛ لا إرسال أو Cron حقيقي | `server/modules/notifications/routes.js:32` |
| GET | `/api/operations/tasks` | إعادة بناء تدفق أحداث محلي منقح؛ لا موصل خارجي | `server/modules/operations/routes.js:9` |
| POST | `/api/rep/attendance/clock-in` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:350` |
| POST | `/api/rep/attendance/clock-out` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:363` |
| POST | `/api/rep/attendance/mock-location` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:393` |
| POST | `/api/rep/attendance/overtime-request` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:320` |
| POST | `/api/rep/attendance/overtime-request/cancel` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:335` |
| POST | `/api/rep/attendance/sync` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:385` |
| GET | `/api/rep/attendance/today` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:312` |
| GET | `/api/rep/custody` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:288` |
| POST | `/api/rep/custody/sync` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:293` |
| POST | `/api/rep/device-heartbeat` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:305` |
| POST | `/api/rep/device/revoke` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:226` |
| GET | `/api/rep/events` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:301` |
| GET | `/api/rep/fault-reasons` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:539` |
| GET | `/api/rep/location-change-requests` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:431` |
| GET | `/api/rep/location-change-requests/:requestId/evidence` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:439` |
| GET | `/api/rep/location-confirmations` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:424` |
| POST | `/api/rep/location-ping` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:573` |
| POST | `/api/rep/login` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:140` |
| POST | `/api/rep/machines/:cardId/start-work` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:410` |
| POST | `/api/rep/machines/:cardId/stop-work` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:417` |
| POST | `/api/rep/machines/:machineId/confirm-location` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:501` |
| POST | `/api/rep/machines/:machineId/corrections` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:516` |
| POST | `/api/rep/machines/:machineId/location-change-requests` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:450` |
| GET | `/api/rep/map/packs` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:246` |
| GET | `/api/rep/map/packs/:packId/manifest` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:255` |
| GET | `/api/rep/map/points` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:544` |
| GET | `/api/rep/map/tiles/:packId/:z/:x/:y` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:265` |
| POST | `/api/rep/refresh` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:202` |
| POST | `/api/rep/support/diagnostics` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:468` |
| GET | `/api/rep/support/reports` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:461` |
| POST | `/api/rep/support/reports` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:490` |
| GET | `/api/rep/support/reports/:reportId/attachments/:attachmentId` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:475` |
| POST | `/api/rep/sync-visit` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:592` |
| GET | `/api/rep/today-route` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:401` |
| POST | `/api/rep/track-location` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:560` |
| POST | `/api/rep/tracking` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:560` |
| GET | `/api/rep/visits/:visitUuid/review-status` | إعادة بناء للمندوب مع Room وطابور وأحداث موقع مستقلة | `server/modules/rep/routes.js:586` |
| GET | `/api/staff` | إعادة بناء الأدوات والعهد وسجل الموظف دون تكرار الدليل | `server/modules/employees/staff-routes.js:19` |
| POST | `/api/staff` | إعادة بناء الأدوات والعهد وسجل الموظف دون تكرار الدليل | `server/modules/employees/staff-routes.js:25` |
| PATCH | `/api/staff/:id` | إعادة بناء الأدوات والعهد وسجل الموظف دون تكرار الدليل | `server/modules/employees/staff-routes.js:33` |
| POST | `/api/supervisor/card-photos/:id/review` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:204` |
| POST | `/api/supervisor/corrections/:id/approve` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:139` |
| POST | `/api/supervisor/corrections/:id/reject` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:132` |
| GET | `/api/supervisor/events` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:100` |
| GET | `/api/supervisor/location-confirmations` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:123` |
| GET | `/api/supervisor/map/overview/:z/:x/:y` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:49` |
| GET | `/api/supervisor/map/status` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:60` |
| GET | `/api/supervisor/map/tiles/:z/:x/:y` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:74` |
| GET | `/api/supervisor/qa/queue` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:146` |
| GET | `/api/supervisor/radar` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:104` |
| GET | `/api/supervisor/reports/approved-visits.xlsx` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:229` |
| GET | `/api/supervisor/reps/:id/route` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:109` |
| GET | `/api/supervisor/visits/:id/photos/:phase` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:187` |
| GET | `/api/supervisor/visits/:id/photos/:phase/:ordinal` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:188` |
| POST | `/api/supervisor/visits/:id/review` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:190` |
| POST | `/api/supervisor/visits/approve-all` | دمج وظائف مسموحة في MADAR إدارة؛ حذف دور المشرف والتحقق الخادمي | `server/modules/supervisor/routes.js:214` |
| GET | `/api/system/apk-info` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:867` |
| GET | `/api/system/audit-log` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/audit-routes.js:77` |
| POST | `/api/system/backup` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:846` |
| POST | `/api/system/backup/restore` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:853` |
| GET | `/api/system/backups` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:851` |
| GET | `/api/system/backups/:filename/download` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:852` |
| GET | `/api/system/daily-digest` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/audit-routes.js:182` |
| GET | `/api/system/health` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/backup.js:761` |
| POST | `/api/system/manager-releases/publish` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-release-routes.js:130` |
| GET | `/api/system/rep-devices` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:331` |
| GET | `/api/system/rep-location-changes` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:224` |
| POST | `/api/system/rep-location-changes/:requestId/:decision` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:259` |
| GET | `/api/system/rep-location-changes/:requestId/evidence` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:233` |
| GET | `/api/system/rep-releases` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-release-routes.js:71` |
| POST | `/api/system/rep-releases/:releaseId/withdraw` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-release-routes.js:141` |
| POST | `/api/system/rep-releases/publish` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-release-routes.js:118` |
| GET | `/api/system/rep-support/:reportId/attachments/:attachmentId` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:199` |
| GET | `/api/system/rep-support/devices` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:267` |
| GET | `/api/system/rep-support/diagnostics` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:57` |
| GET | `/api/system/rep-support/diagnostics/:reportId/report.json` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:62` |
| GET | `/api/system/rep-support/reports` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:161` |
| GET | `/api/system/rep-support/reports/:reportId` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:173` |
| PATCH | `/api/system/rep-support/reports/:reportId` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:179` |
| POST | `/api/system/rep-support/reports/:reportId/diagnose` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:193` |
| POST | `/api/system/rep-support/reports/:reportId/github-issue` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:186` |
| GET | `/api/system/rep-support/reports/:reportId/package.zip` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:117` |
| GET | `/api/system/rep-support/reports/export.xlsx` | إعادة بناء التدقيق/النسخ/الإصدار بموصلات محاكاة فقط | `server/modules/system/rep-support-routes.js:70` |
| GET | `/api/users` | إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط | `server/modules/auth/users.js:104` |
| POST | `/api/users` | إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط | `server/modules/auth/users.js:118` |
| DELETE | `/api/users/:id` | إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط | `server/modules/auth/users.js:306` |
| PATCH | `/api/users/:id` | إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط | `server/modules/auth/users.js:303` |
| PUT | `/api/users/:id` | إعادة بناء الهوية والصلاحية؛ مراجعة السجلات قبل الربط | `server/modules/auth/users.js:304` |
| GET | `/api/warehouse/catalog/conflicts` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:86` |
| GET | `/api/warehouse/export.xlsx` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:75` |
| POST | `/api/warehouse/issue` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:159` |
| GET | `/api/warehouse/material-categories` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:95` |
| POST | `/api/warehouse/material-categories` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:99` |
| PATCH | `/api/warehouse/material-categories/:id` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:106` |
| GET | `/api/warehouse/materials` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:90` |
| POST | `/api/warehouse/materials` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:118` |
| GET | `/api/warehouse/materials/:id/cost-figures` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:147` |
| POST | `/api/warehouse/materials/:id/replacement-cost` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:139` |
| POST | `/api/warehouse/materials/catalogs` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:125` |
| POST | `/api/warehouse/materials/catalogs/:catalogId/grades` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:132` |
| GET | `/api/warehouse/materials/low-stock` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:113` |
| GET | `/api/warehouse/movements` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:154` |
| GET | `/api/warehouse/offcuts` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:199` |
| POST | `/api/warehouse/offcuts` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:205` |
| POST | `/api/warehouse/offcuts/scrap-sales` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:212` |
| POST | `/api/warehouse/reservations` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:185` |
| POST | `/api/warehouse/reservations/:id/release` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:192` |
| POST | `/api/warehouse/return` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:178` |
| POST | `/api/warehouse/stock-counts/:id/reconcile` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:226` |
| POST | `/api/warehouse/stock-counts/start` | إعادة بناء مخزن الصيانة وخامات الورشة والبواقي بعقود منفصلة | `server/modules/warehouse/routes.js:219` |
| GET | `/api/workshop/costing-rates` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:233` |
| PUT | `/api/workshop/costing-rates` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:238` |
| POST | `/api/workshop/cut-plan/preview` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:340` |
| GET | `/api/workshop/designs/:fileId/download` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:751` |
| GET | `/api/workshop/job-templates` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:178` |
| POST | `/api/workshop/job-templates` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:192` |
| POST | `/api/workshop/job-templates/:code/deactivate` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:210` |
| POST | `/api/workshop/job-templates/:code/duplicate` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:198` |
| POST | `/api/workshop/job-templates/:code/versions` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:204` |
| GET | `/api/workshop/job-templates/manage` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:185` |
| GET | `/api/workshop/orders` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:598` |
| POST | `/api/workshop/orders` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:618` |
| GET | `/api/workshop/orders/:id` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:949` |
| PATCH | `/api/workshop/orders/:id/archive-month` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:609` |
| POST | `/api/workshop/orders/:id/cancel-production-preparation` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:666` |
| POST | `/api/workshop/orders/:id/confirm-cut-plan-offcuts` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:706` |
| POST | `/api/workshop/orders/:id/confirm-cut-plan-returns` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:718` |
| GET | `/api/workshop/orders/:id/costing` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:801` |
| GET | `/api/workshop/orders/:id/cut-plan-offcuts` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:678` |
| POST | `/api/workshop/orders/:id/deliver` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:739` |
| POST | `/api/workshop/orders/:id/designs` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:630` |
| GET | `/api/workshop/orders/:id/invoice` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:933` |
| PUT | `/api/workshop/orders/:id/production-preparation` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:642` |
| POST | `/api/workshop/orders/:id/qa-review` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:581` |
| POST | `/api/workshop/orders/:id/qa-submit` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:502` |
| POST | `/api/workshop/orders/:id/ready` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:727` |
| POST | `/api/workshop/orders/:id/stage-log` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:471` |
| POST | `/api/workshop/orders/:id/start-production` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:654` |
| GET | `/api/workshop/orders/:id/trace` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:806` |
| GET | `/api/workshop/orders/:id/traveler` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:811` |
| GET | `/api/workshop/orders/:id/work-session` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:456` |
| POST | `/api/workshop/orders/:id/work-session` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:463` |
| POST | `/api/workshop/orders/convert` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:427` |
| POST | `/api/workshop/procurement/cash-purchase` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:924` |
| GET | `/api/workshop/procurement/orders` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:870` |
| POST | `/api/workshop/procurement/orders` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:861` |
| GET | `/api/workshop/procurement/orders/:id` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:879` |
| POST | `/api/workshop/procurement/orders/:id/approve` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:888` |
| GET | `/api/workshop/procurement/receipts` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:906` |
| POST | `/api/workshop/procurement/receipts` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:897` |
| GET | `/api/workshop/procurement/receipts/:id` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:915` |
| GET | `/api/workshop/procurement/requests` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:852` |
| POST | `/api/workshop/procurement/requests` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:843` |
| GET | `/api/workshop/production-settings` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:245` |
| POST | `/api/workshop/production-settings/machines` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:250` |
| PUT | `/api/workshop/production-settings/machines/:machineId/materials/:materialId` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:264` |
| PUT | `/api/workshop/production-settings/materials/:materialId` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:257` |
| GET | `/api/workshop/profitability` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:794` |
| GET | `/api/workshop/quotations` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:308` |
| POST | `/api/workshop/quotations` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:349` |
| GET | `/api/workshop/quotations/:id` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:358` |
| POST | `/api/workshop/quotations/:id/approve` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:367` |
| POST | `/api/workshop/quotations/:id/convert-to-order` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:413` |
| POST | `/api/workshop/quotations/:id/reject` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:391` |
| POST | `/api/workshop/quotations/estimate-preview` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:319` |
| GET | `/api/workshop/recipes` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:271` |
| POST | `/api/workshop/recipes` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:283` |
| POST | `/api/workshop/recipes/:code/deactivate` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:301` |
| POST | `/api/workshop/recipes/:code/duplicate` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:295` |
| POST | `/api/workshop/recipes/:code/versions` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:289` |
| GET | `/api/workshop/recipes/manage` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:277` |
| GET | `/api/workshop/technician/jobs` | إعادة بناء الورشة والعروض والتصميم؛ دون تكلفة ماكينة أو وقت عمل | `server/modules/workshop/routes.js:444` |
| GET | `/download/:filename` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:1066` |
| GET | `/download/apk` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:567` |
| GET | `/download/apk/debug-transition` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:608` |
| GET | `/download/apk/status` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:616` |
| GET | `/download/desktop` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:845` |
| GET | `/download/desktop/:filename` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:1066` |
| GET | `/download/desktop/install.ps1` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:859` |
| GET | `/download/desktop/latest.yml` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:1002` |
| GET | `/download/desktop/status` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:1029` |
| GET | `/download/latest.yml` | إعادة بناء التنزيل بهوية إصدار V3؛ لا إعادة استخدام مسار أو حزمة V2 | `server/app.js:1002` |
| GET/POST | `/api/cron/backup-neon` | لا تشغيل تلقائي؛ محاكاة حدث اختبار محلي مع سجل تدقيق | `madar-v2/api/cron/backup-neon.js` |
| GET/POST | `/api/cron/invoice-due-reminders` | لا تشغيل تلقائي؛ محاكاة حدث اختبار محلي مع سجل تدقيق | `madar-v2/api/cron/invoice-due-reminders.js` |
| GET | `/api/cron/photo-deletion-purge` | لا تشغيل تلقائي؛ محاكاة حدث اختبار محلي مع سجل تدقيق | `madar-v2/api/cron/photo-deletion-purge.js` |

## Scheduled functions (source only; no job was run)

| Accepted methods | Function path | Local source |
|---|---|---|
| GET/POST | `/api/cron/backup-neon` | `madar-v2/api/cron/backup-neon.js` |
| GET/POST | `/api/cron/invoice-due-reminders` | `madar-v2/api/cron/invoice-due-reminders.js` |
| GET | `/api/cron/photo-deletion-purge` | `madar-v2/api/cron/photo-deletion-purge.js` |

## Legacy system API declarations

| Method | Mounted path | Local source |
|---|---|---|
| POST | `/api/accounting/accounts` | `system/src/server.js:5427` |
| PATCH | `/api/accounting/accounts/:id` | `system/src/server.js:5448` |
| GET | `/api/accounting/journal` | `system/src/server.js:5529` |
| GET | `/api/accounting/ledger` | `system/src/server.js:5549` |
| PUT | `/api/accounting/mappings/:mappingKey` | `system/src/server.js:5471` |
| GET | `/api/accounting/opening-balances` | `system/src/server.js:5336` |
| POST | `/api/accounting/opening-balances` | `system/src/server.js:5348` |
| POST | `/api/accounting/opening-balances/:id/post` | `system/src/server.js:5387` |
| GET | `/api/accounting/reports` | `system/src/server.js:5614` |
| GET | `/api/accounting/setup` | `system/src/server.js:5221` |
| GET | `/api/accounting/tax-rates` | `system/src/server.js:5230` |
| POST | `/api/accounting/tax-rates` | `system/src/server.js:5234` |
| DELETE | `/api/accounting/tax-rates/:id` | `system/src/server.js:5255` |
| GET | `/api/accounting/trial-balance` | `system/src/server.js:5574` |
| GET | `/api/analysis/areas` | `system/src/server.js:6996` |
| POST | `/api/analysis/export-internal-report` | `system/src/server.js:7260` |
| GET | `/api/areas` | `system/src/server.js:1308` |
| GET | `/api/areas-folders` | `system/src/server.js:1328` |
| GET | `/api/audit` | `system/src/server.js:5999` |
| POST | `/api/auth/login` | `system/src/server.js:1554` |
| POST | `/api/auth/logout` | `system/src/server.js:1567` |
| POST | `/api/auth/setup` | `system/src/server.js:1524` |
| GET | `/api/auth/status` | `system/src/server.js:1518` |
| POST | `/api/backup/create` | `system/src/server.js:6021` |
| POST | `/api/backup/restore` | `system/src/server.js:6104` |
| GET | `/api/bootstrap` | `system/src/server.js:1574` |
| GET | `/api/clients` | `system/src/server.js:2018` |
| POST | `/api/clients` | `system/src/server.js:2043` |
| DELETE | `/api/clients/:id` | `system/src/server.js:2108` |
| PATCH | `/api/clients/:id` | `system/src/server.js:2106` |
| PUT | `/api/clients/:id` | `system/src/server.js:2105` |
| POST | `/api/clients/:id/logo` | `system/src/server.js:2128` |
| GET | `/api/clients/:id/statement` | `system/src/server.js:2023` |
| GET | `/api/employees` | `system/src/server.js:1630` |
| POST | `/api/employees` | `system/src/server.js:1644` |
| DELETE | `/api/employees/:id` | `system/src/server.js:1800` |
| PATCH | `/api/employees/:id` | `system/src/server.js:1690` |
| GET | `/api/employees/:id/history` | `system/src/server.js:1911` |
| GET | `/api/employees/:id/history.pdf` | `system/src/server.js:2007` |
| GET | `/api/employees/:id/history.xlsx` | `system/src/server.js:1922` |
| POST | `/api/export/bulk-maintenance` | `system/src/server.js:7593` |
| GET | `/api/files` | `system/src/server.js:4207` |
| GET | `/api/files/thumbnail` | `system/src/server.js:4153` |
| GET | `/api/finance/dashboard` | `system/src/server.js:5877` |
| GET | `/api/inventory/export.xlsx` | `system/src/server.js:6265` |
| POST | `/api/inventory/import` | `system/src/server.js:6159` |
| POST | `/api/inventory/issue` | `system/src/server.js:6283` |
| GET | `/api/inventory/movements` | `system/src/server.js:6437` |
| POST | `/api/inventory/purchases` | `system/src/server.js:4422` |
| GET | `/api/inventory/purchases/:id` | `system/src/server.js:4611` |
| GET | `/api/inventory/purchases/:id/attachments` | `system/src/server.js:4890` |
| POST | `/api/inventory/purchases/:id/attachments` | `system/src/server.js:4898` |
| GET | `/api/inventory/purchases/:id/attachments/:attachmentId` | `system/src/server.js:4935` |
| POST | `/api/inventory/purchases/:id/correction` | `system/src/server.js:4797` |
| GET | `/api/inventory/purchases/:id/revisions` | `system/src/server.js:4619` |
| PUT | `/api/inventory/purchases/:id/revisions` | `system/src/server.js:4627` |
| POST | `/api/inventory/sales` | `system/src/server.js:5061` |
| GET | `/api/inventory/stock-counts` | `system/src/server.js:6447` |
| POST | `/api/inventory/stock-counts` | `system/src/server.js:6471` |
| GET | `/api/inventory/stock-counts/:id` | `system/src/server.js:6458` |
| POST | `/api/inventory/stock-counts/:id/approve` | `system/src/server.js:6571` |
| POST | `/api/inventory/stock-counts/:id/cancel` | `system/src/server.js:6666` |
| PUT | `/api/inventory/stock-counts/:id/items` | `system/src/server.js:6514` |
| DELETE | `/api/invoices/:id` | `system/src/server.js:5208` |
| GET | `/api/machine-areas` | `system/src/server.js:2185` |
| GET | `/api/machines` | `system/src/server.js:2159` |
| POST | `/api/machines` | `system/src/server.js:2193` |
| DELETE | `/api/machines/:id` | `system/src/server.js:2843` |
| GET | `/api/machines/areas` | `system/src/server.js:2185` |
| GET | `/api/machines/by-areas` | `system/src/server.js:2169` |
| DELETE | `/api/machines/eradicate` | `system/src/server.js:2711` |
| POST | `/api/machines/import` | `system/src/server.js:2237` |
| DELETE | `/api/machines/wipe-catalog` | `system/src/server.js:2749` |
| GET | `/api/manufacturing/designs/:fileId/download` | `system/src/routes/manufacturing.js:159` |
| GET | `/api/manufacturing/orders` | `system/src/routes/manufacturing.js:55` |
| POST | `/api/manufacturing/orders` | `system/src/routes/manufacturing.js:85` |
| GET | `/api/manufacturing/orders/:id` | `system/src/routes/manufacturing.js:72` |
| POST | `/api/manufacturing/orders/:id/deliver` | `system/src/routes/manufacturing.js:356` |
| POST | `/api/manufacturing/orders/:id/designs` | `system/src/routes/manufacturing.js:123` |
| POST | `/api/manufacturing/orders/:id/materials` | `system/src/routes/manufacturing.js:179` |
| POST | `/api/manufacturing/orders/:id/ready` | `system/src/routes/manufacturing.js:276` |
| GET | `/api/materials` | `system/src/server.js:4414` |
| POST | `/api/materials` | `system/src/server.js:4241` |
| DELETE | `/api/materials/:id` | `system/src/server.js:4390` |
| PUT | `/api/materials/:id` | `system/src/server.js:4388` |
| GET | `/api/notifications` | `system/src/server.js:6086` |
| POST | `/api/notifications/:id/review` | `system/src/server.js:6090` |
| GET | `/api/operations/status` | `system/src/server.js:6054` |
| POST | `/api/orders` | `system/src/server.js:2854` |
| DELETE | `/api/orders/:id` | `system/src/server.js:3800` |
| GET | `/api/orders/:id` | `system/src/server.js:3039` |
| PUT | `/api/orders/:id` | `system/src/server.js:2920` |
| POST | `/api/orders/:id/archive` | `system/src/server.js:3936` |
| POST | `/api/orders/:id/area` | `system/src/server.js:3337` |
| POST | `/api/orders/:id/area-folders/:folderId/bind` | `system/src/server.js:3627` |
| POST | `/api/orders/:id/area/import-folder` | `system/src/server.js:3426` |
| POST | `/api/orders/:id/cards` | `system/src/server.js:3640` |
| PATCH | `/api/orders/:id/cards/:cardId` | `system/src/server.js:3683` |
| POST | `/api/orders/:id/cards/:cardId/exclude` | `system/src/server.js:3664` |
| DELETE | `/api/orders/:id/cards/:cardId/photos` | `system/src/server.js:3737` |
| GET | `/api/orders/:id/history` | `system/src/server.js:3091` |
| POST | `/api/orders/:id/petty-cash` | `system/src/server.js:3897` |
| PATCH | `/api/orders/:id/status` | `system/src/server.js:3788` |
| GET | `/api/orders/:orderId/processing-status` | `system/src/server.js:3108` |
| GET | `/api/other-invoices` | `system/src/server.js:4788` |
| POST | `/api/other-invoices` | `system/src/server.js:5006` |
| GET | `/api/other-invoices/:id/attachments` | `system/src/server.js:4948` |
| POST | `/api/other-invoices/:id/attachments` | `system/src/server.js:4958` |
| GET | `/api/other-invoices/:id/attachments/:attachmentId` | `system/src/server.js:4993` |
| GET | `/api/payroll` | `system/src/server.js:5705` |
| POST | `/api/payroll` | `system/src/server.js:5722` |
| POST | `/api/payroll/:id/finalize` | `system/src/server.js:5764` |
| POST | `/api/payroll/:id/payments` | `system/src/server.js:5816` |
| POST | `/api/payroll/advances` | `system/src/server.js:5847` |
| POST | `/api/process-area` | `system/src/server.js:3430` |
| GET | `/api/reasons` | `system/src/server.js:4214` |
| POST | `/api/reasons` | `system/src/server.js:4218` |
| DELETE | `/api/reasons/:id` | `system/src/server.js:4231` |
| GET | `/api/reports/archive` | `system/src/server.js:6957` |
| GET | `/api/reports/export.docx` | `system/src/server.js:7746` |
| GET | `/api/reports/export.pptx` | `system/src/server.js:7624` |
| GET | `/api/reports/print` | `system/src/server.js:7816` |
| GET | `/api/sales/invoices` | `system/src/server.js:5143` |
| GET | `/api/staff` | `system/src/routes/staff.js:10` |
| POST | `/api/staff` | `system/src/server.js:1644` |
| GET | `/api/staff/:employeeId/tools` | `system/src/routes/staff.js:107` |
| POST | `/api/staff/:employeeId/tools` | `system/src/routes/staff.js:115` |
| DELETE | `/api/staff/:id` | `system/src/server.js:1800` |
| PATCH | `/api/staff/:id` | `system/src/server.js:1690` |
| GET | `/api/staff/:id/history` | `system/src/server.js:1911` |
| GET | `/api/staff/:id/history.pdf` | `system/src/server.js:2007` |
| GET | `/api/staff/:id/history.xlsx` | `system/src/server.js:1922` |
| GET | `/api/staff/attendance` | `system/src/routes/staff.js:30` |
| PUT | `/api/staff/attendance/:date` | `system/src/routes/staff.js:60` |
| POST | `/api/staff/attendance/mark-all-present` | `system/src/routes/staff.js:41` |
| POST | `/api/staff/tools/:toolId/return` | `system/src/routes/staff.js:138` |
| POST | `/api/storage/bind-folder` | `system/src/server.js:3612` |
| GET | `/api/storage/explorer` | `system/src/server.js:1343` |
| DELETE | `/api/storage/files` | `system/src/server.js:1462` |
| GET | `/api/storage/files` | `system/src/server.js:1406` |
| POST | `/api/system/backups` | `system/src/server.js:6154` |
| POST | `/api/treasury/entries` | `system/src/server.js:5942` |
| POST | `/api/treasury/funding` | `system/src/server.js:5977` |
| POST | `/api/treasury/invoices/:id/payments` | `system/src/server.js:5153` |
| GET | `/api/users` | `system/src/server.js:6751` |
| POST | `/api/users` | `system/src/server.js:6869` |
| DELETE | `/api/users/:id` | `system/src/server.js:6935` |
| PATCH | `/api/users/:id` | `system/src/server.js:6894` |
| GET | `/api/users/export` | `system/src/server.js:6755` |
| GET | `/api/users/export.xlsx` | `system/src/server.js:6755` |
| POST | `/api/users/import` | `system/src/server.js:6769` |
| GET | `/api/warehouse/offcuts` | `system/src/routes/warehouse.js:9` |
| POST | `/api/warehouse/offcuts` | `system/src/routes/warehouse.js:18` |
| POST | `/api/warehouse/scrap-sales` | `system/src/routes/warehouse.js:44` |

## V3 disposition matrix for every legacy system API registration

Legacy registrations are read-only source evidence. Dispositions preserve function/history, not implementation or data-copy authorization.

| Method | Mounted path | V3 disposition | Local source |
|---|---|---|---|
| POST | `/api/accounting/accounts` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5427` |
| PATCH | `/api/accounting/accounts/:id` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5448` |
| GET | `/api/accounting/journal` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5529` |
| GET | `/api/accounting/ledger` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5549` |
| PUT | `/api/accounting/mappings/:mappingKey` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5471` |
| GET | `/api/accounting/opening-balances` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5336` |
| POST | `/api/accounting/opening-balances` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5348` |
| POST | `/api/accounting/opening-balances/:id/post` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5387` |
| GET | `/api/accounting/reports` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5614` |
| GET | `/api/accounting/setup` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5221` |
| GET | `/api/accounting/tax-rates` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5230` |
| POST | `/api/accounting/tax-rates` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5234` |
| DELETE | `/api/accounting/tax-rates/:id` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5255` |
| GET | `/api/accounting/trial-balance` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5574` |
| GET | `/api/analysis/areas` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:6996` |
| POST | `/api/analysis/export-internal-report` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:7260` |
| GET | `/api/areas` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:1308` |
| GET | `/api/areas-folders` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:1328` |
| GET | `/api/audit` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:5999` |
| POST | `/api/auth/login` | إعادة بناء الهوية والجلسات والأجهزة مستقلة؛ لا نقل أسرار أو رموز | `system/src/server.js:1554` |
| POST | `/api/auth/logout` | إعادة بناء الهوية والجلسات والأجهزة مستقلة؛ لا نقل أسرار أو رموز | `system/src/server.js:1567` |
| POST | `/api/auth/setup` | إعادة بناء الهوية والجلسات والأجهزة مستقلة؛ لا نقل أسرار أو رموز | `system/src/server.js:1524` |
| GET | `/api/auth/status` | إعادة بناء الهوية والجلسات والأجهزة مستقلة؛ لا نقل أسرار أو رموز | `system/src/server.js:1518` |
| POST | `/api/backup/create` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6021` |
| POST | `/api/backup/restore` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6104` |
| GET | `/api/bootstrap` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:1574` |
| GET | `/api/clients` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2018` |
| POST | `/api/clients` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2043` |
| DELETE | `/api/clients/:id` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2108` |
| PATCH | `/api/clients/:id` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2106` |
| PUT | `/api/clients/:id` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2105` |
| POST | `/api/clients/:id/logo` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2128` |
| GET | `/api/clients/:id/statement` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2023` |
| GET | `/api/employees` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1630` |
| POST | `/api/employees` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1644` |
| DELETE | `/api/employees/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1800` |
| PATCH | `/api/employees/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1690` |
| GET | `/api/employees/:id/history` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1911` |
| GET | `/api/employees/:id/history.pdf` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:2007` |
| GET | `/api/employees/:id/history.xlsx` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1922` |
| POST | `/api/export/bulk-maintenance` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:7593` |
| GET | `/api/files` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:4207` |
| GET | `/api/files/thumbnail` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:4153` |
| GET | `/api/finance/dashboard` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5877` |
| GET | `/api/inventory/export.xlsx` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6265` |
| POST | `/api/inventory/import` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6159` |
| POST | `/api/inventory/issue` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6283` |
| GET | `/api/inventory/movements` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6437` |
| POST | `/api/inventory/purchases` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4422` |
| GET | `/api/inventory/purchases/:id` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4611` |
| GET | `/api/inventory/purchases/:id/attachments` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4890` |
| POST | `/api/inventory/purchases/:id/attachments` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4898` |
| GET | `/api/inventory/purchases/:id/attachments/:attachmentId` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4935` |
| POST | `/api/inventory/purchases/:id/correction` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4797` |
| GET | `/api/inventory/purchases/:id/revisions` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4619` |
| PUT | `/api/inventory/purchases/:id/revisions` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4627` |
| POST | `/api/inventory/sales` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:5061` |
| GET | `/api/inventory/stock-counts` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6447` |
| POST | `/api/inventory/stock-counts` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6471` |
| GET | `/api/inventory/stock-counts/:id` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6458` |
| POST | `/api/inventory/stock-counts/:id/approve` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6571` |
| POST | `/api/inventory/stock-counts/:id/cancel` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6666` |
| PUT | `/api/inventory/stock-counts/:id/items` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:6514` |
| DELETE | `/api/invoices/:id` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5208` |
| GET | `/api/machine-areas` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:2185` |
| GET | `/api/machines` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2159` |
| POST | `/api/machines` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2193` |
| DELETE | `/api/machines/:id` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2843` |
| GET | `/api/machines/areas` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2185` |
| GET | `/api/machines/by-areas` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2169` |
| DELETE | `/api/machines/eradicate` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2711` |
| POST | `/api/machines/import` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2237` |
| DELETE | `/api/machines/wipe-catalog` | إعادة بناء الدليل بهوية وتاريخ وأكواد سابقة؛ عزل المطابقات المختلف عليها | `system/src/server.js:2749` |
| GET | `/api/manufacturing/designs/:fileId/download` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:159` |
| GET | `/api/manufacturing/orders` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:55` |
| POST | `/api/manufacturing/orders` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:85` |
| GET | `/api/manufacturing/orders/:id` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:72` |
| POST | `/api/manufacturing/orders/:id/deliver` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:356` |
| POST | `/api/manufacturing/orders/:id/designs` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:123` |
| POST | `/api/manufacturing/orders/:id/materials` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:179` |
| POST | `/api/manufacturing/orders/:id/ready` | إعادة بناء الورشة والعروض والتصميم والاستهلاك مع حفظ التاريخ | `system/src/routes/manufacturing.js:276` |
| GET | `/api/materials` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4414` |
| POST | `/api/materials` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4241` |
| DELETE | `/api/materials/:id` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4390` |
| PUT | `/api/materials/:id` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/server.js:4388` |
| GET | `/api/notifications` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6086` |
| POST | `/api/notifications/:id/review` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6090` |
| GET | `/api/operations/status` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6054` |
| POST | `/api/orders` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:2854` |
| DELETE | `/api/orders/:id` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3800` |
| GET | `/api/orders/:id` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3039` |
| PUT | `/api/orders/:id` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:2920` |
| POST | `/api/orders/:id/archive` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3936` |
| POST | `/api/orders/:id/area` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3337` |
| POST | `/api/orders/:id/area-folders/:folderId/bind` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3627` |
| POST | `/api/orders/:id/area/import-folder` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3426` |
| POST | `/api/orders/:id/cards` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3640` |
| PATCH | `/api/orders/:id/cards/:cardId` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3683` |
| POST | `/api/orders/:id/cards/:cardId/exclude` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3664` |
| DELETE | `/api/orders/:id/cards/:cardId/photos` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3737` |
| GET | `/api/orders/:id/history` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3091` |
| POST | `/api/orders/:id/petty-cash` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3897` |
| PATCH | `/api/orders/:id/status` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3788` |
| GET | `/api/orders/:orderId/processing-status` | إعادة بناء الصيانة والزيارات؛ حفظ التاريخ وعدم توليد زيارة من كارت قديم | `system/src/server.js:3108` |
| GET | `/api/other-invoices` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:4788` |
| POST | `/api/other-invoices` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5006` |
| GET | `/api/other-invoices/:id/attachments` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:4948` |
| POST | `/api/other-invoices/:id/attachments` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:4958` |
| GET | `/api/other-invoices/:id/attachments/:attachmentId` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:4993` |
| GET | `/api/payroll` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5705` |
| POST | `/api/payroll` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5722` |
| POST | `/api/payroll/:id/finalize` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5764` |
| POST | `/api/payroll/:id/payments` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5816` |
| POST | `/api/payroll/advances` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5847` |
| POST | `/api/process-area` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:3430` |
| GET | `/api/reasons` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:4214` |
| POST | `/api/reasons` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:4218` |
| DELETE | `/api/reasons/:id` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:4231` |
| GET | `/api/reports/archive` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:6957` |
| GET | `/api/reports/export.docx` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:7746` |
| GET | `/api/reports/export.pptx` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:7624` |
| GET | `/api/reports/print` | إعادة بناء التقارير والأرشيف بصلاحيات وتاريخ؛ استبعاد التعليقات الداخلية | `system/src/server.js:7816` |
| GET | `/api/sales/invoices` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5143` |
| GET | `/api/staff` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:10` |
| POST | `/api/staff` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1644` |
| GET | `/api/staff/:employeeId/tools` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:107` |
| POST | `/api/staff/:employeeId/tools` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:115` |
| DELETE | `/api/staff/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1800` |
| PATCH | `/api/staff/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1690` |
| GET | `/api/staff/:id/history` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1911` |
| GET | `/api/staff/:id/history.pdf` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:2007` |
| GET | `/api/staff/:id/history.xlsx` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:1922` |
| GET | `/api/staff/attendance` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:30` |
| PUT | `/api/staff/attendance/:date` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:60` |
| POST | `/api/staff/attendance/mark-all-present` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:41` |
| POST | `/api/staff/tools/:toolId/return` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/routes/staff.js:138` |
| POST | `/api/storage/bind-folder` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:3612` |
| GET | `/api/storage/explorer` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:1343` |
| DELETE | `/api/storage/files` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:1462` |
| GET | `/api/storage/files` | إعادة بناء فهرس وروابط محلية ببيانات مصطنعة؛ لا فحص أو نسخ لملفات حقيقية | `system/src/server.js:1406` |
| POST | `/api/system/backups` | مراجعة تبعيات المصدر ثم إعادة بناء الوظيفة المطلوبة فقط؛ لا تشغيل أو نقل تلقائي | `system/src/server.js:6154` |
| POST | `/api/treasury/entries` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5942` |
| POST | `/api/treasury/funding` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5977` |
| POST | `/api/treasury/invoices/:id/payments` | إعادة بناء المال والدفتر/الأجور مع مطابقة مصدر قبل ربط أي رصيد | `system/src/server.js:5153` |
| GET | `/api/users` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6751` |
| POST | `/api/users` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6869` |
| DELETE | `/api/users/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6935` |
| PATCH | `/api/users/:id` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6894` |
| GET | `/api/users/export` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6755` |
| GET | `/api/users/export.xlsx` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6755` |
| POST | `/api/users/import` | توحيد الدليل بقرار هوية؛ حفظ العهد والحضور والصلاحيات دون دمج آلي | `system/src/server.js:6769` |
| GET | `/api/warehouse/offcuts` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/routes/warehouse.js:9` |
| POST | `/api/warehouse/offcuts` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/routes/warehouse.js:18` |
| POST | `/api/warehouse/scrap-sales` | إعادة بناء المخزون/الخامات/البواقي بعقود منفصلة؛ لا استيراد أرصدة تلقائي | `system/src/routes/warehouse.js:44` |

## Current-only registrations vs 2026-12-11 index

- GET /api/finance/invoices/:id/versions (current count 1)
- POST /api/finance/invoices/:id/charges (current count 1)
- PUT /api/finance/invoices/:id/installments (current count 1)
- PATCH /api/finance/invoices/:id/due-date (current count 1)
- POST /api/maintenance/orders/:id/cards/:cardId/photos/client-token/:phase (current count 1)
- POST /api/maintenance/orders/:id/cards/:cardId/photos/finalize/:phase (current count 1)
- GET /api/notifications/invoice-due-settings (current count 1)
- PUT /api/notifications/invoice-due-settings (current count 1)
- GET /api/workshop/orders/:id/work-session (current count 1)
- POST /api/workshop/orders/:id/work-session (current count 1)
- GET /api/cron/invoice-due-reminders (current count 1)

## Historical-only registrations vs current source scan

- None.

## Audit limits

- Module prefixes were read from the local server/app.js mounts; direct route declarations and static literal paths were scanned from source.
- This scan expands literal route arrays and known Express mount points; it does not expand generated routes, dynamic middleware, cron schedule timing, database functions, or authorization helpers.
- The legacy system API scan covers local literal registrations on the /api router and its route helpers; dynamically generated paths may not appear.
- The old index is an audit artifact, not evidence of V3 completion. Current local route differences must be reviewed before any compatibility adapter is selected.
- Do not execute migration, build, deploy, or server scripts from MADAR V2 during this inventory.

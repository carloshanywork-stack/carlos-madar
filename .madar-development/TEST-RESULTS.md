# MADAR V3 — نتائج الاختبارات

## 2026-12-16 — إدارة الإصدارات ومعاينة Vercel الثابتة
- `node --test --test-concurrency=1`: **218/218 PASS**، 0 failed/skipped (390013ms). تشمل tests جديدة لخدمة إدارة الإصدارات وAPI الأدمن.
- `npm run check:syntax`: **189 local modules PASS**؛ `npm run verify:boundaries`: **PASS**.
- بروفة static preview عبر Playwright: **29 حالة PASS** (desktop 1440×960 وmobile 390×844)، تشمل كل أقسام الدليل والمخزون والصيانة/GPS والمالية والورشة، تفاصيل مسير الرواتب وملف الموظف ومراكز التكلفة، الصحة وتبويبات الأدمن؛ RTL، 0 horizontal overflow، 0 browser/page/HTTP errors. الدليل `evidence/vercel-static-preview-rehearsal-2026-12-16.json`.
- `node ..\\.madar-development\\verify-baseline.mjs`: fingerprints لم تسجل تغييرات، لكن check انتهى بـ`HEAD changed from baseline` لأن expected `7bf30cbe…` والحالي `30f171145…`. لم يُعدّل baseline تلقائيًا.
- لا API/DB أو بيانات واقعية في بروفة المعاينة. لم تُستخدم المعاينة لإثبات سلوك الأعمال أو تخزين عمليات.
- محاولة Vercel CLI `deploy --temporary --yes --json`: **BLOCKED قبل الإنشاء** بسبب `login_required` (saved login expired)، ولم يصدر URL.

## 2026-12-15 — ترشيح تذبذب GPS وخدمة وحدة الويب
- `node --test test/api/web-assets.test.mjs test/maintenance/gps-track-presentation.test.mjs`: **8/8 PASS** (خدمة الأصول 5 + وحدة GPS 3).
- `npm test -- --test-concurrency=1`: **213/213 PASS** (0 fail/skip، 308977ms).
- `npm run check:syntax`: **185 local modules PASS**؛ `npm run verify:boundaries`: **PASS**.
- `npm run rehearse:web-ui:local`: **23 screenshots PASS، 0 browser errors/HTTP/overflow**؛ قاعدة PostgreSQL مؤقتة على 127.0.0.1:4174، سُحب موظف/جهاز/جلسة/11 نقطة GPS صناعية. المتصفح أظهر «11 نقطة» في الصف ورسم `.gps-track-line` كـ**2 segments / 4 vertices** (M/L) بعد طي التذبذب <12م وفصل فجوة 7 دقائق. التقرير `evidence/web-ui-visual-review-2026-12-15-549dd19a.json`، اللقطة `evidence/2026-12-15-web-ui-549dd19a-gps-routes-desktop.png`، الدليل `evidence/gps-jitter-presentation-2026-12-15.json`.
- أول بروفة بعد إضافة الوحدة فشلت (timeout على `#first-admin-form`) لأن `/assets/gps-track-presentation.mjs` لم يكن في `WEB_ASSETS`؛ عولجت المشكلة وأضيف اختبار regression يجلب كل relative import في `app.mjs`. لا Android runtime أو بيانات حقيقية في هذه النتائج.

## 2026-12-15 — مراجعة AMSI وانحدار المشروع وتكامل Android upload
- بعد Windows Defender scanner: `npm test -- --test-concurrency=1` **208/208 PASS**، 0 failures/skips. بروفة Windows الحية مع AMSI **23 screenshots، 0 browser errors/overflow**؛ focused files/API **7/7**؛ syntax183، boundaries PASS، baseline152/152.
- بعد ذلك: `npm run build:android:local` **PASS**؛ rep **30/30** وadmin **30/30** unit tests؛ debug builds وAndroidTest compilation وunsigned minified release variants PASS. دليل report/artifact hashes `madar-v3/.artifacts/android/android-build.json`.
- بعد إضافة اختبار HTTP loopback: `npm run build:android:local` **PASS**؛ rep **31/31** وadmin **31/31**؛ اختبار نقل الصورة عبر HTTP loopback **1/1 لكل flavor**؛ debug + AndroidTest compilation + unsigned releases PASS. التقرير والبصمات المحدثة في `madar-v3/.artifacts/android/android-build.json`.
- الاختبار يثبت client HTTP contract ضد خادم Socket صناعي محليًا فقط؛ لا جهاز/AVD، لذلك Android runtime/Room migration/camera/Keystore/process-death غير منفذة. full Node suite 208/208 تخص server slice السابقة ولم تُعد بعد Java-only changes.

## 2026-12-15 — Card07 مراجعة محتوى مشفرة وWindows Defender AMSI
- `node --test test/files/file-transfer-service.test.mjs test/api/file-transfers.test.mjs --test-concurrency=1`: **7/7 PASS**؛ على Windows workflow يستخدم `createWindowsDefenderAmsiScanner` الفعلي لملف synthetic، ويتحقق من رفع chunk، الحجب، فشل scanner بلا قبول، clean/audit/digest، linked download، وفرع detected/quarantine (بعقد ماسح synthetic).
- `npm run rehearse:web-ui:local`: **23 screenshots PASS، 0 browser errors/overflow**؛ تفاعل الواجهة استدعى API الحقيقي على PostgreSQL مؤقت ومخزن مشفر مؤقت، وفحص Windows Defender أعاد clean/AMSI `1` بتوقيع `1.465.96.0`; سجل audit `file.content_scan.accepted` يحمل digest المطابق. الدليل `evidence/web-ui-visual-review-2026-12-15-8f706e6e.json`.
- `npm run check:syntax`: **183 modules PASS**؛ boundaries PASS؛ baseline152/152.
- `npm test -- --test-concurrency=1` بعد التحول إلى actual Windows scanner: **208/208 PASS**. الدليل `evidence/card07-content-review-2026-12-15.json`.
- لا EICAR/malware sample ولا Android runtime. AMSI clean ليس ضمانًا ضد كل تهديد؛ التعريفات الأقدم من 7 أيام أو توقف Defender يفشلان مغلقًا ويبقيان الملف محجوبًا.

## 2026-12-15 — معاينة سجلات الملفات غير المرتبطة
- `node --test test/files/file-transfer-service.test.mjs --test-concurrency=1`: **3/3 PASS** (يشمل رفض المندوب، وعدم تصنيف ملف مربوط soft-deleted كغير مرتبط، وعدم إتاحة الحذف).
- `node --test test/api/file-transfers.test.mjs --test-concurrency=1`: **2/2 PASS** (المسار يمرر limit إلى الخدمة، ويرفض فوق 100 والفلتر المجهول).
- `npm run check:syntax`: **181 modules PASS**؛ `npm run verify:boundaries`: PASS.
- `npm run rehearse:web-ui:local`: **22 screenshots PASS، 0 browser errors/overflow**؛ أُدخل ملف metadata صناعي في قاعدة اختبار PostgreSQL مؤقتة، ثم استخدم المتصفح زر المعاينة وتحقق من HTTP 200 وظهور الاسم والـID والإفصاح عن عدم فحص القرص/الحذف. لقطة `evidence/2026-12-15-web-ui-unlinked-file-preview-desktop.png`.
- `npm test -- --test-concurrency=1`: **206/206 PASS** بعد تكامل الواجهة؛ baseline152/152 PASS.
- السجل لا يفحص القرص ولا يجيز الحذف. نتائج rehearsal فاشلة أولية بسبب تعطيل تكامل المعاينة عند غياب مخزن الملفات وبسبب selector ضيق؛ عولجت، وأعيدت البروڤة كاملة ونجحت.

## 2026-12-15 — file transfer idempotency regression
- `node --test test/files/file-transfer-service.test.mjs --test-concurrency=1`: **3/3 PASS**. أضيفت حالة تثبت أن replay لنفس upload operationId مع اسم مختلف يرفض `FILE_TRANSFER_ID_REUSED`.
- `npm run check:syntax`: **181 modules PASS**؛ `npm run verify:boundaries`: PASS؛ `node .madar-development/verify-baseline.mjs`: 152/152 fingerprints مطابقة.
- لم تُعد suite الكاملة بعد هذا التغيير؛ لا تُقرأ هذه النتائج كاعتماد لواجهة/فحص/مزامنة المرفقات.

## 2026-12-15 — SALE-02/03 lifecycle
- focused: `test/finance/sales-invoice-service.test.mjs`, `test/finance/customer-sales-statement-document.test.mjs`, `test/api/sales-statement.test.mjs`, `test/workshop/extra-cost-and-direct-sale.test.mjs`: **13/13 PASS**. Includes local reminder idempotency, invoice cancel/refund guards and journal reversal, net customer statement/PDF, paid invoice revisions/version retrieval, additional linked invoice, and auth/version route validation.
- Full `npm test -- --test-concurrency=1`: **205/205 PASS**, 0 failed/skipped.
- `npm run check:syntax`: **181 modules PASS**; `npm run verify:boundaries`: PASS; `node .madar-development/verify-baseline.mjs`: 152/152 pre-existing fingerprints match.
- `npm run rehearse:web-ui:local`: **21 screenshots PASS**, browser errors=0. No real data, external messages, production DB, or V2 was used.
- `npm run rehearse:windows:packaged`: PASS. `rehearse:windows:local` safely skipped because port 4174 was already in use; it sent no request or probe.
- Added a synthetic finance-report assertion for a cancelled work-order invoice with two snapshots; focused report test **1/1 PASS**, confirming latest-version-only retained revenue is 60,000 piasters (not duplicated).
- Limits: no credit-balance settlement, tax-cancellation policy, financial invoice revision, or quote/design restoration; no external reminder dispatch.

## استئناف 2026-12-15 — PAY-01/02 وFIN-02 شريحة التقارير
- `node --test test/payroll/payroll-admin.test.mjs test/finance/finance-report-service.test.mjs --test-concurrency=1`: **2/2 PASS**، PGlite منفصل لكل اختبار، schema V3 الاصطناعي فقط.
- PAY test covers salary approval/idempotency/conflict, bonus/overtime/absence and manual-correction rejection, run prepare/approve, partial pay, final settlement, employee file, payslip/run/cost-center reports, PDF signature, XLSX ZIP signature, balanced journal and audit events.
- FIN test covers posted P&L only (draft excluded), treasury actual cash flow, invoice receivable allocations, margin/markup, cost-center numbers, unauthorized role and invalid period filters.
- `node --check` للـpayroll/finance services وAPI integration/server وweb app assets: **PASS**.
- لم يُنفذ full suite أو visual rehearsal بعد هذه التغييرات؛ التقرير المالي لا يزال جزئيًا ولا يحسم mapping أو سياسة محاسبية. لا أموال أو DB إنتاجية أو V2.

## تحديث 2026-12-15 — كشف حساب PDF وoverdue/oldest-first collection
- focused tests `test/api/sales-statement.test.mjs`, `test/finance/customer-sales-statement-document.test.mjs`, `test/dashboard/overview-query.test.mjs`: **4/4 PASS**، وتشمل auth/filters لـstatement PDF + overdue، escaping/RTL للمستند، وpaid/remaining في قائمة الفواتير من demo DB.
- `node --check` لوحدات API/UI/query: PASS. `npm run rehearse:web-ui:local`: **21/21 screenshots PASS**، 0 browser errors، screenshots تشمل invoices/payroll/treasury على desktop وmobile directory/inventory.
- واجهة التخصيص oldest-first أُضيفت بعد الاختبارات المركزة؛ عقد POST backend المالي يرفض تجاوز الرصيد ويشترط أن تتطابق allocations مع سند القبض.
- يجب إعادة full regression و`check:syntax` وboundaries/baseline بعد أحدث تغييرات SALE. لا تُحسب حالة overpaid/reminder scheduling/cancellation/refund/revision مكتملة.
- **تمت إعادة التحقق بعد آخر التعديل:** `npm test -- --test-concurrency=1` **201/201 PASS** خلال 229.8 ثانية؛ `npm run check:syntax` **181 local modules PASS**؛ `npm run verify:boundaries` PASS (local-test loopback only)؛ `node .madar-development/verify-baseline.mjs` PASS (152 pre-existing fingerprints match؛ الجديد محصور في `.madar-development/` و`madar-v3/`). UI rehearsal بعد SALE **21 screenshots PASS، browser errors=0**. `npm run` يؤكد عدم وجود `check` أو `build` scripts عامة في madar-v3.

## استكمال جميع العيوب الإلزامية (DEFECT 01 → 07) والتكامل الكامل — 2026-12-15
- **حالة التسليم الصريحة**: `READY FOR OWNER COMPARISON (WITH DOCUMENTED EXTERNAL BLOCKERS)` — كل العيوب البرمجية والتكاملية الداخلية (DEFECT 01–07) منفذة ومختبرة ومزامنة. العوائق الخارجية المتبقية فقط: اختبار أجهزة Android فعلية، تثبيت/ترقية NSIS التفاعلي، LAN حي بين جهازي Windows، ولقطة المصدر التاريخية لـCard04.
- **DEFECT 01 & 02 + Bug إصلاح GPS في الخادم**:
  - `V3SyncTransport.java` و`SyncQueueWorker.java`: تحويل `gps.point.record` إلى `gps.points.append`، وتطبيع `gps.duty.start` / `gps.duty.stop` / `gps.points.append` لتطابق العقد الصارم في `gps-session-service.mjs`، وإرسال غلاف `operation-engine.mjs` الرسمي (`operationId`, `entityType`, `entityId`, `schemaVersion: 1`, `baseVersion`, `occurredAt`).
  - اكتُشف وأُصلح bug خطير في `src/maintenance/gps-session-service.mjs`: كان يفشل بـ`500 INTERNAL_ERROR` عند استدعائه داخل `applyOperation` بسبب فحص `db.transaction` على client معاملة نشطة، وغياب `status: 'applied'` و`entityVersion` في رد `appendDutyGpsPoints`.
  - اختبار التكامل `test/sync/android-envelope-contract.test.mjs` + `gps-session-service.test.mjs`: **3/3 PASS**.
- **DEFECT 03 (Android Auth & Provisioning)**:
  - أُضيف `V3AuthClient.java` و`V3AuthClientTest.java` وشاشة ربط خادم V3 وتسجيل الدخول/الخروج داخل `MainActivity.java` مع حفظ الجلسة المشفرة بـ`LocalCipher` وجدولة المزامنة الدورية والفورية.
- **DEFECT 04 (MADAR Admin Android)**:
  - أُضيف `AdminConsoleRenderer.java` واستُبدلت شاشة placeholder بالكامل بتطبيق إدارة online-only يضم: الملخص الحي، صحة النظام ومنسق طوارئ LAN، الأجهزة (موافقة/رفض)، التعارضات (حسم)، الاعتمادات (موافقة/رفض)، وجلسات GPS اليوم.
- **DEFECT 05 (Windows Full Workspace Integration)**:
  - أُضيفت نافذة مساحة العمل المعزولة (`openWorkspaceWindow` + IPC `madar-v3:open-workspace`) في `apps/windows/{main.cjs,preload.cjs,index.html,app.mjs}`. اجتاز `rehearse:windows:local` و`rehearse:windows:packaged` (**PASS**).
- **DEFECT 06 (Transactional Business Interfaces)**:
  - أُضيف `submitV3SyncOperation()` ونماذج/أزرار معاملات حقيقية في `apps/web/assets/app.mjs` للخزنة (إيراد نقدي + مصروف)، والفواتير (تحصيل دفعة نقدية)، وأوامر الورشة (استلام / إنهاء / تأكيد التسليم). اجتاز `rehearse:web-ui:local` (**19/19 لقطة PASS، 0 أخطاء متصفح/HTTP/CSP، 0 overflow**).
- **DEFECT 07 (Delivery Mirror & Hashes)**:
  - `MADAR-V3-Setup-3.0.0-rc.0-x64.exe`: **142,168,083 بايت**، SHA-256 `E7F037F24A080E8A8B92C96AF0832CB5500DF0F5AF69BC71D2236AFB835F0E3C`.
  - `MADAR-REP-3.0.0-rc.0-test.apk`: **12,650,109 بايت**، SHA-256 `E9D0F8F80ECD290EB7723C2B8D4323A64C0F5F14E7144B4BB5E5E890BD2D5031` (**29/29 unit PASS**).
  - `MADAR-ADMIN-3.0.0-rc.0-test.apk`: **12,650,109 بايت**، SHA-256 `676247B1767085C15C377407DBA193D3948E2C2C23C057ECC4D0CF0656BC62BF` (**29/29 unit PASS**).
  - مزامنة `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY`: **245/245** ملف مصدر (**0 missing / 0 mismatches**)، **19** لقطة شاشة، **454** ملفًا مفهرسًا في `SHA256SUMS.txt`.
  - `check:syntax`: **169/169 PASS**؛ `verify:boundaries`: **PASS**؛ `verify-baseline.mjs`: **152/152 PASS**؛ صفر `git push`، صفر لمس لـ`madar-v2/` أو `system/` أو `main` أو Ubuntu.


## جولة إصلاح العيوب الإلزامية والتحقق الشامل (DEFECT 01, 02, 07 + 188/188 + Playwright 19/19) — 2026-12-15
- **حالة التسليم الصريحة**: `PARTIAL DELIVERY WITH DOCUMENTED BLOCKERS` (محلي فقط على Windows · الفرع `feat/cloud-neon-vercel` · صفر `git push` · صفر لمس لـ`madar-v2/` أو `system/` أو `main` أو Ubuntu).
- **DEFECT 01 (تعارض أمر GPS)**: أُصلح `V3SyncTransport.java` و`SyncQueueWorker.java` لتحويل `gps.point.record` إلى `gps.points.append` وتغليف النقطة المفردة بشكل `{ dutySessionId, points: [...] }` مع الحفاظ على التوافق مع `gps.point` و`gps.points.append`.
- **DEFECT 02 (غلاف المزامنة Android ↔ Backend)**: صُحح `buildPushBatchBody()` و`SyncQueueWorker.java` لإرسال العقد الرسمي لـ`operation-engine.mjs`: `operationId`, `entityType`, `entityId`, `schemaVersion: 1`, `baseVersion` (بدل `expectedVersion`), `occurredAt`.
- **DEFECT 07 (انجراف حزمة التسليم)**: تمت مزامنة `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY` بالاتجاهين: **241/241** ملف مصدر (**0 missing, 0 mismatches**)، **19** لقطة شاشة حديثة، و**450** ملفًا مفهرسًا في `SHA256SUMS.txt`.
- **البناءات الأحدث**:
  - Windows installer: `MADAR-V3-Setup-3.0.0-rc.0-x64.exe` (**142,167,635 بايت**، SHA-256 `674160635BDE657771C2C4A3EA2709E8A6A46D64DAFD693863EC297D98A34A4D`) — اجتاز `rehearse:windows:packaged` (**PASS**).
  - Android Rep APK: `MADAR-REP-3.0.0-rc.0-test.apk` (**12,650,109 بايت**، SHA-256 `642304FC05388C76477B5BD066DAE6F3BA65BC4FD1117D583C25D62983C78F64`) — **25/25 unit PASS**.
  - Android Admin APK: `MADAR-ADMIN-3.0.0-rc.0-test.apk` (**12,650,109 بايت**، SHA-256 `60C52030435BDB8F1D59986DA0AAB2C78415590997DB560936358F64F771A8B3`) — **25/25 unit PASS**.
- **الاختبارات والتحقق**:
  - full regression suite (`npm test -- --test-concurrency=1`): **188/188 PASS** (0 fail / 0 skip، يشمل أمثلة §11 الرقمية الخمسة وتزامن 10 مندوبين على 10 جلسات PostgreSQL).
  - Playwright Arabic RTL UI (`rehearse:web-ui:local`): **19/19 لقطة PASS**، **0 أخطاء متصفح/HTTP/CSP**، **0 overflow**؛ تم إصلاح موضع لوحة طوارئ LAN و`state.entity` والـbreadcrumbs و`style-src 'self'` وKPI overflow-wrap.
  - `rehearse:recovery:local`: **PASS** (155/1292/1920/348 وتنظيف كامل).
  - `check:syntax`: **167/167 PASS**؛ `verify:boundaries`: **PASS**؛ `verify-baseline.mjs`: **152/152 PASS**.
- **الموانع المتبقية الصريحة**: DEFECT 03 (شاشات provisioning/تسجيل الدخول داخل Android)، DEFECT 04 (استبدال placeholder تطبيق MADAR Admin Android)، DEFECT 05/06 (استكمال دمج كل مسارات الأعمال والإدخال/التعديل/الاعتماد داخل Windows والويب)، اختبار أجهزة Android فعلية وتثبيت/ترقية NSIS التفاعلي وLAN حي بين جهازي Windows، وCard04 (لقطة مصدر تاريخية وموافقات mappings معتمدة).


## استكمال وتكامل رئيسي (Windows Installer + Android Sync + Phase 24 LAN) — 2026-12-15
- **حل بناء مثبت Windows (Phase 21)**: شُخص خطأ `TypeError: fetch failed` داخل `electron-builder` 27.0.0-alpha.17 وأُصلح عبر تمرير `--config.electronDist=node_modules/electron/dist` في `package.json` (`build:windows`) بالاعتماد على الكاش المحلي دون تحميل شبكي. بُني المثبت الجديد بنجاح واجتاز `rehearse:windows:packaged`:
  - `MADAR-V3-Setup-3.0.0-rc.0-x64.exe`: **142,167,559 بايت**، SHA-256 `3859D265233F3848425604F16CC14FDC2CF1B900A105ED28F91E8A45E17E6A8D`.
- **استكمال نقل مزامنة Android (Phase 22)**:
  - حُدّث `V3Dao.java` بـ`listPendingOperations` و`findOperation` و`listPendingPhotos` و`updatePhotoUploadState` و`upsertAssignedMachineAndVisit`.
  - حُدّث `V3SyncTransport.java` للإرسال للمسار الصحيح `POST /api/v3/sync/push`، وسحب النتائج `GET /api/v3/sync/pull` والمهام `GET /api/v3/rep/maintenance-work`، والرفع المجزأ للصور `/api/v3/files/transfers`، وتحليل JSON آمن يعمل في اختبارات JVM دون الاعتماد على stub `org.json`.
  - حُدّث `SyncScheduler.java` لتشفير `session_bearer_token` عبر `LocalCipher` وإضافة `enqueuePeriodic`.
  - حُدّث `SyncQueueWorker.java` لاستهلاك عمليات Room المعلقة فعليًا، وحفظ نتائج `applied` / `conflict` / `pending_admin` / `rejected` / `retry`، والإبلاغ الصادق عن الحالة.
  - نجح `npm run build:android:local` بالكامل: **25/25 rep**, **25/25 admin** + debug/AndroidTest/unsigned release.
    - `MADAR-REP-3.0.0-rc.0-test.apk`: **12,650,109 بايت**، SHA-256 `ABB952546FEEBBA9742C47BCAC5215E51CEB159A4ACFFBDA35143AFAD49E6138`.
    - `MADAR-ADMIN-3.0.0-rc.0-test.apk`: **12,650,109 بايت**، SHA-256 `8C3F898778FF6A23AA60D56EF7F0D9F91F61B3D09B743AD504E75262AF57CDAB`.
- **تكامل منسق الطوارئ والشبكة المحلية (Phase 24)**:
  - وُسّع `src/sync/emergency-coordinator.mjs` بحل split-brain، وتشفير رسائل LAN بـ`AES-256-GCM` مع AAD وحماية `epoch`، وحارس عداد الفواتير ضد الـrollback والنفاد، وسياسات الـfallback عند امتلاء المساحة/نفاد الحصة، و`createEmergencyCoordinatorRuntime()`.
  - رُبطت المسارات `/api/v3/admin/emergency/status` و`/heartbeat` و`/reconcile` في `apps/api/integrations.mjs` و`apps/api/server.mjs`، وأُضيفت لوحة حالة منسق الطوارئ داخل مركز صحة النظام في `apps/web/assets/app.mjs`.
- **التحقق وحزمة التسليم**:
  - اختبارات `live-demo-e2e` + `overview-query` + `health-center` + `emergency-coordinator`: **12/12 PASS**.
  - `check:syntax`: **167 وحدة PASS**؛ `verify:boundaries`: **PASS**؛ `verify-baseline.mjs`: **152/152** مطابق (صفر لمس لـ`madar-v2/` أو `system/` أو `main`).
  - مزامنة `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY`: **240** ملف مصدر متطابق (**21** محدّث) و**444** ملفًا مفهرسًا في `SHA256SUMS.txt`.
- **القيود المتبقية الصريحة**: لم يُختبر Android runtime على جهاز فعلي أو تثبيت/ترقية NSIS التفاعلي؛ المصالحة التاريخية في Card04 ما زالت تحتاج snapshot تاريخي وموافقات mapping معتمدة؛ لم يُجرَ أي اتصال بسيرفر Ubuntu أو V2.


## أحدث تحقق — Card08 تزامن 10 مندوبين — 2026-12-15
- `node --test test/sync/operation-engine.test.mjs`: **11/11 PASS** على PGlite؛ عشر هويات منفصلة بصلاحية `machine.update` و`sync.pull`، 10 عمليات على كيانات مختلفة، كل مندوب سحب نتيجته وحدها، وسباق على ماكينة/نسخة واحدة أثبت `applied` و`conflict` وإصدارًا نهائيًا 2.
- `npm run test:postgres:local`: **PASS** على PostgreSQL 18.7 في `127.0.0.1:55432`؛ قاعدة V3 فريدة ومؤقتة أُنشئت وحُذفت. **10/10** backend sessions مستقلة وhandlers متداخلة، 10/10 تحديثات/إيصالات/pull events، actor-only pull، وسباق same-entity بإيصالين `applied` و`conflict`. لم تُستخدم قاعدة `madar_v3_local`.
- `npm test -- --test-concurrency=1 --test-reporter=tap`: **176/176 PASS**، 0 فشل/تخطٍ، **219863ms**. `npm run check:syntax`: **159 module PASS**؛ `npm run verify:boundaries`: PASS؛ `verify-baseline.mjs`: **152/152**.
- الدليل `evidence/card08-ten-representative-concurrency-2026-12-15.json`. اختبار PostgreSQL استخدم 10 backend sessions مستقلة على loopback وقاعدة مؤقتة؛ لا يثبت throughput إنتاج أو سلوك شبكة الهاتف/الأجهزة. لا Ubuntu أو V2 أو إنتاج.
- لم تتغير ملفات التطبيق أو installer؛ التعديل اختبار ودليل فقط. يظل pull العام وoffline snapshots وتعافي الأجهزة والعداد مفتوحًا.

## أحدث تحقق — Card06، Card05 وحزمة Windows — 2026-12-15
- أُعيدت suite بعد Card06: `npm test -- --test-concurrency=1 --test-reporter=tap`: **175/175 PASS**، 0 failed/skipped، 148463ms؛ تشمل PostgreSQL المحلي المؤقت وAPI قائمة عمل المندوب.
- `npm run check:syntax`: **159 module PASS**؛ `npm run verify:boundaries`: PASS (3 paths/3 endpoints blocked، bind 127.0.0.1:4174)؛ `verify-baseline.mjs`: **152/152** بصمة سابقة مطابقة.
- Card05: PGlite + API tests اختبرت عزل المندوب والصفحات والحقول الآمنة؛ fixture بعلاقات tenant غير صحيحة أثبت عدم إرجاع اسم/عنوان site أو area أجنبي. الدليل `evidence/card05-assigned-work-2026-12-15.json`.
- Windows بعد Card06: build NSIS x64 unsigned **142,078,331 bytes**, SHA-256 `87E4D2C6A969B755306AD116B547274207B7B252F6D680B75B27B9B239AF111F`; source/packaged smoke PASS؛ لم يُشغّل المثبت. الدليل `evidence/windows-card06-login-cleanup-rebuild-2026-12-15.json`.
- الحزمة أُعيدت بعد هذا build: **432/432 ملفًا وبصمة؛ source mirror 232/232**، وكل قوائم validator فارغة. سجل التحقق `evidence/delivery-validation-2026-12-15.json`.
## 2026-12-15 — Android Card25 diagnostics slice
- `npm run build:android:local`: **PASS**؛ `testRepDebugUnitTest` و`testAdminDebugUnitTest` كل منهما **19/19 PASS**، منها 4 diagnostics tests لكل flavor؛ debug APks وتجميع AndroidTest ونسختا release المصغرتان غير الموقعتين PASS.
- اختبارات التقرير تغطي allowlist، بوابة مراجعة الوصف، بيانات دخول وروابط وبريد وإحداثيات ومبالغ وأرقام ومسارات Windows وAndroid، العدادات المجهولة والرفض عند مدخل غير صالح.
- Mobile Dev returned `devices=[]`. لم يُختبر Android runtime أو SAF picker أو الكتابة على الجهاز أو SQLCipher/GPS. التقرير `evidence/android-card25-diagnostics-2026-12-15.json`، والبناء الخام `evidence/android-build-card25-diagnostics-2026-12-15.json`.
- test APKs debug موقعة محليًا بمفتاح debug، ليست ملفات توزيع؛ hashes في التقرير. نسخ release بلا توقيع ولا تُرفق.

## Card06 — تنظيف login attempt hashes المنتهية — 2026-12-15
- `node --test test/auth/sessions.test.mjs`: **8/8 PASS**؛ يغطي فشل كلمة المرور، القفل بعد 5 محاولات، عدم نمو الصف أثناء القفل، إزالة صف مجهول انتهت نافذته عند دخول لاحق، واعتماد الجهاز.
- `npm test -- --test-concurrency=1 --test-reporter=tap`: **175/175 PASS**، 0 فشل/تخطٍ، 148463ms؛ PostgreSQL 18.7 المحلي المعزول على 127.0.0.1:55432.
- `npm run check:syntax`: **159 وحدة PASS**؛ `verify:boundaries`: PASS (3 paths/3 endpoints محجوبة، bind 127.0.0.1:4174)؛ baseline: **152/152**.
- الدليل `evidence/auth-login-attempt-expiry-cleanup-2026-12-15.json`. لم يُختبر rate limit بحسب IP أو خادم حقيقي.
- `npm run build:windows` وsource/packaged smoke: PASS؛ installer `142,078,331` bytes، SHA-256 `87E4D2C6A969B755306AD116B547274207B7B252F6D680B75B27B9B239AF111F`. الدليل `evidence/windows-card06-login-cleanup-rebuild-2026-12-15.json`; لم يُشغل installer.

## سجل بناء أقدم — 2026-12-15 قبل tenant ownership hardening
- `npm run build:windows`: **PASS**، Electron 45.7.0 / electron-builder 27.0.0-alpha.17، NSIS x64، unsigned.
- `npm run rehearse:windows:local` و`npm run rehearse:windows:packaged`: **PASS**؛ startup معزول وpreload sandboxed وloopback API المملوك و`AUTH_NOT_CONFIGURED` الآمن وملفات الجلسة/الطابور المحمية وإعادة الفتح.
- المثبت `MADAR-V3-Setup.exe`: **142,078,322 bytes**، SHA-256 `D6C488EE63D50D07E4D603E2208912EC6641BA55DC06D4482E987DCADA5FF804`. حُفظ المثبت السابق في `01-WINDOWS/HISTORY/MADAR-V3-Setup-pre-card05-2026-12-15.exe`.
- لم يُشغّل المثبت أو يُثبّت؛ لا دليل upgrade/uninstall أو استخدام جهاز. التقرير `evidence/windows-card05-rebuild-2026-12-15.json`.

## 2026-12-15 — Card05 قائمة مهام المندوب
- `node --test test/maintenance/assigned-work-service.test.mjs test/api/assigned-maintenance-work.test.mjs test/auth/first-admin-setup.test.mjs test/db/local-schema-bootstrap.test.mjs`: **7/7 PASS**؛ الخدمة والـAPI الجديدة 4/4. فُحص الإسناد إلى الحساب المرتبط بالموظف، الصفحات، visit summary للمندوب نفسه، منع دور/تطبيق/إذن آخر، وحقول العميل/التكليف الخاصة.
- `npm run test:postgres:local`: **PASS**؛ API على PostgreSQL محلي مؤقت قرأ بطاقة المندوب المسندة من جلسة معتمدة وحجب سبب التكليف. `npm test -- --test-concurrency=1 --test-reporter=tap`: **175/175 PASS**، 0 fail/skip؛ schema 154/1290/1917/347.
- `npm run check:syntax`: **159 وحدة PASS**؛ `npm run verify:boundaries`: **PASS**؛ baseline: **152/152 بصمة PASS**.
- قاعدة PGlite صناعية فقط لمسار العمل؛ لا عميل offline أو جهاز Android، ولا اتصال بـV2 أو Ubuntu. الدليل `evidence/card05-assigned-work-2026-12-15.json`.

## 2026-12-15 — Card25 diagnostics export slice
- `node --test test/diagnostics/diagnostic-report.test.mjs`: **6/6 PASS**. يغطي allowlist الحقول، gate مراجعة الوصف، حذف بيانات دخول وروابط وبريد ومسارات وإحداثيات ومبالغ وأرقام، ورفض screenshots/الحقول الإضافية، cancel/expiry/invalid/existing path، وكتابة JSON فعلية داخل `.local-data` المؤقت مع إثبات عدم استبدال ملف قائم.
- `npm run rehearse:windows:local`: **PASS**؛ preview يستخدم بيانات خصوصية اصطناعية ولا يكشف أي sentinel، وتعديل الوصف يلغي token والمعاينة. `npm run build:windows`: **PASS**؛ NSIS x64 unsigned. `npm run rehearse:windows:packaged`: **PASS** مع الفحص نفسه على النسخة المجمعة.
- `npm test -- --test-concurrency=1 --test-reporter=tap`: **165/165 PASS**, 0 failed/skipped؛ PostgreSQL 154/1290/1917/347. `check:syntax`: 153 modules PASS؛ `check:db-schema`: 1/1؛ `verify:boundaries`: PASS؛ baseline: 152/152.
- installer الحالي بعد التغيير: **142,073,524 bytes**, SHA-256 `90F871CCCBA2A28748B48B779A6AC7E4DA44FC4F3926F13BD2D3A28AD5CC06A9`. لم يُشغّل installer أو native picker تفاعليًا؛ كتابة التقرير الفعلية واختبار منع الاستبدال تمّا داخل `.local-data` المؤقت.
- الدليل `evidence/card25-diagnostics-2026-12-15.json`. يظل Card25 جزئيًا، ولا يثبت auth/database integration أو تتبع أدمن أو Android أو تحديثات أو أجهزة حقيقية.
- تحقق حزمة MADAR-V3-DELIVERY بعد التحديث: **421 ملفًا و421 بصمة**، مصدر **229/229** مطابق؛ 0 mismatches و0 source extras و0 روابط Markdown مكسورة و0 ملفات فارغة/محظورة. التفاصيل `evidence/delivery-validation-2026-12-15.json`.

## 2026-12-15 — تقوية عزل Card04
- الاختبار المركّز `node --test test/migration/synthetic-import.test.mjs`: **3/3 PASS**. جدول اسمه `constructor` يُصنف `UNMAPPED_TABLE` ولا يتحول إلى قاعدة بالوراثة؛ الصفوف المتكررة بمعرّف مصدر واحد تُحجز كلها، ولكل صف قضية `DUPLICATE_SOURCE_ID` ثابتة، بلا كيانات أو `source_id_map`.
- إعادة تشغيل `npm run rehearse:migration`: **PASS**؛ أول تشغيل يستورد 3 صفوف صناعية، والثاني يعيد استخدام الثلاثة بلا قضايا. `npm test -- --test-concurrency=1`: **159/159 PASS**، بلا فشل أو تخطٍ. `check:syntax`: 151 وحدة PASS؛ `verify:boundaries`: PASS.
- المصدر والاختبار والدليل `evidence/card04-importer-hardening-2026-12-15.json`. الاختبار صناعي داخل PGlite؛ لا snapshot تاريخي أو mapping معتمد، ولا يثبت مطابقة بيانات V2.

## 2026-12-15 — Android visit FSM (Card22 جزئية)
- `VisitTransitionPolicyTest`: **5/5 methods**؛ مع GPS و`VisitStatusLabelsTest` أصبح الإجمالي **15/15 لكل flavor** (`repDebug`, `adminDebug`). يبدأ المخطط فقط بـ`visit.started`؛ ينهي الجاري فقط بـ`visit.completed` وسبب معتمد؛ يرفض تخطي البداية/إعادة الفتح/الحدث والسبب غير المتطابقين/تعديل البداية/هوية أو إصدار أو target مختلف/وقت إغلاق غير صالح. labels تمنع وصف تعذر الوصول/المتابعة كصيانة مكتملة.
- DAO transition transaction يقرأ السجل الحالي ويطابق الحالة المتوقعة قبل تغيير Room؛ stale display ورفض إدخال العملية يتركان حالة الزيارة والطابور ثابتين. اختبار Room instrumentation يغطي stale-state rejection والـrollback، لكنه لم يُشغّل على جهاز.
- `npm run build:android:local`: **PASS**؛ اختبارات الوحدة، `assembleRepDebug`, `assembleAdminDebug`, `assembleRepDebugAndroidTest`, `assembleRepRelease`, `assembleAdminRelease`. AndroidTest compile **PASS؛ 4 instrumentation methods**، runtime لم يُنفذ.
- DAO insertion is one-time planned/not_started; no general-purpose visit upsert remains. APK rep: **12,650,109 بايت**, SHA-256 `B703ECFAE2C957036CFBD9C7439573157EA8C3B0E320CE35160C9A2BA6A630A0`. APK admin: **12,650,109 بايت**, SHA-256 `E390E759C7B36E0BCAABD8AFDE8EEC254ABC30A74569D8F3C12CF4A9BD093C77`.
- Mobile Dev أعاد `devices=[]`; لا دليل تشغيل/كاميرا/GPS/SQLCipher runtime. تفاصيل السياسة في `evidence/android-visit-fsm-2026-12-15.json`.

## 2026-12-15 — إعادة تحقق Windows Card21 الجزئية
- **T01/T11/T12/T13/T21:** `npm test -- --test-concurrency=1` **159/159 PASS**، 0 failed/skipped؛ يتضمن PostgreSQL مؤقتًا بمخطط 154 جدولًا / 1290 عمودًا / 1917 قيدًا / 347 فهرسًا.
- اختبار session client + owned loopback collision: **3/3 PASS**. المستمع المملوك يرفض host خارج loopback، وعند شغل المنفذ يفشل `EADDRINUSE` دون الاتصال بالمستمع الموجود.
- `npm run check:syntax`: **151 وحدة PASS**. `npm run verify:boundaries`: PASS، 3 blocked paths/3 endpoints، bind `127.0.0.1:4174`. `npm run rehearse:windows:local`: PASS بعد إضافة الحارس. `npm run build:windows`: PASS، Electron 45.7.0 x64 NSIS unsigned. `npm run rehearse:windows:packaged`: PASS، API المملوك يرجع `AUTH_NOT_CONFIGURED` ولا يعرض حسابًا.
- installer: 142,068,826 bytes، SHA-256 `C63B4352A723B4BE1F07AB7734A51558C3BF2AC40B2117E6474A56F5185DF629`. لم يُشغّل installer ولم يحدث تثبيت/ترقية.
- `node .madar-development/verify-baseline.mjs`: 152/152 pre-existing fingerprints match. الفرع `feat/cloud-neon-vercel`، HEAD `7bf30cbe1a9601fa09958481f91f84aa589a13bc`.
- Mobile Dev: لا جهاز Android أو AVD (`devices=[]`)؛ لم يُنفذ Room/SQLCipher runtime أو UI smoke على النسخة الحالية. القيود في `KNOWN-ISSUES.md`.
- الدليل: `evidence/windows-auth-slice-2026-12-15.json`؛ تحقق الحزمة بعد المزامنة: `evidence/delivery-validation-2026-12-15.json`.

## 2026-12-15 — Android GPS quality gate (الجولة الأولى، superseded by visit FSM evidence)
- `LocationFixQualityGateTest`: **7/7 PASS** على `testRepDebugUnitTest` و**7/7 PASS** على `testAdminDebugUnitTest` (14 تنفيذًا). يغطي قبول GPS عند 15م، رفض الشبكة كإشارة فورية، انتظار المهلة كاملة، اختيار أفضل fallback، إعادة المهلة، mock/stale/invalid، ووصول fallback بعد deadline.
- `npm run build:android:local`: PASS؛ `assembleRepDebug assembleAdminDebug assembleRepDebugAndroidTest assembleRepRelease assembleAdminRelease`. AndroidTest compile PASS؛ instrumentation لم تُشغّل لعدم توفر device/AVD.
- APK مندوب: 12,650,109 بايت، SHA-256 `8D1A0428F80C202095729A342161CDC36879315D5AE17368003F21FD86BFD910`. APK إدارة: 12,650,109 بايت، SHA-256 `2D4DC9F73B9C733625FDDCE375CFB83CD6042619AADCAD4248F96ABA1DE21DB0`.
- السلوك: satellite GPS بدقة ≤15م يقبل فورًا؛ أفضل coarse fix لا يقبل إلا بعد نافذة 60s؛ mock fix مرفوض؛ النقطة الأقدم من 120s أو بلا timestamp monotonic/دقة صالحة تُرفض. المصدر gps/network محفوظ داخل payload المشفر.
- الدليل `evidence/android-location-quality-2026-12-15.json` و`madar-v3/.artifacts/android/android-build.json`. النافذة ثابتة حاليًا وغير قابلة لضبط أدمن؛ لا إثبات runtime أو استهلاك بطارية أو geofence.

## Windows authentication client — 2026-12-14
- الاختبارات المركزة `test/auth/windows-session-client.test.mjs`: **2/2 PASS**؛ pending approval، إعادة استخدام installation ID، حماية الملف، restore، الاحتفاظ بالجلسة عند 503، logout، ورفض الملف المتلاعب به دون استبداله.
- `npm test -- --test-concurrency=1`: **157/157 PASS، 0 فشل، 0 تخطٍ**. يتضمن تكامل PostgreSQL المحلي المعزول؛ schema **154/1290/1917/347**. تشغيل المجموعة بالتوازي غير صالح لأن loopback test وElectron smoke يستخدمان 4174.
- `npm run check:syntax`: **147 وحدة PASS**. `npm run verify:boundaries`: **PASS**. Source وpackaged Electron smokes: **PASS** مع API التي يملكها التطبيق؛ أكدت أن `AUTH_NOT_CONFIGURED` لا يعرض حسابًا ويحذف كلمة المرور من النموذج. الاختباران المركّزان وحدهما يستخدمان API صناعية لتدفق الجلسة الكامل. أُعيد build Windows x64 NSIS بعد hardening: **PASS**، غير موقّع؛ 142,068,186 bytes، SHA-256 `DD3694E87CA846A51C0A93017A9362170429774E10AD0E67A016A869F08970A4`.
- `verify-baseline.mjs`: **152/152** بصمة سابقة مطابقة. لم يحدث stage/commit/push، ولم تتغير V2 أو server أو قاعدة تشغيل.
- تحقق حزمة MADAR-V3-DELIVERY بعد التحديث: **375** ملفًا وبصمة، source mirror **214/214**، 0 روابط نسبية مكسورة، 0 ملفات فارغة/محظورة؛ التفاصيل `evidence/delivery-validation-2026-12-14.json`.
- الدليل: `.madar-development/evidence/windows-auth-slice-2026-12-14.json`. لا يثبت smoke تكامل الدخول الحقيقي؛ تشغيل Windows الافتراضي ما زال `AUTH_NOT_CONFIGURED`، وCard21/04 وأجهزة Android/§13 مفتوحة.

## Supplemental verification — 2026-12-14, packaged Electron safeStorage
- Re-ran npm run rehearse:windows:local and npm run rehearse:windows:packaged: both PASS. The packaged Electron 45.7.0 executable reopened the isolated encrypted queue profile through the native safeStorage API; its database had no plaintext SQLite header/table name, and the protected-key marker was present.
- Evidence: .madar-development/evidence/windows-safe-storage-runtime-2026-12-14.json; executable SHA-256 2B21EFAB0BC217961639896102B0E062E0AF498E971260A6542B8AE56952C4B1.
- Scope limit: the queue was empty; no installer, business workflow, Node 22 host matrix, or installed-user profile was tested. Card21 remains IN_PROGRESS.

## أحدث تحقق — 2026-12-14، Card04 synthetic review وAndroid SQLCipher 4.21.0
- npm test -- --test-concurrency=1: 155/155 PASS، 0 fail/skip، 133811 ms. يشمل اختبار Card04 الجديد: 20 جدولًا/34 صفًا صناعيًا، 34 REVIEW_TABLE، بلا إدخال أو source maps، وإعادة تشغيل بلا ازدواج.
- npm run build:android:local: PASS عند 2026-12-14T09:47:49.4747066Z؛ SQLCipher 4.21.0، APK المندوب والإدارة 12,650,109 بايت لكل منهما. تفاصيل البصمات في evidence/android-room-encryption-build.json.
- AndroidTest compilation: PASS، 4 طرق؛ runtime وUI smoke الحاليان لم ينفذا لغياب جهاز يكتشفه Mobile Dev. الصور التاريخية pre-sqlcipher فقط.
- npm run check:syntax: 145 وحدة PASS؛ check:db-schema: 1/1 PASS؛ verify:boundaries: PASS (3 مسارات و3 وجهات محجوبة، bind 127.0.0.1:4174)؛ verify-baseline: 152/152.
- `npm run check:syntax`: **145 وحدة PASS**؛ `npm run check:db-schema`: **1/1 PASS**؛ `npm run verify:boundaries`: PASS (3 paths/3 endpoints محجوبة، bind 127.0.0.1:4174)؛ `verify-baseline.mjs`: **152/152**.
- Android UI smoke بعد التعديل: لم ينفذ؛ الصور الحالية تاريخية. لا API/V2/Ubuntu/توقيع إنتاج/جهاز فعلي.

## تحقق Windows وsuite بعد التصحيح — 2026-12-14
- npm test -- --test-concurrency=1: 154/154 PASS، 0 fail/skip، وإسقاط PostgreSQL 154/1290/1917/347. اختبار أرقام الفواتير الآن يتلف ciphertext الكامل ويرفض فتح snapshot قبل تخصيص الرقم.
- Windows: rehearse:windows:local PASS؛ build:windows PASS (Electron 45.7.0 / electron-builder 27.0.0-alpha.17، NSIS x64)؛ rehearse:windows:packaged PASS على الملف المجمّع، إعادة فتح الطابور المشفر، عدم بدء فحص الاتصال تلقائيًا، profile محصور في .local-data/ وحذفه بعد البروفة.
- installer 3.0.0-rc.0: 142,064,960 bytes، SHA-256 A32F365504D1FEFBC7B4A0C8CFFA1DA3A4C015EB9DC5E923D6DCB7B19E1A12F2، unsigned. لم يُشغّل/يُثبّت installer؛ اختبار win-unpacked ليس اختبار installer.
- npm audit --audit-level=moderate: 0 vulnerabilities مع electron-builder prerelease alpha17 وtar@8.1.8 override. electron-builder@25.1.0 المستقر الأقدم الذي جرّب مؤقتًا أعطى 21 finding وعُكس. stable26.18.0 السابق أظهر 14 findings؛ لذلك تظل أداة البناء pre-release مخاطرة موثقة.
- check:syntax: 142 local modules؛ check:db-schema: 1/1؛ verify:boundaries: PASS (3 paths/3 endpoints، bind 127.0.0.1:4174)؛ rehearse:migration: 3 imported / 3 reused / 0 issues؛ rehearse:recovery:local: 155/1292/1920/348 وتنظيف DB/dump؛ rehearse:web-ui:local: 11 screenshots، 0 browser/HTTP errors؛ baseline 152/152.
- سجل Windows الكامل evidence/windows-card21-evidence-2026-12-14.json؛ صورة نافذة التطبيق المجمّع madar-v3/.artifacts/windows/MADAR-V3-dashboard-smoke.png. كل اختبار packaged الحالي وجّه بيانات المستخدم إلى داخل V3 ونظّفها.
- لم يُختبر: تثبيت/ترقية NSIS، شهادة توقيع، Android أو جهاز آخر، مزامنة أعمال Windows، وLAN. أثر smoke الأول غير المعزول في %APPDATA%\MADAR V3 بقي بعد رفض المراجعة التلقائية لعملية التنظيف؛ راجع Known Issues.

## أحدث تحقق شامل — 2026-12-14
- `npm test -- --test-concurrency=1`: **150/150 PASS**، 0 failed / 0 skipped. الدليل `evidence/full-test-2026-12-14-final.log`.
- `npm run test:postgres:local`: **PASS**؛ مخطط 154/1290/1917/347 واختبارات المعاملات، auth/device/sync، الصيانة، inventory/custody، payroll/treasury والصلاحيات. الدليل `evidence/test-postgres-local-final-2026-12-14.log`.
- `npm run check:db-schema`: **1/1 PASS**؛ `npm run check:syntax`: **136 وحدة**؛ `npm run verify:boundaries`: PASS، 3 paths/3 endpoints محجوبة وbind loopback. الأدلة `evidence/check-db-schema-final-2026-12-14.log`, `evidence/check-syntax-final-2026-12-14.log`, `evidence/verify-boundaries-final-2026-12-14.log`.
- `npm run rehearse:migration`: **3 imported ثم 3 reused، 0 issues**؛ `npm run rehearse:recovery:local`: **155/1292/1920/348** بعد probe صناعي، واستعادة dump وتنظيف القواعد والملف. الأدلة `evidence/rehearse-migration-final-2026-12-14.log` و`evidence/rehearse-recovery-final-2026-12-14.log`.
- `verify-baseline.mjs`: **152/152** بصمة سابقة مطابقة. الدليل `evidence/verify-baseline-final-2026-12-14.log`.
- PDF/PPTX لـCard12 أُعيد توليدهما من بيانات وصورة vector صناعية فقط؛ PDF صفحتان وتم rasterize وفُحصت العربية والملاحظات الخاصة المنفصلة. التفاصيل والبصمات في `evidence/report-export-current-2026-12-14.json` و`report-export-current-evidence-index.md`.
- `npm run migrate:local-schema:v2`: رفض آمن `LOCAL_SCHEMA_MIGRATION_UNSUPPORTED`. فحص read-only وجد `madar_v3_local` version 1 ببصمة غير مدعومة وبأعداد 151/1208/1778/323، فوقف قبل backup أو كتابة. لا يُسجل ذلك كترحيل ناجح؛ القاعدة لم تتغير.
- ما لم يُختبر: واجهة V3 كاملة بصريًا، Windows installer، Android build/device/Room/Keystore، ملف PPTX داخل PowerPoint، قاعدة V3 الدائمة المتقادمة، صور/بيانات بنك حقيقية، مصالحة V2، ماسح ضارّات معتمد أو cutover.

## بروفة Recovery PostgreSQL المحلية — 2026-12-14 (جزئية، Card26)
- `npm run rehearse:recovery:local`: PASS على cluster V3 PostgreSQL 18.7 المحصور في `127.0.0.1:55432`. أنشأ قاعدتي اختبار عشوائيتين، طبّق ملفات schema الأربعة وأدخل `recovery_probe` اصطناعيًا، ثم `pg_dump` custom و`pg_restore` إلى قاعدة مستقلة.
- أعداد المصدر والمستعاد تطابقت: **155 جدولًا / 1292 عمودًا / 1920 قيدًا / 348 فهرسًا**؛ استعاد JSON probe بالقيمة `{"source":"synthetic-only","count":3}`. حجم dump المؤقت **439056 بايت**.
- أكد cleanup إزالة قاعدتي الاختبار ومجلد dump؛ فشل أي حذف يحول الأمر إلى فشل. لا يحتفظ الدليل بملف dump أو بيانات حقيقية.
- التنفيذ والحدود: `madar-v3/scripts/rehearse-recovery-local.mjs`, `madar-v3/docs/RECOVERY-KIT.md`; سجل مختصر `.madar-development/evidence/recovery-rehearsal-2026-12-14.json`. لا ملفات مشفرة/مفاتيح أو SQLite/عدادات أو وجهة ثانية أو أجهزة أو مصدر V2؛ Card26 غير مكتملة.
- بعد التعديل: `npm test -- --test-concurrency=1` **145/145 PASS**؛ `npm run check:syntax` **129 وحدة**؛ `npm run verify:boundaries` PASS (3 paths/3 endpoints blocked, bind `127.0.0.1:4174`)؛ `npm run rehearse:migration` 3 imported ثم 3 reused، 0 issues؛ baseline **152/152**.

## أحدث تحقق كامل — 2026-12-14 بعد واجهة Cards 12–13
- `npm test -- --test-concurrency=1`: **145/145 PASS**، بلا فشل أو تخطٍ. شمل PostgreSQL المحلي ومخططًا **154 جدولًا /1290 عمودًا /1917 قيدًا /347 فهرسًا**، وخدمات/API التقارير وGPS والاقتراح، وقائمة candidates وفصل الملاحظات الخاصة عن PowerPoint.
- اختبارات report service تؤكد CIB فقط، اختيار صور مرتبطة بكارت/زيارة ومقبولة وموقعها verified، أسباب/إجراءات مرتبطة بزيارة الشهر، وعدم إرجاع الملاحظة الداخلية في candidates أو PowerPoint. API يرفض الجلسة غير المصادق عليها والفلاتر الزائدة؛ اختبار static assets يؤكد ظهور واجهة التحديد وplayback وCSS.
- `npm run check:syntax`: **128 وحدة**؛ `verify:boundaries`: PASS، 3 مسارات و3 وجهات محجوبة، bind loopback `127.0.0.1:4174`؛ بروفة الترحيل الصناعي أعادت 3 صفوف مرة ثانية كـ`reused` بلا issues؛ `verify-baseline.mjs`: **152/152**.
- منافذ API/Web `4174/4173` مغلقة بعد التحقق. PostgreSQL الاختبار المحلي القديم ظل مستمعًا على `127.0.0.1:55432` PID 52392 ولم نوقفه أو نعدله. `madar_v3_local` الدائمة لم تُفتح؛ لا خدمة خارجية أو بيانات إنتاج.
- الاختبار لا يثبت توليد PDF/PPTX أو فتحها بصريًا، عرض بايتات الصور، تشغيل خريطة أو Android حقيقي، ولا استيراد/مصالحة تاريخ V2. مساعدة Computer Use فشلت مرتين عند بدء `node_repl` بـ`os error 267`، بلا screenshots.

## أحدث تحقق كامل — Cards 18–20 — 2026-12-14
- `npm test`: **136/136 PASS**، 0 fail/skip. شمل فحص PostgreSQL المحلي بالـschema الجديد، اختبارات الفاتورة/التحصيل وكشف الحساب، Card18 planner/API، Card20 أوامر العامل، وباقي V3. إجمالي schema: **154 جدولًا /1282 عمودًا /1902 قيدًا /343 فهرسًا**.
- `sales-invoice-service.test.mjs`: إصدار Windows برقم محجوز، خصم 1000 قرش، ضريبة صريحة 14%، إجمالي 10260، حالة الرقم `issued` وقيد 10260=10260؛ فشل mapping الضريبة يعيد كل الكتابات ويبقي الرقم reserved. التحصيل النقدي 15000 على فاتورتين بسنـد واحد وقيد متوازن، تحديث جزئي/مدفوع، رفض تجاوز الرصيد، وكشف رصيد 15000.
- `sales-statement.test.mjs`: مصادقة كشف العميل، رفض غير المصادق والمرشحات غير المدعومة. اختبارات الخدمة رفضت app/device/client/allocations غير الصحيحة. لا يثبت ذلك طباعة/PDF أو تجربة واجهة البيع.
- `work-order-service.test.mjs` و`workshop-orders.test.mjs`: استلام queued لعامل واحد، إسقاط أسعار البيع من قائمة العامل، مؤقت running/paused/resumed محفوظ كجلسات، قصر المراحل على `accepted_scope`, منع إكمال أمر بمراحل ناقصة أو مؤقت شغال، مصروف إضافي غير معتمد، ومنع العامل من تسجيل التسليم. الأدمن سجّل delivery مع acceptance منفصل عن payment. لا يثبت ذلك واجهة Windows أو فتح التطبيق بعد الإغلاق.
- `rectangular-cut-planner.test.mjs` و`cut-plans.test.mjs`: البواقي المتاحة أولًا، الألواح المتعددة، تدوير 90°، عدم التداخل، القطع غير الموضوعة، SVG review-only، الرفض عند بواقي/مدخلات غير صالحة.
- `npm run check:syntax`: **119 وحدة**؛ `npm run verify:boundaries`: PASS (3 مسارات/3 وجهات محجوبة، `127.0.0.1:4174`)؛ `npm run rehearse:migration`: 3 imported ثم 3 reused بلا issues؛ `node .madar-development/verify-baseline.mjs`: **152/152**.
- الـAPI/Web غير مستمعين عند التحقق؛ PostgreSQL test loopback الموجود مسبقًا ظل على `127.0.0.1:55432` ولم نوقفه. كل بيانات الاختبار صناعية؛ لا اتصال لسيرفر أو قاعدة خارجية ولا لمس لـV2.

## أحدث تحقق — Card 16 ولبّ Card 17 — 2026-12-14
- **T08/T15/T16 / المخطط:** المخطط الجديد ينشأ كاملًا في PGlite وPostgreSQL 18.7: 150 جدولًا، 1211 عمودًا، 1786 قيدًا، 327 فهرسًا. تكامل PostgreSQL يعمل على قاعدة loopback عشوائية ثم يحذفها. قاعدة `madar_v3_local` الدائمة ذات schema أقدم؛ لم تُرحّل أو تُفتح بعد تحديث المخطط.
- **T16 / PGlite وPostgreSQL/API:** اختُبر إنشاء خامة ومخزن وسعر سوق مرجعي بلا شراء وهمي؛ شراء 10 أمتار بسعر 100 قرش للمتر من الخزنة؛ سلفة 1000، شراء 350 من العهدة ورد 200 وبقاء 450؛ صرف 10 أمتار واستهلاك 4 ورد 2 وبقاء 4. تشمل التغطية replay واختلاف payload، التسوية عبر شهرين، رفض رصيد غير كافٍ ووحدة/كمية غير صالحة، منع استهلاك الأداة، توازن journal وعدم خصم شراء العهدة من الخزنة مرة ثانية. `GET /api/v3/inventory/overview` اختُبر للأدمن ورفض المندوب. عمليات الكتابة تمر receipt/pull/audit.
- **T17 / التسعير:** اختبارات بالقروش تثبت القواعد 40/50/60، 71→75، 72→75 مع 28% صالح، 81→85، 85→85، و85.1→100 مع عدم تخزين الباقي؛ أصل بسعر 1000 ومرجع 1200 عند 72% يعطي تكلفة فعلية 720 وتكلفة تسعير 900؛ 70+10+20 عند ×3 يعطي 300، ×4 للشغل الكبير، ويُظهر التحذير عند سعر دون التكلفة. API يحصر العملية على أدمن `finance.manage`، وحاسبة الواجهة لا تحفظ عرضًا أو حركة.
- **التحقق الكامل:** `npm test` **111/111** بلا فشل أو تخطٍ، يشمل PostgreSQL/API؛ `check:syntax` **96 وحدة**؛ schema **150/1211/1786/327**؛ `verify:boundaries` PASS (3 paths/3 endpoints محجوبة، bind `127.0.0.1:4174`)؛ بروفة الاستيراد الصناعي 3 imported ثم 3 reused؛ baseline **152/152**. أغلقت الاختبارات قواعدها المؤقتة؛ API لا يستمع على 4173/4174. خدمة PostgreSQL المحلية الموجودة مسبقًا من `madar-v3/.tools` ما زالت تستمع على `127.0.0.1:55432` ولم نوقفها.
- **حدود الاختبار:** بيانات صناعية فقط. لا offcut recommendation/reservation/release/cutting، لا مشتريات الورشة وquote snapshots أو تغليف/إصدارات قديمة، وسياسة المتوسط المتحرك مؤقتة. فحص الواجهة المرئي فشل قبل المتصفح بـ`os error 267`، فلا screenshots. لا scanner، Java/Android مادي، لقطة V2 تاريخية معتمدة أو rollback drill لعداد الفاتورة.

## تحقق سابق — ربط cursor الفاتورة بالطابور — 2026-12-14
- **T17 / NUM-01 محليًا:** SQLite اختبرت تثبيت range لجهاز Windows admin، فحص الصلاحية والجهاز، تخصيص رقم داخل السنة، أمر `invoice.number.consume` بحالة `financial_sensitive`، replay دون زيادة العداد، استكمال الرقم التالي بعد إعادة فتح القاعدة، انتهاء المدى، رفض السنة المختلفة، ومنع فاتورتين من أخذ رقمين.
- **الذرّية وسلامة البيانات:** محاكاة فشل إدراج أمر الطابور أثبتت rollback للعداد والحجز معًا؛ بعد الفشل استُخدم نفس الرقم دون فجوة. تغيير `next_number` يدويًا في SQLite أدى لفشل مصادقة AES-GCM قبل التخصيص. PGlite اختبر قيدًا فريدًا يمنع أكثر من رقم لنفس invoice ID، إضافة إلى منع إعادة استخدام الرقم الملغي.
- **التحقق الكامل:** `npm test` **105/105** (صفر فشل أو تخطي)، منها PostgreSQL 18.7 المحلي وHTTP loopback؛ `check:syntax` **89 وحدة**؛ `verify:boundaries` PASS (3 paths/3 endpoints محجوبة، bind `127.0.0.1:4174`)؛ بروفة الاستيراد الصناعي 3 imported ثم 3 reused؛ baseline 152/152. المخطط 150 جدولًا و1204 أعمدة و1770 قيدًا و323 فهرسًا.
- **حدود الاختبار:** لا خدمة إنشاء فاتورة أو قيد محاسبي، ولا مقاومة لاستعادة نسخة SQLite أقدم أو إعادة التثبيت؛ لا طباعة/إصدار فعلي. كل بيانات الفحص صناعية، ولا يوجد scanner فعلي أو Android أو اختبار متصفح مرئي. منفذ loopback أُغلق بعد الاختبارات.

## تحديث Card 07–08 وNUM-01 متحقق — 2026-12-14
- **T07 / API الملفات:** `npm test` الكامل الأحدث **100/100** (0 فشل/skip)، ويتضمن تكامل PostgreSQL المحلي 18.7. أضيفت تغطية لبدء الرفع، جزء ثنائي، التقدم/replay، offset والتحقق من الصلاحية، تنزيل ثنائي بالـattachment، وربط/list المرفق ورفض الفلتر الزائد.
- **نقل مشفر واستئناف:** اختبارات PGlite تثبت رفع ملف صناعي 270,000 byte بجزأين، حفظ الجزء مشفرًا، إعادة فتح مخزن الأجزاء بالمفتاح نفسه، استكماله، تحقق SHA-256 وفهرسة/إصدار/موقع/ingest مرة واحدة، منع إعادة محتوى مختلف أو جهاز آخر، وإغلاق transfer ببصمة خاطئة.
- **روابط/صلاحيات:** اختبار rep يثبت الربط بزيارة تخصه فقط، ورفض موظف آخر/كارت غير مسند، soft-delete للرابط دون حذف الأصل، معاينة restore، الاسترجاع، قراءة تنزيل مجزأ بعد قبول scan صناعي، وتقرير يكتشف موقعًا غير متحقق. الملف الجديد بقي `pending` حتى عدّلت حالة صف الاختبار صراحة إلى `accepted` لمحاكاة نتيجة خارجية؛ لم يُشغّل scanner.
- **DPAPI وتشغيل:** اختبار موصل Windows DPAPI الأصلي أنشأ وأعاد فتح مفتاح V3 محليًا؛ اختبارات provider تمنع سياق مستخدم آخر والمسار الخارج. API المحلي بقاعدة V3 رد `/api/v3/health` و`/api/v3/setup/status` بـ200 و`setupRequired=true`، ورفض API الملفات غير المصادق بـ401. أنشأ DPAPI ciphertext محميًا داخل `.local-data/` ثم أُوقف الخادم؛ المنفذ 4174 مغلق.
- **T08 / queue transport:** transport test يثبت fixed loopback endpoint `127.0.0.1:4174`, in-memory bearer, `redirect:error`, receipt ID/shape validation. PGlite integration ينشئ login/session صناعيين ثم queue worker يرسل `directory.client.create` عبر HTTP/TCP loopback إلى API handler/dispatcher ويثبت receipt `applied` والصف المحدث. اختُبر بعدم skip والمنفذ 4174 أُغلق؛ إذا كان مشغولًا، الاختبار يتخطى من غير اتصال.
- **T17 / NUM-01 foundation:** `offline-invoice-numbers.mjs` يربط حجز range بعملية أدمن ويب، ويتحقق من جهاز Windows معتمد لنفس المستخدم؛ يمنع تداخل مدى نفس نوع المستند/السنة حتى لو كان نطاق سابق ملغيًا. عملية Windows أدمن تقيد الرقم داخل range والسنة وتاريخ الفاتورة وتسجيله `reserved`؛ الإلغاء يحوله `cancelled` ولا يحرر الرقم. اختبار PGlite غطى range صحيح، overlap، out-of-range، mismatch للسنة، replay، cancellation ورفض re-use. لا عداد محلي أو invoice business service.
- **الحواجز العامة بعد التعديل:** `npm test` **101/101** (0 fail/skip، PostgreSQL 18.7 المحلي وHTTP loopback وNUM-01)؛ `check:syntax` **88 وحدة**؛ `verify:boundaries` PASS (3 blocked paths/3 endpoints، bind `127.0.0.1:4174`); `rehearse:migration` 3 imported ثم 3 reused دون issues؛ baseline 152/152. لا حساب أدمن أو كلمة مرور أُنشئت في DB الدائمة. معاينة PGlite المؤقتة أُغلقت وحُذف سكربتها؛ لا screenshots.

## تحديث سابق متحقق — 2026-12-14، قبل Card 07
- **T06 / إدارة الوصول والتدقيق:** اختبارات حسابات المستخدمين والأجهزة والـaudit عبر service/API؛ role/app binding، منع تسريب كلمة المرور إلى audit، صلاحيات وفلاتر وcursor وredaction passed. `npm test` الكامل بعد إضافة UI/API الحديثة: **90/90**، 0 فشل/skip. لا حساب أدمن أُنشئ في DB المحلية.
- **T05 / مراجعة التعارض والاعتماد:** قبول current/proposed/merge/reject وتكرار القرار وreceipt/pull/audit atomically، ودمج موقع داخل العميل. اعتماد العملية يطبق داخل transaction، ويغلق stale بعد rollback بـsavepoint، ويحدث receipt/pull/audit؛ اختُبرت الحالات بـPGlite.
- **T09 / web assets:** اختبارات أصول shell/RTL/CSP وauth projection، وتحقق ساكن من مسارات إدارة conflicts/approvals/audit وmachine history. `check:syntax`: **77 وحدة**.
- **T10 / machine history:** API/service اختبار تفويض admin، machine existence، allowlist code/site_id، filters/cursor وإسقاط القيم؛ واجهة history مغطاة بوجود المسار في حزمة الأصول فقط.
- **T00/01/04:** `verify:boundaries` PASS على root `madar-v3`, loopback `127.0.0.1:4174`, 3 blocked paths و3 endpoints؛ `verify-baseline.mjs` PASS، 152/152 fingerprints؛ `rehearse:migration` PASS: first run 3 imported/0 issues، second 3 reused/0 issues، وكل المصدر fixture صناعي.
- **Runtime smoke:** `npm run db:bootstrap:local` أكد DB موجودة `created=false`, schema 1, 3 roles/12 permissions/12 admin grants. تشغيل API المحلي رجع `/` 200، RTL وCSP صحيحين، و`/api/v3/setup/status` 200 مع `setupRequired=true`; أُوقف السيرفر بعد الفحص.
- **فحص بصري غير مكتمل:** مهارة `computer-use` قرأت تعليماتها ثم فشلت مرتين قبل التحكم برسالة `failed to start helper: The directory name is invalid. (os error 267)`. لم تُلتقط screenshot ولم يُسجل نجاح بصري.
- **T00/01/04 بعد إضافة الاعتمادات:** syntax 77؛ boundaries PASS (3 blocked paths/endpoints)؛ migration rehearsal 3 imported ثم 3 reused؛ baseline 152/152 fingerprints. DB bootstrap الحالي `created=false` و12 permissions/grants.

## خط الأساس المحلي
- التاريخ والبيئة: 2026-12-13، Windows محلي، الجذر C:\Users\Carlos.wok\Desktop\carlos-madar.
- Git/baseline: الفحص read-only؛ لم تُشغّل اختبارات V2 أو تطبيقات الجذر.
- أدوات: Node v24.21.0 وnpm 11.19.0 متاحان. PostgreSQL 18.7 binaries داخل `madar-v3/.tools/` وcluster مصطنع تحت `madar-v3/.local-data/`؛ Java غير موجودة في PATH. adb لم يُستخدم ولم تُحصَ أجهزة.
- اعتماد `@electric-sql/pglite` dev-only و`pg` داخل `madar-v3/` فقط؛ لا تثبيت في الجذر أو V2. PostgreSQL المحلي مربوط بـ127.0.0.1:55432 فقط. API server لم يبدأ؛ اختبارات API استخدمت handler مباشرة.

## بطاقة 00 و01 — T22: حدود الاختبار فقط
- المتوقع: منع أي هدف خارج madar-v3/، رفض أي URL خارجي أو منفذ V2، ورفض إعدادات Vercel/قاعدة بيانات موروثة.
- الفعلي: PASS لسيناريوهات T22 المحلية المصطنعة. الاختبارات تغطي رفض الأمر دون صلاحية خادمية، timeout لطلب معلق، retry بنفس operation ID، استعادة lease منتهي، receipt محفوظ دون إعادة إرسال، ورفض receipt مكرر مختلف. فشل SQLite قُلد عبر trigger داخل معاملة V3 اختبارية وأثبت rollback بلا إعلان نجاح. `npm run verify:boundaries` منع 3 مسارات و3 وجهات غير مسموحة، و`rg` على مجلدات التشغيل أظهر مسار `listen` المحلي وحده ولم يظهر عميل HTTP خارجي. `verify-baseline.mjs` أعاد تطابق 152 بصمة سابقة بعد التغييرات.
- الاختبار شغّل child process لملف API دون العلم --start-local؛ انتهى برمز 2 ورفض التشغيل قبل فتح منفذ. لم يبدأ server.
- الحدود: timeout/quota/recovery اختبارات محاكاة وليست انقطاع شبكة أو امتلاء قرص حقيقيًا. قاعدة PostgreSQL المحلية هي الخدمة الوحيدة التي بدأت، على loopback؛ لم يبدأ API أو LAN أو جهاز، ولم يتصل أي فحص بسيرفر/قاعدة خارجية. لم يُلتقط مرور نظام التشغيل.
- النتيجة الحالية: `npm test` = 72/72 (0 فشل)، `npm run check:syntax` = 58 وحدة، `npm run rehearse:migration` = PASS (استيراد 3 صفوف صناعية ثم reuse للثلاثة بلا issues أو زيادة)، `npm run verify:boundaries` = PASS (3 مسارات و3 وجهات)، `verify-baseline.mjs` = 152/152. PostgreSQL integration PASS على schema 150/1204/1770/322 واختبر auth/sync/audit والدليل وقراءته وتغيير الهوية والتاريخ والرواتب والخزنة والصيانة؛ قاعدة الاختبار المؤقتة حُذفت. API server بدأ مؤقتًا لاختبار root/assets على loopback ثم أُوقف؛ لم تُدخل جلسة دخول ولم تُلتقط صور واجهة.

## بطاقة 02 — تحقق الجرد الساكن
- المتوقع: ربط كل شاشة ومسار API بمصدر محلي وقرار V3، وحصر تعريفات الجداول والحقول والفهارس من المصدر النصي فقط.
- الفعلي: مولد `generate-source-inventory.mjs` أعاد 18 شاشة Cloud و20 شاشة `system/` و368 تسجيل Express و3 ملفات Cron و154 تسجيل API قديم. مقارنة فهرس 2026-12-11: 11 current-only و0 historical-only بعد إضافة ملفات Cron. مصفوفة لكل تسجيل ومصدره تولدت في `SOURCE-INVENTORY-LOCAL.md`.
- جرد schema النصي: 131 تعريف PostgreSQL و1346 عمودًا محللًا و216 فهرسًا؛ 59 تعريف `CREATE TABLE` في `system/src/db.js` و506 عمودًا معلنًا و37 إضافة `ensureColumn` مقروءة. لا قاعدة SQLite أو PostgreSQL فُتحت.
- الحالة: PASS لنطاق الجرد الساكن. لا يثبت runtime routes أو صلاحياتها أو schema الحية؛ تفاصيل متغيرة أو SQL ديناميكي تظل للمراجعة.

## خط حماية الشجرة
- `node .madar-development/verify-baseline.mjs`: PASS، تطابق 152 مسارًا سابقًا؛ كل مسارات العمل الجديدة حتى هذه النقطة تحت `.madar-development/` و`madar-v3/`.
- لم يُجر أي commit أو stage أو push، ولم يتغير HEAD أو الفرع.

## بطاقة 03 — PostgreSQL draft and client projections
- البيئة: PGlite داخل الذاكرة وPostgreSQL 18.7 محليًا على loopback؛ القاعدة المؤقتة منفصلة باسم عشوائي داخل cluster V3.
- الاختبارات: تشغيل أربع مسودات SQL كاملة في PGlite وPostgreSQL المحلي؛ العدد الحالي 150 جدولًا و1204 أعمدة و1770 قيدًا و322 فهرسًا. تحقق إدخالات هوية/صيانة/GPS/مخزون/دفتر، قيد الهاتف الوحيد ومحدد الدخول، payroll وtreasury/CIB integration، واستعلامات catalog. مولد الإسقاط ينتج manifest لأنواع PostgreSQL/Windows SQLite/Android Room.
- النتيجة وقت إعداد البطاقة: `npm test` = 50/50؛ `npm run check:syntax` = 34 وحدة؛ boundaries PASS (3 مسارات/3 وجهات محجوبة)؛ PostgreSQL local PASS؛ baseline 152/152. الإسقاط الحالي = 148/1189/1747/317.
- الحدود: الإسقاطات تصميم أنواع/أسماء وليست DDL قابلة للتشغيل في SQLite/Room. لا يثبت موازنة دفتر عبر خدمة أعمال ولا اكتمال كل تحويل حقلي؛ 1268 قرارًا و36 split و23 archive ما زالت للمراجعة. لا بيانات حقيقية أو أجهزة أو خدمة غير loopback.

## بطاقة 04 — synthetic importer slice
- البيئة: أربع مسودات V3 على PGlite وPostgreSQL محلي؛ المستورد يقبل in-memory synthetic manifest فقط ولا يقرأ path/URL.
- التنفيذ: `normalized-json-v1` يتطلب source/batch key صناعيين، target version، SHA-256 لحقل الجدول، وrule ID ثابتًا لكل جدول. كل import يمر عبر `transaction(callback)` واحدة. `migration_batch_tables` يسجل أعداد الصفوف والبصمة وتوزيع imported/reused/issues والاستثناءات المنقحة.
- توسعة التصنيف: `scripts/generate-migration-review-catalog.mjs` أنتج `db/design/SOURCE-REVIEW-CATALOG.json` ببصمة لخريطة المصدر الساكنة؛ 1889 صف حقل من V2 PostgreSQL وlegacy SQLite، 168 اسم جدول، و562 SAME-NAME-REVIEW / 1268 REVIEW-FIELD / 36 SPLIT-REVIEW / 23 ARCHIVE-REVIEW. لم يُحوّل أي من هذه الحالات إلى موافقة استيراد.
- الفعلي: clients/machines/employees فقط. الجداول الـ165 الأخرى المعروفة في الكتالوج أصبحت `REVIEW_TABLE` في manifest وقاعدة التقارير، وتُسجل أسماء حقول ومصدرها وحالات مراجعتها فقط؛ بيانات الصف لا تدخل الهدف أو دليل الفروق. اختبار PGlite مر على كل الجداول الـ165، replay بلا issue مكرر، وبصمة schema/content؛ اختبارات PGlite وPostgreSQL السابقة تثبت replay/no-duplicate ورفض schema/rule/batch المختلف وrollback بعد إدخال هدف جزئي.
- الحالة: IN_PROGRESS، وليس PASS كاملًا للبطاقة. بقية 1268 قرار حقل ومصادر الصيانة/المال/المخزون/الورشة لم تُحول؛ importer يصدر issues ولا يخمن. أحدث suite كامل 66/66.
- أضيف `scripts/rehearse-synthetic-migration.mjs` و`npm run rehearse:migration`: كل تشغيل ينشئ هدف PGlite جديدًا من مسودات V3 داخل الذاكرة، يستورد fixture built-in مرتين، ويتحقق من عدم زيادة clients/machines/employees أو الخرائط ومن عدم ظهور issues. لا يقبل مدخلات مصدر أو اتصالات. نجاح البروفة لا يثبت مطابقة مصدر تاريخي.

## بطاقة 05 — عقد العملية والمزامنة
- المتوقع: هوية من الجلسة فقط، permission على الخادم، عملية/إيصال واحدان لكل مفتاح، نتيجة مستقلة ومحدودة لكل عملية، وتراجع الكتابات الجزئية عند رفض قاعدة العمل.
- الفعلي: `operation-engine.mjs` يعيد التحقق من المستخدم والجلسة والجهاز والتطبيق والدور والصلاحية من جداول V3، يأخذ advisory transaction lock بمعرّف العملية، ويحفظ الpayload hash والإيصال والنتيجة والمعاملة معًا. يرفض payload authority/non-JSON/المختلف تحت نفس المفتاح، ويسجل التعارض أو اعتماد الأدمن دون عرض قيم الكيان. `operation-dispatcher.mjs` يقبل أوامر مسجلة مسبقًا فقط ويربط اسم الأمر بالبصمة. `POST /api/v3/sync/push` يستخدم principal من resolver خادم ويحد JSON بـ1MiB.
- الفعلي في الاختبار: كل الحالات السابقة على PGlite؛ ثم اختبار PostgreSQL 18.7 مؤقت فعلي عبر `pg.Pool` ثابت loopback اختبر rollback/savepoint، جلسات admin/rep، device approval، قيد الهاتف، وsync operation/replay داخل API handler. `applyOperation` وauth وimport تستخدم `transaction(callback)` مثبتة على client واحد. أضيف إيصال مقيد بـactor/device مع allowlist؛ 56/56 وحدة وsmoke PostgreSQL PASS.
- الحدود: يوجد سجل أوامر V3 ثابت للأجهزة/الرواتب/الخزنة/الصيانة؛ `apps/api/integrations.mjs` يركب الخدمات عند حقن DB، لكن API local start لا ينشئ Pool أو bootstrap تلقائيًا، فيرجع 503 لعمليات الدخول/المزامنة دون تكامل injected. لا parity harness كامل مع V2 ولا واجهات أعمال.
- تحديث إيصال العملية: `GET /api/v3/sync/operations/{operationId}` يرجع receivedAt/status وحقول نتيجة محددة فقط بعد resolver جلسة؛ الاستعلام يربط `actor_id` و`device_id` بالعملية، والعملية غير المرئية تعيد 404. PostgreSQL المحلي أثبت owner/device match ورفض مستخدم/جهاز مختلف.
- تحديث pull: `GET /api/v3/sync/pull?cursor=0&limit=25` يتطلب `sync.pull` ويعيد نتائج العمليات فقط بترتيب `sync_pull_events.cursor`، ضمن actor_id من الجلسة، مع صفحات حتى 100 وسياق استئناف لا يضم payload. يسجل `operation-engine.mjs` الحدث في معاملة الإيصال؛ replay لا يكرر الحدث. PGlite اختبر cursor والحد والنطاق وإخفاء payload، وPostgreSQL المحلي سحب حدث صيانة ورفض ظهور حدث الأدمن للمندوب.
- الحد: لا يسحب snapshots/التغييرات العامة للكيانات ولا أوامر منشورة لمستخدم آخر؛ لا قرارات conflict/approval ذرية. feed الحالة وحده لا يكفي لمزامنة كيانات V3.

## بطاقة 06 — الحسابات والأجهزة
- المتوقع: أدوار admin/operations/rep فقط، ربط منفصل بالموظف والتطبيق، device pending قبل الجلسة، إبطال جلسة/جهاز عند السحب، وتدقيق للقرارات الحساسة.
- الفعلي: `sessions.mjs` يستخدم scrypt بكلفة ثابتة وسياسة كلمة مرور 12–256 حرفًا، session token عشوائي 256-bit لا يخزن إلا SHA-256، انتهاء 8 ساعات افتراضيًا، جلب الدور والصلاحيات من DB، app-role allowlist، وجلسة admin-android عبر خادم مباشر فقط. إنشاء/سحب الجلسة داخل transaction ويعيد فحص الحساب/حالة الموظف/نسخة كلمة المرور قبل إصدار الجلسة. أضيف قيد فريد جزئي على الأجهزة المعتمدة لمندوب واحد. API الدخول/الخروج موجودة خلف تكامل auth injected؛ `device-approval.mjs` يطبق اعتماد/رفض/سحب ذريًا بإصدار وتدقيق.
- الفعلي في الاختبار: رفض قبل اعتماد الجهاز؛ login صحيح؛ role/permission من الجداول؛ رفض operations في تطبيق مندوب؛ حد جهاز واحد؛ اعتماد/رفض/سحب وإبطال الجلسة؛ رفض app/device/session غير صالح. PGlite، ثم تكامل auth/device approval فعلي على PostgreSQL محلي ببيانات مصطنعة.
- تقليل التخمين: `auth_login_attempts` يحفظ SHA-256 لمفتاح الدخول الطبيعي فقط؛ خمس إخفاقات خلال 15 دقيقة تقفل المفتاح 15 دقيقة. رسالة الخطأ لا تفرق بين المستخدم غير الموجود والموجود؛ نجاح بيانات الدخول يمسح العداد. اختبار PGlite وPostgreSQL المحلي أثبتا الحد والقفل وعدم زيادة السجل أثناء القفل.
- سجل النشاط: `GET /api/v3/admin/audit` يتطلب `audit.read` ودور admin وتطبيق إدارة مسموحًا، ويفلتر actor/entity/type/time مع cursor `(occurred_at,id)` وحد 20 سجلًا. يزيل مفاتيح password/token/secret/credential/authorization ويحول قيمة JSONB الأكبر من 8KiB لوصف بالحجم والبصمة. اختبار API/PGlite وPostgreSQL المحلي مر على سجل دورة الصيانة؛ المندوب رُفض 403.
- الحدود: لا واجهة إدارة حسابات/أجهزة أو audit viewer، ولا rate limiting/lockout ضد تخمين كلمات المرور، ولا تخزين آمن للرمز لدى تطبيق عميل حتى الآن؛ لا قاعدة دائمة أو جهاز حقيقي.

## بطاقة 08 — طابور محلي وSQLite مشفر، شريحة جزئية
- المتوقع: mutation والعملية في معاملة محلية واحدة، operation ID ثابت، تأخير retry، احترام dependencies، receipt منفصل عن تطبيق التغييرات، وحفظ العمليات عند فشل الاتصال.
- الفعلي: `src/sync/local-queue.mjs` يقدم enqueue/idempotency وdependencies وclaim lease وexponential backoff وrecovery وreceipt قبل النتيجة. `src/sync/encrypted-sqlite-queue.mjs` يحفظ العملية/المسودة/التغيير محليًا مشفرًا AES-256-GCM ويقيد الملف داخل `.local-data`؛ يربط callback التعديل والعملية بمعاملة SQLite واحدة ويصادق metadata عبر AAD. Offline finance يتحول لمسودة غير مرقمة، وتصنيف الخطر يأتي من command.
- الاختبار: 7 انتقالات/عمليات في MemoryQueueRepository و5 اختبارات SQLite و3 اختبارات لمزود Electron key mock، بمفتاح/موصل اصطناعيين؛ اختبار reopen واسترجاع العملية، عدم وجود نص payload بعمود ciphertext، transaction rollback عند فشل تعديل محلي، نفاد تخزين محاكى، ورفض تغيير status دون AAD صحيح. اختبار sync worker يحاكي transport معلقًا وabort/backoff ثم تطبيق receipt بالـoperation ID نفسه، ويعيد receipt محفوظًا دون إرسال جديد. اختبارات receipt تتحقق من entity والحقول المسموحة والحجم والتكرار المطابق ورفض تكرار مختلف. آخر suite كامل 50/50؛ check:syntax فحص 29 وحدة.
- الحدود: لم يُشغل Electron أو DPAPI الفعلي ولا مفتاح إنتاج؛ لا Room/Android أو نطاق أرقام Offline، LAN election، background worker أو UI/API عميل متصل. فشل التخزين محاكاة trigger وليس قرصًا ممتلئًا فعليًا؛ الاختبار لا يثبت حماية نظام التشغيل أو SYNC-01..03.

## بطاقة 14 — دورة الأجر، شريحة DB
- المتوقع: مطابقة أمثلة §08 بالقروش، عدم خصم السلفة نقدًا مرتين، توقف اليوم 31/التسوية غير المحسومة، واعتماد دفعات جزئية بلا تجاوز الخزنة أو المستحق.
- الفعلي: `calculator.mjs` مع `run-service.mjs` يحسبان كل موظف نشط من راتب مؤرخ ومعتمد، تاريخ بداية، وغياب/إضافي/بونص/خصومات؛ ينشئان snapshot للـrun. اعتماد admin يطبق السلف في advance events/instalments، ويثبت استحقاقًا متوازنًا مرة واحدة. `database-service.mjs` يسجل دفعات متعددة ويربط الخزنة والدفتر.
- الاختبار: `npm test` = 50/50، وPostgreSQL 18.7 المؤقت أثبت example 6100 جنيه من الحركات، أول قسط 1000، إيقاف الموظف الصناعي المستورد قبل استكمال تاريخ الراتب/البداية، replay للتجهيز والاعتماد، قيدًا متوازنًا، 3 دفعات 2000+1500+1600، منع overspend، وخزنة/تسويات متزامنة. دوال نقية تغطي أيضًا 3200 يوم 15، 10 أيام، 31 يدوي، وترحيل 900 من السلفة.
- الحدود: لا API لإنشاء تاريخ راتب/حضور/ساعات/تسوية أو تذكير/ملف موظف وتقارير/تصدير/واجهة؛ الموظفون الحاليون غير المحسومين يمنعون إعداد run. ما زال المبلغ لا يوزع على مراكز الأقسام.

## بطاقة 15 — الخزنة والدفتر وCIB، شريحة DB
- الفعلي: `treasury-service.mjs` يسجل قبضًا نقديًا ومصروفًا بفئة/مركز تكلفة، تمويلًا وإرجاعًا للحساب الرئيسي عبر clearing، وتسجيل CIB على الحساب الرئيسي أو الخزنة. `maintenance.cib-revenue.record` يوزع أقساط القروش حسب machine ID حتميًا، ويعد DISTINCT الماكينات ذات زيارة وأمر/كارت مكتمل في الشهر فقط. لا يتتبع رصيد الحساب الرئيسي ولا يخلط التمويل بالإيراد.
- الاختبار: smoke حقيقي على PostgreSQL loopback ضمن `npm test` (50/50): schema 148/1189/1747/315، دفعة/إعادة إرسال، expense/receipt/transfer، فشل سحب زائد، CIB بزيارتين لنفس الماكينة + آلة مكتملة ثانية + آلة pending، توزيع 10001 إلى 5001/5000 بوزن نصف لكل ماكينة، CIB عميل بلا خدمة بلا allocations، اختيار حساب البنك دون خزنة، وقيد journal متوازن. الخزنة النهائية اختُبرت بقفلين متزامنين.
- الحدود: لا شاشة تقارير دخل/ربح/تدفق/مراكز أو ربح أمر/قسم، شراء/مخزن/عهدة/مصروف أمر ومسار، عكس حركات أو إعادة توزيع شهر قديم. سياسات الحسابات وتصنيف الخصومات بحاجة مراجعة محاسبية، ولا يوجد chart-of-accounts bootstrap.

## بطاقة 11 — دورة صيانة CIB، شريحة سير العمل
- البيئة: PGlite لكل المسودات، ثم PostgreSQL 18.7 محلي بقاعدة مؤقتة وبيانات مصطنعة. API اختُبر باستدعاء handler داخل نفس المعاملة؛ لم يبدأ API server.
- التنفيذ: `src/maintenance/cycle-service.mjs` و`maintenance.*` commands في سجل V3. إنشاء دورة شهرية واحدة لعميل `CIB`، نشر منطقة/ماكينات مؤهلة لمندوب واحد، منع تضارب معرّف الكيان، وعدم تكرار الكروت عند إعادة الأمر. الماكينات ذات `effective_month` بعد شهر الدورة لا تدخل، والماكينة الجديدة ذات الشهر الحالي يمكن إضافتها لاحقًا.
- الزيارة: المندوب يُحل إلى employee من المستخدم داخل قاعدة V3؛ يبدأ من أي مكان ولا يوجد شرط geofence. الزيارة النشطة تمنع التوازي على الكارت، كل إنهاء يتطلب reason version فعال، no_access يسجل تصريحًا عند الحاجة ويبقي الكارت مؤجلًا، وprivate note تنشئ follow-up للشهر التالي ولا تظهر في سجل التدقيق العام. زيارة مكتملة بلا صور مسموحة في هذا النطاق؛ الأدمن يستطيع إعادة فتح الكارت بسبب موثق.
- الاختبار: PGlite غطى CIB-only، الشهر/المنطقة/المندوب، duplicate وidentity mismatch، ماكينة للشهر الحالي مقابل التالي، منع إسناد مندوب آخر، زيارتين، سبب مطلوب/فعال، التصريح، فصل العام عن الداخلي، follow-up، وإعادة الفتح. PostgreSQL المحلي تحقق من الدورة والنشر والتكرار والزيارة والتصريح والمتابعة وإعادة الفتح من خلال API handler؛ أحدث `npm test` = 66/66 وschema = 150/1204/1770/322.
- الحدود: لا واجهة دليل أو قراءة تاريخ الهوية، ولا إسناد/تبديل موثق للمندوب، لا مراجعة أدمن للأسباب، GPS أو صور أو رفع واستكمال، PDFs/PowerPoint/تقارير أو جهاز فعلي. البطاقة IN_PROGRESS فقط.

## بطاقة 10 — دليل الصيانة وقراءة الماكينات
- التنفيذ: أوامر `directory.client.create` و`directory.area.create` و`directory.site.create` و`directory.machine.create` تتحقق من الحالة وعلاقة العميل، مع تطبيع الكود ومنع ازدواج أسماء المناطق داخل العميل. تغيير الكود/الموقع يتطلب `baseVersion` وسببًا، ويرفع النسخة ويسجل القيم القديمة والجديدة في `machine_history`. المنطقة المحذوفة منطقيًا لا تقبل موقعًا جديدًا ويسمح بإعادة استخدام اسمها.
- القراءة: `GET /api/v3/maintenance/directory` للأدمن بصلاحية `directory.manage`؛ قائمة مختارة من clients/areas/sites/machines، بحث، نطاق client/area، cursor حسب UUID وحد أقصى 100. أعمدة الملاحظات والاتصال غير مشمولة.
- الاختبار: PGlite غطى التكرار حسب العميل، الموقع التابع لعميل آخر، soft-delete، تغييرات الكود/الموقع والتعارض. اختبار API غطى المصادقة والفلترة ورفض query المكرر وغير المعروف. PostgreSQL المحلي اختبر CRUD والتاريخ والقراءة من خلال handler. آخر `npm test` = 72/72، schema 150/1204/1770/322.
- الحدود: الواجهة الأولية غير مراجعة بصريًا، ولا قراءة machine_history من API أو تحرير عام، ولا إدارة تاريخ الأكواد السابقة وفق مصدر معتمد. بطاقة 10 IN_PROGRESS.

## بطاقة 09 — هيكل واجهة الويب V3
- التنفيذ: `apps/web/index.html` و`assets/app.css` و`assets/app.mjs`؛ صفحة عربية RTL، تسجيل دخول، shell أدمن لقوائم الدليل، الوضع الفاتح/الداكن وتفضيله، بحث Ctrl+K، الفلاتر وصفحات cursor، نماذج create وأوامر تغيير كود/موقع الماكينة. API يخدم assets من same-origin بقائمة مسارات ثابتة وCSP، و`GET /api/v3/auth/me` يرجع حقول profile allowlist. access token في ذاكرة الصفحة؛ لا يحفظه المتصفح محليًا.
- الاختبار: `test/api/web-assets.test.mjs` يثبت صفحة HTML وأصول JS وترويسات CSP ورفض path غير معتمد، ويثبت profile projection دون token/password. `npm test` 72/72 و`check:syntax` 58 module. سلوك directory مفحوص عبر API/PGlite/PostgreSQL.
- التحقق الناقص: مشغل `node_repl` فشل مرتين قبل معاينة browser برسالة invalid directory name؛ لم تُراجع المقاسات/القص/RTL/wide-mobile/dark-light ولم تُحفظ screenshot. API default بلا DB adapter لذا login لا يعمل في التشغيل العادي.
- الحدود: لا dashboard بمؤشرات حقيقية، ولا بقية الأقسام، drafts/autosave/tabs/notifications/export/column customization، ولا role views غير admin، ولا تشغيل database/bootstrap. Card 09 IN_PROGRESS.
## T01–T21
- غير مكتملة: توجد اختبارات وحدات للعقد والجلسات والأجهزة وحساب الأجر، لكن مصفوفة القبول الوظيفي والتكامل والبصري والعملاء والأداء على 10 مستخدمين لم تُنفذ.
- فحص البصمات في BASELINE.md دليل على حفظ تغييرات المستخدم، وليس اختبار قبول لميزات V3.

## بطاقة 07 — دليل الشريحة الأولى (استُكملت بعدها خدمة النقل)
- الشريحة الأولى أنشأت `encrypted-local-file-store.mjs` و`file-metadata-service.mjs` للتخزين AES-256-GCM وفهرس DB dedupe وversion/location/ingest. تفاصيل التنفيذ الأحدث واختبار النقل والروابط وDPAPI والمحددات موجودة في تحديث Card 07 بأعلى هذا الملف و`docs/LOCAL-FILE-STORE.md`.
- نتيجة الشريحة الأولى كانت جميع الملفات `scan_state=pending`; هذا ما زال القيد الفعلي حتى اليوم لأن scanner وworkflow قبول النتيجة غير موجودين. لا تدّعِ اكتمال البطاقة أو MNT-03.


## ملحق نتائج التشغيل الحالي — 2026-12-14
- `npm test -- --test-concurrency=1`: 150/150، 0 فشل/تخطٍ، 132.6 ثانية.
- `npm run test:postgres:local`: PASS، 154/1290/1917/347. `npm run check:db-schema`: 1/1 PASS. `npm run check:syntax`: 137 وحدة. `npm run verify:boundaries`: PASS، 3 paths/3 endpoints.
- `npm run rehearse:migration`: 3 imported/3 reused/0 issues. `npm run rehearse:recovery:local`: 155/1292/1920/348، cleanup PASS. `npm run rehearse:web-ui:local`: 11 لقطة، 1440×960 و390×844، RTL/no overflow، 0 browser errors.
- `verify-baseline.mjs`: 152/152. منافذ 4173/4174 أُغلقت بعد البروفات. حزمة التسليم: 255 ملفًا/254 hash صحيحًا، كل 165 ملف مصدر مطابق، لا links مكسورة أو ملفات فارغة/محظورة.

## نقطة التحقق الحالية — 2026-12-14، Android Cards22–23
- npm test -- --test-concurrency=1: 154/154 PASS، بلا فشل أو تخطٍ؛ شمل اختبارات المشروع وتكامل PostgreSQL المحلي المعزول بمخطط 154 جدولًا / 1290 عمودًا / 1917 قيدًا / 347 فهرسًا.
- npm run check:syntax: PASS، 143 وحدة. npm run verify:boundaries: PASS، ثلاثة مسارات وثلاث وجهات محجوبة، bind محلي ثابت 127.0.0.1:4174. npm run check:db-schema: 1/1 PASS. npm run rehearse:migration: 3 imported أول مرة، 3 reused في الإعادة، 0 issues، fixture صناعي فقط. verify-baseline.mjs: 152/152 بصمة مطابقة.
- Android build: assembleRepDebug, assembleAdminDebug, assembleRepDebugAndroidTest, assembleRepRelease, assembleAdminRelease PASS؛ debug APKs فقط قابلة للمراجعة على emulator. مخرجات release غير موقعة وغير مرفقة. Instrumentation 2/2 PASS: Room transaction rollback وAES-GCM tamper rejection/content digest.
- Android UI smoke: PASS لتطبيقَي com.madar.v3.rep.test وcom.madar.v3.admin.test على emulator-5554 API36 x86_64؛ لقطة دخول نظيفة لكل تطبيق، لا ANR. إعداد emulator=1GB/نواتين لتجنب نفاد ذاكرة المضيف. لا اختبار هاتف فعلي.
- بروفة recovery السابقة: PostgreSQL 18.7 محلي مؤقت، 155/1292/1920/348 مع تنظيف قاعدة وdump الاختبار. بروفة الويب: 11 لقطة desktop/mobile و0 أخطاء browser/HTTP. لا تغني هذه الأدلة عن قبول مالك أو source reconciliation.
- الأدلة Android تحت madar-v3/.artifacts/android/ وتقاريرها JSON. يُعاد نسخها إلى MADAR-V3-DELIVERY مع صور rep/admin. Cards22–23 جزئيتان؛ لا API/sync أو إدارة حية أو اختبار أجهزة.
- سجل تاريخي قبل إضافة اختبار Card04: evidence/full-test-2026-12-14-android-final.log، 154/154 PASS؛ أحدث نتيجة 155/155 موثقة في بداية هذا الملف.



## 2026-12-15 — Card25 admin diagnostics slice and full verification
- npm test -- --test-concurrency=1: 171/171 PASS، 0 failed / 0 skipped. يشمل service/API tests لـstrict allowlist، إعادة التنقيح، import idempotency، admin permissions، status transitions، resolution note redaction وaudit history. الاختبارات تستخدم بيانات صناعية وPostgreSQL مؤقتًا محليًا عند الحاجة فقط؛ لا V2/Ubuntu.
- node scripts/check-syntax.mjs: 156 modules PASS. node scripts/verify-boundaries.mjs: PASS، 3 blocked paths و3 blocked endpoints مع bind 127.0.0.1:4174. node .madar-development/verify-baseline.mjs: 152/152 مسارًا سابقًا مطابقًا.
- UI rehearsal: 14 screenshots بين 1440px و390px، 0 browser/HTTP errors، وكل scroll/client widths تطابق viewport؛ اختبار استيراد تشخيص Windows صناعي ومراجعته وحله مع audit history.
- تفاصيل الجولة في evidence/diagnostics-admin-verification-2026-12-15.json وevidence/web-ui-visual-review-2026-12-15.json. لا runtime لجهاز Android، ولا قبول شامل §13.


## 2026-12-15 — Card04 هدفان مستقلان وcatalog review coverage
- بروفة migration أعادت إنشاء schema على هدفي PGlite منفصلين؛ 3 imported ثم 3 reused في كل هدف، بلا issues أو duplicate source maps.
- من كتالوج 168 جدولًا، تم اختبار الجداول الـ165 التي لا تملك قاعدة معتمدة: كلها بقيت review-only، و165 issue ثابتة بعد replay في كل هدف، بلا قيم probe حساسة.
- focused tests: 6/6 PASS. npm test -- --test-concurrency=1: **171/171 PASS**، 0 failed/skipped؛ syntax156، boundaries PASS، baseline152/152.
- الدليل evidence/card04-isolated-migration-rehearsal-2026-12-15.json. غياب snapshot التاريخي ومصفوفة mappings معلن؛ لا إثبات للمصالحة الحقيقية.

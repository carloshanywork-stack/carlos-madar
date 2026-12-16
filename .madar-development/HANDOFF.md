# MADAR V3 — تسليم العمل والاستئناف

## أحدث نقطة — 2026-12-16، Card25 releases ومعاينة static
- شريحة إدارة الإصدارات مربوطة بالجداول الموجودة `releases` و`release_targets` وبصلاحية `devices.manage` الحالية؛ لا schema/migration/data changes. الاختبارات الجديدة للخدمة وAPI جزء من suite.
- build preview: `madar-v3/scripts/build-vercel-preview.mjs` ← `.artifacts/vercel-preview`; شريط RTL يعلن بوضوح أن كل البيانات صناعية. الـshim لا يتصل بالخادم أو DB ولا يحتفظ بأي write.
- التحقق: suite كاملة **218/218 PASS**، syntax **189 modules PASS**، boundaries PASS، Playwright static preview **29 check PASS / 0 errors / 0 horizontal overflow** بما فيها تفاصيل الرواتب/ملف الموظف/مراكز التكلفة، والدليل `evidence/vercel-static-preview-rehearsal-2026-12-16.json`.
- baseline: fingerprints السابقة لم تُظهر فرقًا، لكن verifier فشل بسبب أن SHA الـHEAD المثبت فيه `7bf30cbe…` أقدم من checkout الحالي `30f171145…`. لا تُغيّر baseline لمجرد إسكات التنبيه دون قرار واعٍ.
- Card25 تظل IN_PROGRESS كبطاقة كلية (تسجيل الأجهزة/توزيع التحديثات/Android runtime واعتماديات 21–24 مفتوحة). Card04 ما زالت محجوبة بمصدر تاريخي/مصفوفة معتمدة. Android بلا جهاز، LAN/NSIS التفاعلي والسياسات المالية غير محسومة. لا تدّعِ V3 كاملة أو RC تشغيلية.
- محاولة Vercel CLI رجعت `login_required` (saved login expired)، ولم تنشئ deployment أو URL. أعد تسجيل الدخول من حساب المالك ثم أعد `vercel deploy ... --temporary --yes --json`؛ تحقق من الرابط الحي وبلغ المالك بضرورة claim خلال 60 دقيقة للحفاظ عليه.

## أحدث نقطة — 2026-12-15، ترشيح تذبذب GPS للعرض وإصلاح خدمة الوحدة
- أُضيف `madar-v3/apps/web/assets/gps-track-presentation.mjs` ويُستخدم في `renderGpsTrack` للعرض فقط: التقسيم عند فجوة >300ث ثم تجميع نقاط التذبذب <12م لكل مقطع دون تعديل النقاط الأصلية. `apps/api/server.mjs` أصبح يخدم `/assets/gps-track-presentation.mjs` من allowlist الثابت.
- سبب فشل بروفة الويب الأولى كان 404 للوحدة الجديدة فعطل تحميل module graph قبل نموذج أول أدمن. أضيف اختبار regression يجلب كل relative import في `app.mjs` ويتأكد من 200/JavaScript/nosniff.
- التحقق: focused **8/8 PASS**؛ full serial suite **213/213 PASS** (308977ms)؛ syntax **185**؛ boundaries PASS؛ baseline **152/152**؛ UI rehearsal **23 لقطة، 0 browser errors/overflow** مع تثبيت عرض جلسة صناعية: **11 نقطة خام** في الصف مقابل **2 segments / 4 vertices** في SVG. التقرير `evidence/web-ui-visual-review-2026-12-15-549dd19a.json` ولقطة `evidence/2026-12-15-web-ui-549dd19a-gps-routes-desktop.png`؛ الدليل `evidence/gps-jitter-presentation-2026-12-15.json`.
- **الخطوة التالية:** استمر في أول مطلب مستقل قابل للتحقق؛ لا تُعلن Android runtime أو Card04 أو RC دون جهاز/لقطة ومطابقات معتمدة. التغييرات ما زالت غير ملتزمة وغير مدفوعة.

## نقطة سابقة — 2026-12-15، تكامل رفع صور Android
- بعد full suite **208/208 PASS** وWindows Defender UI rehearsal، فُحص تدفق الصور وظهرت عيوب contract وتشغيل: wrong init fields، parse transferId wrong key، link role invalid، وعدم تنفيذ upload أصلًا من `SyncQueueWorker`.
- تم إصلاح transport لمطابقة API والـresume offset/operation IDs الحتمية، اختيار `before`/`after` صريح من المستخدم، Room migration additive 1→2 لحفظ role، وفك encrypted photo في ذاكرة محدودة للتحقق ثم upload chunks. لا plaintext temp، ولا delete للأصل المشفر، والخادم يبقي scan-pending بعد upload.
- أضيف اختبار loopback HTTP فعلي بخادم `ServerSocket` صناعي داخل JVM: يختبر resume من offset غير صفري، كل chunks، complete/fileId، ثم link لدور الصورة. الاختبار نجح لكل flavor في build؛ لا خدمة خارجية.
- `npm run build:android:local`: PASS؛ **31/31 unit** rep وadmin، debug وAndroidTest compile وunsigned release PASS. APK SHA-256 الحالي: REP `142127589A9695B1A9F02098E4127B9622900EADEF4C5A125C693F7FBD5B67A3`، ADMIN `9D7AA95F1B2F62FD54CFF230E5CC18F8D29828984E87A8C964E636A4750586C7`. `check:syntax`183، boundaries PASS، baseline152/152.
- Runtime camera/Room migration/Keystore/process-death لم يُختبر، ولا جهاز/AVD متاح. Card07/22 لا تزالان IN_PROGRESS. الـHTTP test هو local JVM loopback وليس Android أو API server حقيقيًا.
- **الخطوة التالية:** استمر في فجوة مستقلة، واجمع اختبار runtime عند توفر جهاز مصرح به؛ لا تخلط loopback/build pass مع التشغيل الفعلي.

## أحدث نقطة استئناف — 2026-12-15، دورة مراجعة المحتوى المحلي للمرفق
- تُشغّل V3 على Windows `Microsoft Defender AMSI` لفحص البايتات المفكوكة في الذاكرة، دون كتابة plaintext temp. health gate يتطلب Defender/AM service/real-time وتوقيعات ≤7 أيام. أي provider unavailable أو timeout أو نتيجة غير معروفة/تغير مصدر يبقي الملف pending؛ لا manual attestation.
- `GET /api/v3/admin/files/pending-scan` و`POST /api/v3/admin/files/:id/scan` محميان بالأدمن. clean يكتب accepted + `file_operations` + `audit_log` ذريًا؛ detected يكتب rejected ويعزل location. اختبار workflow يثبت pending يمنع التنزيل، ثم clean يجعل linked download متاحًا؛ synthetic detected branch quarantines.
- **الاختبارات:** focused files/API **7/7 PASS**؛ بروفة Windows/Defender فعلية: 23 screenshot و0 browser errors/overflow؛ لقطة `evidence/2026-12-15-web-ui-8f706e6e-defender-file-review-accepted-desktop.png` والتقرير `evidence/web-ui-visual-review-2026-12-15-8f706e6e.json`; syntax183 وboundaries PASS وbaseline152/152.
- full serial suite بعد إدخال scanner اكتملت: **208/208 PASS**. الدليل الشامل `evidence/card07-content-review-2026-12-15.json`.
- **الخطوة التالية حينها:** استكمال Android attachment sync؛ اكتمل جزء العقد/الرفع واختبار JVM لاحقًا كما في أحدث نقطة أعلى الملف. هذه نتيجة فحص محلي وليست ضمانًا مطلقًا؛ لم تُستخدم حمولة malware ولم يُختبر Android runtime.

## أحدث نقطة استئناف — 2026-12-15، واجهة معاينة سجلات الملفات غير المرتبطة
- داخل مركز صحة النظام أضيف زر وجدول معاينة، موصولان بـ`GET /api/v3/admin/files/unlinked?limit=1..100`. سجل التدقيق الصناعي أُدخل إلى قاعدة rehearsal مؤقتة فقط، واستُخدم المسار من الواجهة الحية في بروفة المتصفح.
- **22 screenshot PASS، 0 browser errors/overflow**؛ `file-transfer-service` + `file-transfers API` **5/5 PASS**، full serial suite **206/206 PASS**، syntax181، boundaries PASS، baseline152/152. لقطة: `.madar-development/evidence/2026-12-15-web-ui-unlinked-file-preview-desktop.png`. الدليل التفصيلي `evidence/card07-unlinked-file-preview-2026-12-15.json`.
- المعاينة index-only: تستبعد كل مراجع الأعمال والروابط المحذوفة، لا تفحص القرص، وتظهر `deletionEligible=false`. لا حذف/تعديل.
- **الخطوة التالية:** مواصلة مراجع المرفقات/المزامنة. التنظيف المادي يتطلب تصميم الاستعادة والمصالحة أولًا.

## أحدث نقطة استئناف — 2026-12-15، إصلاح idempotency لرفع المرفقات
- في `madar-v3/src/files/file-transfer-service.mjs` أصبحت إعادة استعمال `operationId` تتطلب تطابق `displayName` كذلك، وإلا ترفض بـ`FILE_TRANSFER_ID_REUSED`. الاختبار يثبت قبول replay المطابق ورفض اسم مختلف على نفس بصمة/حجم الملف.
- التحقق لهذه الشريحة: transfer service **3/3 PASS**، syntax **181**، boundaries PASS، baseline **152/152**. لم تُعد suite الكاملة بعد هذا التغيير.
- Card07 باقية IN_PROGRESS: لا scanner/approval موثوق، ولا واجهة مرفقات متكاملة أو sync Android أو إدارة orphan blobs. ملفات SALE تبقى كما في النقطة أدناه؛ لا سياسة ائتمانية/ضريبية مستحدثة.
- **آخر نقطة:** idempotency guard للمرفقات. **الخطوة التالية:** متابعة gaps مستقلة في V3 فقط، ثم full regression عند تجميع تغييرات مناسبة وتحديث الدليل؛ لا تعديل V2 أو Git stage/commit/push.

## أحدث نقطة استئناف — 2026-12-15، إكمال شريحة SALE-02/03 والتحقق الشامل
- SALE-02/03: أضيفت reminders محلية مخزنة مرة واحدة لكل فاتورة متأخرة (بدون إرسال خارجي)، عكس إلغاء منشور مع مردود/محتفظ به وتكلفة الأمر وسجل إصدارات، مراجعة مستند غير مالية بعد السداد، وفاتورة إضافية مرتبطة بعد السداد. كشف العميل وPDF يعرضان المردود كحركة مستقلة ويحسبان الرصيد الصافي، وإصدارات الفاتورة قابلة للاستعراض والتنزيل برقم النسخة؛ تقرير ربح الأمر يستخدم أحدث snapshot فقط ويحسب الإيراد المحتفظ به بعد الإلغاء.
- حدود المحاسبة المعلنة: إلغاء الفاتورة ذات الضريبة يفشل مغلقًا حتى اعتماد معالجة الضريبة؛ التذكير داخلي فقط؛ لم تُضف بعد تسوية صريحة قابلة للتطبيق لائتمان العميل أو تصحيح مالي للفاتورة (المراجعة تغيّر أوصاف البنود فقط). يلزم اعتماد محاسبي قبل أموال حقيقية.
- التحقق بعد هذه الجولة: focused sales/docs/API/workshop **13/13 PASS**، full serial suite **205/205 PASS**، syntax **181 module PASS**، boundaries PASS، baseline **152/152**، UI rehearsal **21/21** و0 browser errors، وpackaged Windows rehearsal PASS. local Windows rehearsal skipped safely لأن 4174 مشغول؛ لم يُرسل أي طلب. الدليل `evidence/sale-02-03-lifecycle-2026-12-15.json`.
- لا تزال Cards 04–31 بدرجاتها المسجلة؛ Card04 التاريخية بلا snapshot/mappings، وأجهزة Android وLAN/installer التفاعلي وCard28–30 غير مثبتة. لا تعلن اكتمالًا أو RC، وواصل المتطلبات المستقلة ضمن `madar-v3/`.
- لا تستخدم subagents أو خارج Windows. لا تلمس `madar-v2/`, `system/`, Ubuntu أو `main`، ولا stage/commit/push.

## نقطة سابقة — 2026-12-15، PAY-01/02 + تقرير FIN-02 جزئي
- الحالة الحية أدق من نقاط الملف التاريخية: payroll admin backend/API/UI موجود بالفعل، وأضيف له اختبار تكامل PGlite شامل؛ الـfinance profitability service/API/UI جديدة ومركّزة الاختبار. focused **2/2 PASS** وsyntax للتغييرات **PASS**.
- الملفات الرئيسية: `madar-v3/src/payroll/payroll-admin-service.mjs`, `madar-v3/test/payroll/payroll-admin.test.mjs`, `madar-v3/src/finance/finance-report-service.mjs`, `madar-v3/test/finance/finance-report-service.test.mjs`, `madar-v3/apps/api/{integrations.mjs,server.mjs}`, `madar-v3/apps/web/assets/app.mjs`.
- التغطية المالية: P&L من قيود المرحلة، خزنة فعلية، invoice allocation/receivables، cost centers مع payroll وoverhead، وربح مباشر للأوامر بربط invoice snapshot والكلفة المباشرة المثبتة. التقرير ليس رأيًا محاسبيًا؛ المخططات/المراكز/الحسابات والتوزيعات تحتاج اعتمادًا. الاختبارات لا تمثل بيانات أو أموال حقيقية.
- **الخطوة التالية بالترتيب:** 1) full serial `npm test -- --test-concurrency=1` و`npm run check:syntax`; 2) `npm run rehearse:web-ui:local` بعد تغييرات payroll/finance؛ 3) إضافة SALE-02/03 (statement PDF، overdue reminders، allocation UI، overpaid، cancel/reversal/return/revision/additional invoices) باختبارات معزولة؛ 4) متابعة ملفات/sync؛ 5) مزامنة حزمة التسليم وتوليد manifest جديد بعد استقرار الكود.
- لا تستخدم subagents أو خارج Windows. لا تلمس `madar-v2/`, `system/`, Ubuntu أو `main`، ولا stage/commit/push. الفرع/HEAD ما زالا `feat/cloud-neon-vercel` / `7bf30cbe1a9601fa09958481f91f84aa589a13bc`.
- متابعة SALE: أضيف كشف عميل PDF وoverdue list endpoint/واجهة، وتوزيع تحصيل oldest-first قابل للتعديل. focused sales/docs routes PASS وبروفة UI 21/21. **إعادة full suite لازمة بعد آخر التعديلات**؛ status `overpaid` والمرتجعات/العكس/الإصدارات الإضافية لم تُنفّذ. لا يوجد persisted reminder scheduler أو outbound sending.
- إعادة الانحدار تمت: serial `npm test` **201/201 PASS**، syntax **181 module PASS**، boundaries + baseline PASS، web rehearsal 21 screenshots PASS بعد تغييرات SALE. لا توجد أوامر npm عامة `check`/`build` في package V3.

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


## استكمال وتكامل رئيسي — 2026-12-15
- **قاعدة عرض تجريبية معزولة (`madar_v3_demo`)**: أُضيف `madar-v3/scripts/seed-demo-local.mjs` وأُنشئت القاعدة المعزولة على PostgreSQL المحلي `127.0.0.1:55432` (idempotent، دون لمس `madar_v3_local` أو V2): 3 أقسام، 10 موظفين وحسابات (2 أدمن، 5 مندوبين، 3 ورشة)، 30 عميلًا، 20 منطقة، 60 موقعًا، 500 ماكينة، 12 شهر صيانة، 10 حسابات محاسبية، 12 فترة مفتوحة، 500 حركة خزنة، 150 فاتورة، و100 عرض سعر معتمد مرتبط بـ100 أمر ورشة. الدليل `madar-v3/docs/DEMO-ENVIRONMENT.md`.
- **ربط تطبيق Windows والـAPI بالقاعدة المعزولة (معالجة `AUTH_NOT_CONFIGURED`)**: حُدّث `src/db/local-runtime-database.mjs` لدعم `MADAR_V3_LOCAL_DB_NAME` المقيد بـallowlist (`/^madar_v3_[a-z0-9_]{1,32}$/`)، وحُدّث `apps/windows/main.cjs` و`apps/api/server.mjs` (`--demo-db`). اجتاز `rehearse:windows:local` (PASS).
- **خدمات وواجهات جديدة**:
  - مركز صحة النظام (Phase 27): `src/system/health-center-service.mjs` + `GET /api/v3/admin/health-center`.
  - محرك وضع الطوارئ والمنسق المؤقت لـWindows (Phase 24): `src/sync/emergency-coordinator.mjs`.
  - واجهات لوحة القيادة والمبيعات/الفواتير (مع طباعة A4) والخزنة وأوامر الورشة وصحة النظام: `src/dashboard/overview-query-service.mjs` + `apps/web/assets/app.mjs` و`app.css`.
- **نقل مزامنة Android الحقيقي**: أُضيف `V3SyncTransport.java` وحُدّث `SyncQueueWorker.java` مع `V3SyncTransportTest.java`. نجح `npm run build:android:local` بالكامل (**22/22 rep**, **22/22 admin**, debug + AndroidTest compile + unsigned release).
  - `MADAR-REP-3.0.0-rc.0-test.apk` (12,650,109 بايت، SHA-256 `379D001CCF4A21EB66D204861F7A3A8C8593A970EEEF301ED81FA73E546DE8C2`)
  - `MADAR-ADMIN-3.0.0-rc.0-test.apk` (12,650,109 بايت، SHA-256 `073F966272D4872A92D028B2392E859E42F03DD5B743AB90702520469C4568F7`)
- **التحقق**: اختبارات الوحدات والتكامل الجديدة **6/6 PASS** + `live-demo-e2e.test.mjs` **PASS (509ms)** + `check:syntax` (**166 وحدة PASS**) + `verify:boundaries` (**PASS**) + `rehearse:recovery:local` (**PASS**، 155/1292/1920/348 وتنظيف كامل) + `rehearse:windows:local` (**PASS**).
- **القيود المتبقية**: إعادة بناء `build:windows` تعثرت بخطأ `TypeError: fetch failed` داخل `electron-builder` (المثبت السابق `142,078,331 بايت` محفوظ دون تغيير). لم يُنفذ Android runtime على جهاز فعلي، والمصالحة التاريخية في Card04 ما زالت تحتاج snapshot وموافقات mapping، و`madar-v2/` و`system/` لم يُلمسا.


## أحدث تقدم — 2026-12-15، Card08 تزامن العمليات
- أضيف `test/sync/operation-engine.test.mjs` لاختبار PGlite، واختبار PostgreSQL loopback داخل القاعدة المؤقتة: **10/10** هويات مندوب منفصلة و10 backend sessions/handlers متداخلة، وكل مندوب سحب نتيجته وحدها. عمليتان على نفس الماكينة والإصدار حفظتا `applied` و`conflict` دون دمج صامت. المركّز **11/11 PASS**.
- full suite الحالية **176/176 PASS** خلال **219863ms**؛ syntax159، boundaries PASS، baseline152/152. الدليل `evidence/card08-ten-representative-concurrency-2026-12-15.json`.
- حد الإثبات: PostgreSQL محلي مؤقت على loopback، وليس إنتاجًا أو شبكة/أجهزة حقيقية؛ الاختبار لا يثبت throughput إنتاج. التغيير test-only داخل `madar-v3/`؛ لا تغيير installer.
- حزمة التسليم متزامنة ومتحقق منها: 433/433 ملفًا وبصمة، 232/232 مصدرًا مطابقًا، وكل قوائم الأخطاء فارغة؛ الدليل `evidence/delivery-validation-2026-12-15.json`. استمر في أول الأعمال المستقلة المتبقية؛ Card04 ما زالت تحتاج snapshot تاريخيًا ومصفوفة mappings معتمدة، ولا تتجاوز ذلك بالتخمين.

## أحدث تقدم — 2026-12-15، Card06 تنظيف rate-limit rows
- `src/auth/sessions.mjs` يحذف hashes لمحاولات الدخول بعد انتهاء نافذة الـ15 دقيقة وانتهاء القفل، مستفيدًا من فهرس `updated_at`. focused auth **8/8 PASS**، full suite **175/175 PASS**، syntax159، boundaries PASS، baseline152/152.
- الدليل `evidence/auth-login-attempt-expiry-cleanup-2026-12-15.json`. لا IP/source throttle؛ لا تغييرات خارج `madar-v3/` و`.madar-development/` وحزمة التسليم.
- أُعيد بناء Windows بعد التغيير: **142,078,331 بايت**، SHA-256 `87E4D2C6A969B755306AD116B547274207B7B252F6D680B75B27B9B239AF111F`؛ `build:windows` وsource/packaged smokes PASS. المثبت السابق 142,078,490-byte محفوظ باسم `MADAR-V3-Setup-pre-auth-expiry-cleanup-2026-12-15.exe`.
- حزمة MADAR-V3-DELIVERY الحالية: **432/432 ملفًا وبصمة؛ 232/232 source mirror**، بلا missing/extra/mismatch أو broken links أو empty/prohibited files؛ التفاصيل في `evidence/delivery-validation-2026-12-15.json`.
- أول blocker كلي لا يتغير: Card04 reconciliation التاريخي بلا snapshot/mappings مصرح بها؛ Android runtime بلا جهاز/AVD. تابع المستقل فقط ولا تلمس V2 أو Ubuntu.

## أحدث تقدم — 2026-12-15، Card05 قائمة مهام المندوب
- خدمة/API `GET /api/v3/rep/maintenance-work` تقرأ فقط بطاقات العمل المفتوحة المسندة للموظف المرتبط بجلسة المندوب، بصفحات keyset وصلاحية `maintenance.work.read` وإسقاط بيانات آمن. الدليل `evidence/card05-assigned-work-2026-12-15.json`.
- suite أُعيدت في جلسة الاستئناف: **175/175 PASS**، 0 failed/skipped، 149790ms؛ syntax **159 module PASS**؛ boundaries PASS؛ baseline **152/152**. PostgreSQL المحلي المؤقت اختبر API المصادق عليه، وPGlite يرفض علاقات site/area العابرة لعميل آخر.
- لا يُعد هذا Android/Windows offline client أو global entity pull payload/snapshots؛ المزامنة والتكافؤ الشامل مع V2 ما زالا جزئيين. تابع Card05 و08 ببيانات V3 صناعية فقط.
- بناء tenant ownership في Card05، **142,078,490 بايت**، SHA-256 `9E0941F34C0AC180A43EC9CDD8012B10D3D75B82958FFCD127293548870C777B`؛ أُرشف قبل بناء Card06. installer نفسه لم يُشغّل/يُثبّت. الدليل `evidence/windows-card05-ownership-rebuild-2026-12-15.json`.
- حزمة MADAR-V3-DELIVERY بعد المزامنة: **429/429 ملفًا وبصمة؛ 232/232 source mirror**، بلا missing/extra/mismatch أو broken links أو empty/prohibited files. الدليل `evidence/delivery-validation-2026-12-15.json`. أُدرج المثبت السابق في manifest وحُفظت نسخة التحقق الحالية.
- لم تُفتح قاعدة V3 المحلية الدائمة ذات fingerprint قديم. لا V2/Ubuntu أو stage/commit/push/deployment/cutover.

## أحدث تقدم — 2026-12-15، بروفة ترحيل مستقلة
- شغّل scripts/rehearse-synthetic-migration.mjs على هدفَي PGlite مستقلين: كل هدف يستورد 3 سجلات صناعية، يعيدها بلا ازدواج، ويصنف 165 جدولًا بلا mapping معتمد كـreview-only. الدليل evidence/card04-isolated-migration-rehearsal-2026-12-15.json.
- Full suite 171/171 PASS؛ focused migration 6/6؛ syntax156؛ boundaries PASS؛ baseline152/152.
- لا تُعلن مطابقة التاريخ الحقيقي: لا snapshot أو mappings معتمدة. Card04 IN_PROGRESS لنطاق reconciliation، لكن DB-02 للـsynthetic engine/replay موثق. استمر في عقود Card05 المستقلة ببيانات V3 صناعية، وابقِ Card28/التسليم النهائي مفتوحين.
- حزمة MADAR-V3-DELIVERY قيد تحديث المصدر/الأدلة والمصفوفة؛ العدد النهائي يؤخذ من validator. لا V2/Ubuntu أو stage/commit/push/deployment/cutover.

## أحدث نقطة استئناف — 2026-12-15، Card25 admin diagnostics
- أُنجزت شريحة قراءة ومراجعة تقارير التشخيص داخل V3: استيراد JSON يدوي allowlisted ومنقح مجددًا، admin-only permissions، status transitions مع resolution note منقحة، وaudit_log. الدليل evidence/diagnostics-admin-verification-2026-12-15.json.
- التحقق: full suite 171/171 PASS، syntax 156، boundaries PASS، baseline 152/152؛ واجهة الويب 14 لقطة / 0 أخطاء browser أو HTTP، import → reviewing → resolved + history.
- Card25 تظل IN_PROGRESS؛ Android لا runtime بلا جهاز/AVD، ولا تسجيل أجهزة أو updates/distribution. Card21–24 لم تكتمل.
- محرك Card04 اجتاز بروفة DB-02 الصناعية؛ المصالحة التاريخية تظل غير مثبتة وتمنع Card28. استمر في عقود Card05 المستقلة ببيانات V3 صناعية، ولا تخمّن أو تتصل بـV2/Ubuntu.
- عند نقطة Card25 السابقة كان تحقق MADAR-V3-DELIVERY 421/421 و229/229؛ تحقق 427/427 و232/232 المذكور في سجل Card05 الأول كان قبل tenant hardening وإعادة بناء installer. الحزمة تظل جزئية بسبب Card04 والاعتماديات والأجهزة وبوابات §13؛ لا stage/commit/push أو deployment/cutover.

## Card25 — Windows + Android diagnostics slices — 2026-12-15
- Windows slice موثقة في `evidence/card25-diagnostics-2026-12-15.json`: diagnostics 6/6، كتابة مؤقتة فعلية ومنع overwrite، source/packaged smoke PASS، وinstaller unsigned. نافذة Windows الأصلية لم تُجرّب تفاعليًا.
- Android slice الجديدة موثقة في `evidence/android-card25-diagnostics-2026-12-15.json`: rep/admin report allowlist، review checkbox، path/secret redaction، preview ثم حفظ يدوي بـSAF، بلا مرفقات أو شبكة. 4/4 diagnostics لكل flavor، و19/19 unit لكل من rep/admin؛ debug + AndroidTest compilation + unsigned release variants PASS.
- Mobile Dev أكد devices=[]؛ لا runtime أو نافذة save dialog أو UI smoke للـAPK الحالي. أضيفت APKات debug بأسماء جديدة مع الحفاظ على الملفات الأقدم؛ البصمات مرفقة في تقرير Android. لا توقيع توزيع.
- Card25 لا تزال IN_PROGRESS بسبب device registration، updates/distribution، Android runtime، واعتماديات 21–24؛ أضيفت متابعة الحالة وسجل التدقيق للأدمن. شريحة محرك Card04 تقدمت بأهداف مستقلة وتصنيف الكتالوج؛ التاريخ الحقيقي وmappings لا يزالان غير متاحين.
- حزمة التسليم بعد التحديث: **421/421 ملفًا وبصمة**، مصدر **229/229** مطابق، 0 links مكسورة و0 ملفات فارغة/محظورة؛ التحقق في `evidence/delivery-validation-2026-12-15.json`.
- استكمال اللمسات المستقلة مسموح ضمن madar-v3/ و`.madar-development/` وحزمة التسليم فقط. لا Ubuntu/V2/main أو نشر/cutover أو stage/commit/push.## Card04 — hardening محرك المراجعة — 2026-12-15
- تم إصلاح lookup قواعد الجداول/كتالوج المراجعة ليتجاهل خصائص الوراثة، وحُجزت كل صفوف المعرّف المكرر بقضية منفصلة بلا import أو source map. الاختبار المركز 3/3؛ suite 159/159؛ بروفة الترحيل 3 imported ثم 3 reused؛ syntax151 وboundaries PASS.
- راجع `evidence/card04-importer-hardening-2026-12-15.json`. أعد فحص baseline والحزمة بعد نسخ الملفات المحدثة. Card04 ما زالت IN_PROGRESS لغياب snapshot تاريخي مصرح به وقرارات mappings؛ لا تستنتج المطابقة من عينة صناعية.
- حدود العمل كما هي: لا اتصال/تعديل V2 أو Ubuntu، ولا نشر أو cutover أو stage/commit/push.

## استكمال Android Card22 — 2026-12-15، انتقالات الزيارة
- `VisitTransitionPolicy` يفرض `planned → in_progress → completed` ويربط الحالات بأحداثها وأسباب الإنهاء المقبولة، ويحمي هوية الزيارة والإصدار ووقت الإغلاق. `V3Dao.transitionVisitAndOperation` يقرأ الحالة الحالية داخل transaction، يرفض stale UI أو أي انتقال غير صحيح، ثم يحفظ الزيارة والحدث المشفر معًا قبل تحديث الواجهة.
- اختبارات GPS/FSM/label **15/15 PASS لكل flavor**. `RoomInvariantTest` يشمل stale-state rejection بجانب rollback؛ AndroidTest compiled فقط. تفاصيل البناء والبصمات في `evidence/android-visit-fsm-2026-12-15.json` و`madar-v3/.artifacts/android/android-build.json`.
- أعادت Mobile Dev `devices=[]`. لم تُشغل instrumentation أو SQLCipher/GPS/UI runtime؛ لا تعتبر Card22 مكتملة. Android يظل بلا مصادقة أو API/مزامنة، وأول blocker عام Card04 لغياب snapshot/mappings تاريخية معتمدة.
- البصمات الحالية: REP test APK `B703ECFAE2C957036CFBD9C7439573157EA8C3B0E320CE35160C9A2BA6A630A0`؛ ADMIN test APK `E390E759C7B36E0BCAABD8AFDE8EEC254ABC30A74569D8F3C12CF4A9BD093C77`؛ كل منهما 12,650,109 بايت. يرفض DAO أي insert غير `planned/not_started` ويمنع upsert عام للزيارات؛ نُفذت 15/15 unit tests لكل flavor.

## استئناف والتحقق — 2026-12-15
- أُضيف اختبار collision لخادم loopback يثبت `EADDRINUSE` دون probe للمستمع الشاغل. الاختبار المركّز 3/3؛ full suite الأحدث **159/159** (كان 158/158 وقت هذه الجولة)؛ syntax **151**؛ boundaries PASS؛ source وpackaged smoke PASS؛ installer build PASS (142,068,826 bytes، SHA-256 `C63B4352A723B4BE1F07AB7734A51558C3BF2AC40B2117E6474A56F5185DF629`)؛ baseline الأحدث قيد إعادة التحقق.
- الـpackaged smoke لا يثبت auth فعليًا: الـAPI الافتراضي يرجع `AUTH_NOT_CONFIGURED` بأمان. Card21 ما زالت IN_PROGRESS. Card04 هي أول بطاقة غير مكتملة؛ لا يوجد source snapshot تاريخي مصرح به أو mappings معتمدة. Mobile Dev أظهر `devices=[]` ولا يوجد Android AVD/جهاز لاختبار SQLCipher runtime.
- وفق §12، أكمل المستقل فقط ولا تبدأ ما يعتمد على نتيجة محجوبة؛ Card24–29 تحتاج عملاء/أجهزة وتكاملات غير جاهزة. لا تختلق بيانات أو mappings. سجّل متطلبات المالك بوضوح.
- Card22 تقدم جزئي: `LocationFixQualityGate` يمنع mock/stale points، ينتظر GPS بدقة ≤15m حتى 60s ثم يختار أفضل fallback، ويعيد اكتشاف مزود الموقع. أضيفت FSM ذرية لزيارة المندوب مع رفض الشاشة stale ونص نتيجة يفصل التصريح/المتابعة. 15/15 unit tests لكل rep/admin flavor وfull Android build + AndroidTest compilation PASS؛ راجع `evidence/android-visit-fsm-2026-12-15.json`. لا runtime بسبب غياب target في Mobile Dev، و60s policy غير قابلة لضبط الأدمن بعد.
- baseline: 152/152 بصمة مطابقة. تغييرات MADAR V2 الموجودة كانت سابقة ومحفوظة؛ لا Ubuntu، لا تعديل V2، لا stage/commit/push، ولا cutover. الفرع وHEAD كما هما.
- جرى بناء المثبت واختبار النسخة المجمعة فقط، لا تشغيل installer أو تثبيت/ترقية فعلية. حزمة المراجعة خارج المستودع تضم 388 ملفًا و388 بصمة و222/222 مصدرًا مطابقًا؛ تحقّق مجددًا من `SHA256SUMS.txt` بعد آخر نسخ للوثائق.

## استكمال Windows auth — 2026-12-14
- الشريحة أضافت نموذج دخول عربي وعميل جلسة Windows مشفرًا بـElectron safeStorage. الاختبارات المركزة تغطي pending → authenticated → restore → logout بخدمة V3 صناعية محلية؛ Electron smokes تؤكد أن API الافتراضي غير المجهز يرجع `AUTH_NOT_CONFIGURED` بأمان. main يرفض listener مشغولًا ولا يثق في health غير موثق.
- `npm test -- --test-concurrency=1`: 157/157 PASS شاملًا PostgreSQL المحلي المؤقت. `check:syntax`: 147؛ `verify:boundaries`: PASS؛ source وpackaged smoke: PASS؛ build NSIS x64: PASS، unsigned؛ baseline 152/152.
- installer الحالي `madar-v3/.artifacts/windows/MADAR-V3-Setup-3.0.0-rc.0-x64.exe` (142,068,186 bytes، SHA-256 `DD3694E87CA846A51C0A93017A9362170429774E10AD0E67A016A869F08970A4`). النسخة المجمعة بعد hardening اجتازت smoke. الدليل `.madar-development/evidence/windows-auth-slice-2026-12-14.json`.
- لا تعتبر login جاهزًا فعليًا: الـAPI المملوك لبدء التطبيق الافتراضي لا يحتوي auth/database integration ويرجع `AUTH_NOT_CONFIGURED`. Card21 ما زالت IN_PROGRESS، وأول فجوة عامة Card04 لغياب snapshot/mappings معتمدة؛ Android runtime وCards المتبقية و§13 تمنع RC. أبقِ الحزمة جزئية.
- حزمة `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY` تحدّثت بالمصدر والinstaller والتقارير والدليل؛ 375 ملفًا غير المانيفست/375 بصمة، 214/214 مصدر مطابق، 0 روابط نسبية مكسورة، و0 ملفات فارغة/محظورة. أُعيد توليد SHA256SUMS بعد الفحص. لا Ubuntu/V2/main أو stage/commit/push/cutover.

## Supplemental verification — 2026-12-14, packaged Electron safeStorage
- Re-ran npm run rehearse:windows:local and npm run rehearse:windows:packaged: both PASS. The packaged Electron 45.7.0 executable reopened the isolated encrypted queue profile through the native safeStorage API; its database had no plaintext SQLite header/table name, and the protected-key marker was present.
- Evidence: .madar-development/evidence/windows-safe-storage-runtime-2026-12-14.json; executable SHA-256 2B21EFAB0BC217961639896102B0E062E0AF498E971260A6542B8AE56952C4B1.
- Scope limit: the queue was empty; no installer, business workflow, Node 22 host matrix, or installed-user profile was tested. Card21 remains IN_PROGRESS.

## آخر استئناف — 2026-12-14، Android Room encryption
- آخر build PASS (2026-12-14T09:47:49.4747066Z): rep/admin debug + AndroidTest compile + unsigned release. ملفات APK الحالية تحت madar-v3/.artifacts/android/. SQLCipher 4.21.0؛ runtime instrumentation/UI ما زال BLOCKED لغياب جهاز في Mobile Dev.
- آخر build PASS: rep/admin debug + AndroidTest compile + unsigned release. أربع instrumentation methods مجمعة، لم تُشغّل؛ Mobile Dev لا يرى محاكي V3 المحلي تحت `.tools/`. لا تستخدم ADB بديلًا.
- الاختبارات الحالية: Node 155/155، syntax 145، schema 1/1، boundaries PASS، baseline 152/152. Card04 scenario review: 20 جدولًا/34 صفًا صناعيًا منقحًا، بلا إدخال أو source maps؛ التقرير evidence/card04-migration-plan-review-2026-12-14.json.
- APKات الاختبار الحالية في madar-v3/.artifacts/android/ وSQLCipher 4.21.0. Delivery mirror: 212/212 مصدر مطابق، 328/328 بصمة صحيحة، لا روابط مكسورة أو ملفات محظورة/فارغة.
- حالة عامة: Card04 أول فجوة ما زالت بلا snapshot/mappings تاريخية؛ Cards21–30/§13 ليست مكتملة. لا V2/Ubuntu/main/deploy، لا stage/commit/push/cutover. واصل المستقل فقط.

## استئناف موثق — 2026-12-14، Windows Card21 جزئية
- تثبّتت الحالة محليًا: الفرع feat/cloud-neon-vercel عند 7bf30cbe1a9601fa09958481f91f84aa589a13bc، وbaseline 152/152. لا stage/commit/push؛ لا تعدّل ملفات الجذر أو MADAR V2 أو server.
- حزمة Windows موجودة في madar-v3/.artifacts/windows/. افحص evidence/windows-card21-evidence-2026-12-14.json قبل إعادة أي smoke. Electron 45.7.0 وNSIS installer unsigned؛ electron-builder 27.0.0-alpha.17 pre-release بأثر تدقيق نظيف، ومثبت الاختبار يُشغّل من win-unpacked من دون تثبيت. Card21 ليست كاملة.
- نتيجة وقت تحديث Windows السابق: suite 154/154، syntax142، audit0، schema1/1، boundaries PASS، migration 3/3، recovery155/1292/1920/348، web UI11/0 أخطاء، baseline152/152.
- لا تعاود محاولة تنظيف %APPDATA%\MADAR V3 باستخدام shell/بديل؛ المراجعة رفضت الحذف التكراري، والملف ناتج من smoke ويحتوي بيانات اختبار مشفرة. اذكر هذا الأثر عند تسليم الحالة. جميع مرات الاختبار التالية أعادت توجيه بيانات APPDATA إلى .local-data/ ولم تعد تكتب هناك.
- استكمل أول شرط غير متحقق Card04 قدر الإمكان ضمن مصادر القراءة المسموحة، ثم بقية المراحل المستقلة تلقائيًا. Card21: أكمل واجهات/حسابات/مزامنة Windows والتنزيل/LAN/استئناف التصميم؛ Card22–30 وما يلزم لـ§13 مفتوح. لا تعلن RC ولا تقطع إلى الإنتاج.

## نقطة الاستئناف الأحدث — 2026-12-14 بعد التحقق الكامل وتحديث عينة Card12
- تحقق شامل: `npm test -- --test-concurrency=1` **150/150**؛ `test:postgres:local` PASS؛ `check:db-schema` **1/1**؛ syntax **136**؛ boundaries PASS؛ migration 3 imported ثم 3 reused بلا issues؛ recovery **155/1292/1920/348** مع cleanup؛ baseline **152/152**.
- PDF/PPTX: الحالات والتواريخ أصبحت عربية؛ عينة PDF صفحتان وPPTX يضم 7 صور ويستبعد الملاحظات الداخلية. عينات rasterized بصريًا موجودة تحت `.madar-development/evidence/report-export-current-*`. لا عينة بنك أو صورة من runtime ولا مراجعة لواجهة التطبيق.
- قاعدة `madar_v3_local`: فُحصت على loopback بقراءة الحالة والعدادات والقيود فقط. بصمة v1 غير مدعومة، 151/1208/1778/323، وصفوف report صفرية. migration CLI رفض `LOCAL_SCHEMA_MIGRATION_UNSUPPORTED` قبل backup أو كتابة؛ القاعدة لم تتغير. لا تشغّل runtime الدائم عليها.
- أحدث الخطوات المنفذة في `madar-v3/`: ترجمة الحالات/التواريخ في المستند، فحص معاينة الصور الفارغة، تحسين رمز رفض migration، ومولد دليل report صناعي.
- بعد تحديث الحزمة: استمر من البطاقات المستقلة غير المكتملة (Card04 محجوبة بغياب snapshot/mapping، ثم Cards21–31 بحسب التبعيات). لا تخترع بيانات ولا تمس V2/Ubuntu. لا cutover أو stage/commit/push.

## نقطة الاستئناف الأحدث — 2026-12-14 بعد بروفة استعادة Card26 الجزئية
- نفذ `madar-v3/scripts/rehearse-recovery-local.mjs` بروفة PostgreSQL 18.7 محلية فقط على cluster V3 المخصص `127.0.0.1:55432`. dump/restore نجح، تطابقت الأعداد `155/1292/1920/348`، واستعاد probe اصطناعي؛ التنظيف تحقق من غياب قواعد الاختبار ومجلد dump. الدليل `.madar-development/evidence/recovery-rehearsal-2026-12-14.json`.
- أضيف الأمر `npm run rehearse:recovery:local` والتوثيق `madar-v3/docs/RECOVERY-KIT.md`. هذا مكوّن تعافٍ محدود؛ Card26 غير مكتملة ولا يُدّعى استرجاع ملفات/مفاتيح/SQLite أو وجهة ثانية أو أجهزة.
- بعد التغيير: `npm test -- --test-concurrency=1` **145/145 PASS**؛ `check:syntax` **129**؛ boundaries PASS (3 مسارات/3 وجهات محجوبة)، migration rehearsal 3 imported ثم 3 reused بلا issues، baseline **152/152**.
- الاستئناف التالي: أول شرط غير محسوم يظل Card04 بسبب غياب لقطة مصدر وموافقات mapping؛ استمر في المستقل غير المحجوب. Card21–25 و27–30 وأدلة §13 لا تزال مفتوحة. لا Ubuntu/V2/main/deploy ولا stage/commit/push/cutover؛ حافظ على كل التغييرات القائمة.
- حدث محتويات التسليم بصراحة كجزئي، ثم أعد فحص بصمات SHA-256 وأكد عدم وجود ملفات بيئة/بيانات/مفاتيح أو artifacts اختبار مؤقتة.

## نقطة الاستئناف الأحدث — 2026-12-14 بعد واجهة Cards 12–13
- تمت مطابقة الخطة v2.0 §00/12/13/14 والواقع المحلي. الفرع `feat/cloud-neon-vercel`، HEAD `7bf30cbe1a9601fa09958481f91f84aa589a13bc`. احفظ كل التغييرات الموجودة تحت `madar-v2/` كما هي؛ لا اتصال بـUbuntu ولا main ولا DB أو تخزين V2، ولا stage/commit/push.
- Card12: endpoint آمن لمعاينة thumbnails، اختيار الصور، وعرض ملاحظات داخلية للأدمن ثم اختيارها اختياريًا لـPDF بعد صورة على نفس الكارت؛ تنزيل PDF/PPTX عربي وRTL مع فحص البايتات. أدلة صناعية وفحص بصري موجودان. عينة البنك/صورة runtime ومخطط local DB v2 ما زالت مفتوحة للترحيل.
- Card13: web UI لتاريخ الخدمة تعرض الجلسات والنقاط/fills والمسافة كتقدير خطي وخطًا نسبيًا مقطوعًا عند فجوة 5 دقائق؛ route proposal قراءة فقط. لا خريطة طريق أو Android foreground/background أو أجهزة.
- `npm test -- --test-concurrency=1`: **145/145 PASS**؛ schema PostgreSQL **154/1290/1917/347**؛ `check:syntax` 128 وحدة؛ boundaries PASS (3 مسارات و3 وجهات محجوبة)؛ migration rehearsal الصناعي 3 imported ثم 3 reused بلا issues؛ baseline 152/152.
- بدأنا من أول فجوة مسجلة Card04. لا لقطة V2 أو mapping تاريخي معتمد، لذلك لا تُدخل بيانات أو تخترع مطابقة. أكمل مستقلًا ما يمكن ضمن Cards21–30، وسجل الانسداد عند الحاجة؛ لا تقطع أو تنشر.
- Computer Use عبر node_repl فشل مرتين بـ`os error 267` عند بدء المساعد؛ لا screenshots. Mobile Dev أعاد `devices=[]` عند طلب AVD؛ 4173/4174 مغلقان؛ PostgreSQL اختبار pre-existing loopback 55432 PID 52392 مستمر بلا تغيير. Java/Gradle/Android SDK ليست في PATH.
- تم تحديث حزمة `MADAR-V3-DELIVERY` إلى 184 ملفًا/183 بصمة، وتضم مصدر V3 الحالي والمخططات والوثائق والتقارير. تظل **تسليمًا جزئيًا** لغياب installer/APKs/Recovery Kit/screenshots والمطابقة التاريخية. لا تنشئ ملفات فارغة لهذه المخرجات.

## نقطة الاستئناف الأحدث — 2026-12-14 بعد Cards 18–20
- التحقق الكامل: `npm test` **136/136** بلا فشل أو skip؛ PostgreSQL **154/1282/1902/343**؛ syntax **119 وحدة**؛ boundaries PASS (3 مسارات و3 وجهات محجوبة)؛ بروفة صناعية 3 imported ثم 3 reused بلا issues؛ baseline **152/152**.
- Card18: `rectangular-cut-planner.mjs` و`cut-plan-service.mjs` يقترحان قص المستطيلات فقط، ويفحصان البواقي المتاحة، ويخرجان SVG آمنًا. لا حجز أو اعتماد أو CDR أو تحقق Corel؛ `sheetStockVerified=false` صراحة.
- Card19: `sales-invoice-service.mjs` يصدر فاتورة بيع على Windows من رقم محجوز فقط، ويثبت الخصم/الضريبة في snapshot، ويطلب mappings معتمدة قبل القيد. التحصيل النقدي ينشئ treasury entry وreceipt وpayment allocations وقيد AR متوازنًا، و`GET /api/v3/sales/customers/{id}/statement` يعرض بيان العميل للأدمن المالي. الخدمة backend فقط؛ لا UI/PDF/أمر ورشة/موافقة عرض/عكس أو تسوية، ومراجعة المحاسبة لازمة.
- Card20: `work-order-service.mjs` يقبل queued ويقفل المسؤول على عامل واحد، ويدير segments للمؤقت واستلام/إنهاء مراحل النطاق، ويرفض إنهاء الطلب مع مؤقت شغال أو مراحل ناقصة. العامل يرسل مصروفًا إضافيًا للمراجعة؛ الأدمن يسجل التسليم؛ list API يعرض وصف/كمية وكود/اسم الخامة وأبعادًا allowlisted فقط، واختبار سعر داخل JSON يؤكد عدم التسرب. لا Windows UI أو إدارة assignment/quote approval أو اعتماد المصروف، ولا اختبار مرئي.
- تغييرات المخطط أضافت حقول خصم واستحقاق بالفاتورة، قيد اتساق الإجمالي، وخففت responsible employee ليبدأ الأمر دون تعيين؛ العدّ الحالي 154/1282/1902/343. لا تعدل `MADAR-V3-MASTER-PLAN.md`.
- الخطوة التالية: أكمل ما يمكن من Cards 04–15 المفتوحة (أولها 04 بلا snapshot/mapping معتمد) ثم تطبيق Windows Card21؛ تابع بقية المستقلات مع احترام الاعتماديات. قبل إعلان RC يلزم الفحص المرئي وبقية Card20/21–30 وأدلة الأجهزة الفعلية والمراجعة النهائية و§13–14. لا تحدث مجلد التسليم القديم حتى يتولد package كامل وصادق.
- الموانع/الحدود: لا snapshot V2 أو mapping تاريخي معتمد؛ Computer Use فشل `os error 267` دون screenshot؛ لا scanner معتمد أو Java/Android/Room/Keystore أو أجهزة فعلية؛ عداد Offline لا يقاوم restore لنسخة SQLite أقدم. قاعدة `madar_v3_local` أقدم ولم تُفتح/تُرحّل. API/Web لا يستمعان؛ PostgreSQL اختبار محلي `127.0.0.1:55432` ظل قائمًا كما وُجد.
- لا Ubuntu أو V2 أو `system/` أو main أو إعداد نشر/cutover. لا stage/commit/push. كل كود جديد تحت `madar-v3/` والمتابعة في `.madar-development/` مع بقاء تغييرات V2 كما وُجدت.

## نقطة تحقق سابقة — 2026-12-14 بعد العداد المحلي لـNUM-01
- تم استكمال شريحة Card 07: API upload/download قابل للاستكمال، staging مشفر، `file_links` وصلاحيات كيان الزيارة/الكارت، soft-delete للرابط، restore preview وتقرير integrity. Windows DPAPI موصول في `api:local:db` بمفتاحين مشتقين منفصلين. الكود والاختبارات والوثيقة في `madar-v3/` فقط.
- Card 08 وNUM-01: الاختبار يشغل API حقيقيًا على `127.0.0.1:4174` ويستخدم TCP loopback من queue worker؛ إذا كان المنفذ مشغولًا يتخطى من غير الاتصال بالعملية الموجودة. أضيفت خدمة backend لحجز أرقام سنوية غير متداخلة لجهاز Windows أدمن معتمد، واستهلاك الرقم كـreserved وإلغاؤه دون إعادة استخدامه. محليًا، تثبيت range واستهلاك الرقم وإضافة أمر `invoice.number.consume` يحدثون داخل معاملة SQLite واحدة؛ replay يحافظ على الرقم، وفشل إدراج الأمر يتراجع عن cursor والحجز.
- تحقق كامل وقتها: `npm test` 105/105، syntax 89، schema 150/1204/1770/323، boundaries PASS، migration rehearsal 3 imported ثم 3 reused، baseline 152/152. معاينة الويب المؤقتة اتقفلت وحُذف سكربتها؛ لا حساب أدمن دائم أو password.
- استئناف التنفيذ: أول عائق متبقٍ في Card 04 هو غياب V2 source snapshot وقرارات mappings؛ لا تخمين. أكمل بقية المتطلبات المستقلة تلقائيًا. الملفات تحتاج scan/UI، وAndroid Room/Keystore/device وscreenshots بلا دليل. NUM-01 ما زال دون خدمة إنشاء فاتورة، والعداد داخل SQLite لا يقاوم restore/reinstall/سحب الجهاز. أداة المتصفح فشلت للمرة الثالثة قبل فتحه (`os error 267`). لا تعتبر 07/08 مكتملتين. لا RC أو حزمة نهائية حتى الآن.
- الحماية ما زالت فعالة: لا Ubuntu/V2/system/main أو deployment، ولا stage/commit/push أو cutover. لا توسع خارج `madar-v3/` والكود المحلي في `.madar-development/`؛ preserve all pre-existing V2 work.

## نقطة تحقق سابقة — 2026-12-14 قبل Card 07
- تحققنا من الجذر والفرع وHEAD الأصلي `7bf30cbe1a9601fa09958481f91f84aa589a13bc`؛ لا commit أو stage أو push. بصمات 152 مسارًا سابقًا تطابق، والتغييرات الجديدة محصورة في `madar-v3/` و`.madar-development/`. لم نعدل أي ملف من MADAR V2 أو نتصل بخادم.
- Card 05: خدمة/API/واجهة لمراجعة التعارضات وطلبات الاعتماد؛ القرار يعيد فحص الصلاحية داخل المعاملة ويحدّث conflict/approval/operation/receipt/pull/audit. دمج الموقع يقتصر على مواقع العميل نفسه؛ الاعتماد القديم يقفل stale بعد savepoint ولا ينفذ جزئيًا.
- Card 06: واجهة إدارة حسابات وأجهزة وسجل نشاط منقح. صلاحيات `users.manage` و`conflicts.manage` و`approvals.manage`; bootstrap الحالي 3 أدوار و12 صلاحية و12 grant للأدمن.
- Card 09/10: shell الويب يعرض التعارضات وسجل النشاط؛ تاريخ كود/موقع الماكينة أصبح له service/API/واجهة ضمن allowlist. لا مراجعة مرئية حتى الآن.
- اختبارات آخر مجموعة: `npm test` 90/90؛ syntax 77؛ boundaries PASS؛ بروفة الترحيل PASS 3 imported ثم 3 reused؛ baseline 152/152. bootstrap موجود ولا حساب أدمن منشأ. smoke التشغيل loopback/root/RTL/CSP/setupRequired=true PASS، والسيرفر أُوقف.
- مهارة المتصفح فشلت ثلاث مرات قبل التحكم بسبب خطأ بدء helper `os error 267`; أُغلقت المعاينة المؤقتة وحُذف سكربتها. سجّل ذلك كحاجز فحص مرئي، واستمر في الاختبارات/التطوير الممكن.
- اقرأ CURRENT-STATE وPROGRESS وبطاقات §§ 04–10 عند الاستئناف. تبعية البيانات التاريخية ممنوعة التخمين؛ لا تبدأ تحويل تاريخي بلا snapshot وقواعد معتمدة. استمر تلقائيًا في البطاقات المستقلة. لا تنشئ أو تضع كلمة مرور أدمن في DB الدائمة، لا تعدّل الخطة الرئيسية أو الحزمة الجزئية بعد.

## المرجع والحماية
- المرجع الثابت: `MADAR-V3-MASTER-PLAN.md` v2.0. HEAD الأصلي `7bf30cbe1a9601fa09958481f91f84aa589a13bc` والفرع المحلي `feat/cloud-neon-vercel`؛ لا commit أو stage أو push.
- لا دخول أو كتابة على Ubuntu، ولا تشغيل لاختبارات V2 أو `system/` أو تطبيقات الجذر. لا تعديل لـ`madar-v2/` أو قواعده أو التخزين أو إعداداته أو `main`. كل كود جديد في `madar-v3/` والمتابعة في `.madar-development/`.
- `verify-baseline.mjs` أكد أن بصمات 152 مسارًا سابقًا ما زالت مطابقة. حافظ على التغييرات السابقة كما هي.

## الحالة الحالية
- PostgreSQL 18.7 المحلي للتكامل فقط على `127.0.0.1:55432`. `npm run test:postgres:local` ينشئ قاعدة عشوائية ويحذفها بعد الفحص. يوجد bootstrap وAPI محلي اختياري مع `--with-local-db`، لكن لا API server دائم.
- schema الحالي 150 جدولًا و1204 أعمدة و1770 constraint و323 index؛ `files_hash_size_idx` فريد لضمان dedupe، و`issued_numbers_entity_once_idx` يمنع أكثر من رقم للكيان. تشمل الإضافات `auth_login_attempts` و`sync_pull_events` وإسقاط نوع `SMALLINT` للعملاء المحليين.
- 00–03 VERIFIED ضمن الأدلة؛ 04 IN_PROGRESS لأن قواعد الاستيراد الفعلية ما زالت fixture clients/machines/employees، وباقي المطابقات تحتاج مراجعة؛ 05/06/07/08/10/11/14/15 جزئية؛ 09 و12–13 و16–31 لم تنفذ.
- payroll: إعداد snapshot من salary history المعتمد والحركات الشهرية، توقف البيانات الناقصة/القرار اليدوي، اعتماد يطبق أقساط السلف ويثبت journal؛ دفعات جزئية. خزنة: إيراد نقدي ومصروف بمركز وفئة وتحويل من/إلى الحساب الرئيسي عبر clearing؛ CIB يسجل في البنك أو الخزنة ويوزع القروش حتميًا على ماكينات عليها زيارة/أمر/كارت مكتمل. كلها أوامر في سجل V3 الثابت وتُختبر على بيانات مصطنعة.
- أضيف `db/design/SOURCE-REVIEW-CATALOG.json`: 1889 تعريف حقل و168 اسم جدول من مصدرين ساكنين. 165 جدولًا بلا قاعدة معتمدة يظهر كـREVIEW_TABLE؛ اختُبر عدم استيراده أو كشف قيم الصفوف وإعادة issue بلا ازدواج.
- نتائج الجولة السابقة قبل إضافة الملفات وواجهاتها: `npm test` 72/72، `check:syntax` 58 وحدة، `verify:boundaries` PASS (3 مسارات و3 وجهات محجوبة)، baseline 152/152. نتائج الاختبارات الأحدث موجودة في قسم Card 07 أعلى الملف وفي TEST-RESULTS.
- بطاقة 09 بدأت: web shell عربية RTL على origin API، دخول، قائمة الدليل، theme، بحث/فلاتر وصفحات وأوامر الهوية. تحتاج runtime DB/bootstrap، اختبار متصفح وصور فعلية، dashboard ومسودات/تبويبات وباقي الأقسام. بطاقة 10 جزئية: CRUD/قراءة الدليل وسجل تغيرات code/site مغطاة في PGlite وPostgreSQL؛ لا UI visual أو reader لتاريخ الهوية. بطاقة 11 جزئية.
- معاينة browser تعذرت: أداة `node_repl` فشلت مرتين قبل تشغيل المتصفح برسالة `failed to start helper: The directory name is invalid. (os error 267)`. API local على `127.0.0.1:4174` بدأ للاختبار ثم أُوقف؛ لم تُدخل بيانات دخول ولم يبق server شغالًا.
- المرحلة التالية: شغّل معاينة مرئية بعد إصلاح computer-use helper، وابدأ runtime DB/bootstrap محلي صريح مع إعداد أول admin آمن، ثم وسّع 09/10 دون تعريض الاتصال خارج loopback. أكمل بعدها 05 snapshots و07 روابط/رفع/scan؛ لا توسّع mapping في 04 بالتخمين. راجع `PROGRESS.md` و`KNOWN-ISSUES.md`.

## حدود مثبتة أو مفتوحة
- لا بيانات مصدر أو أسرار أو ملفات حقيقية فُتحت. 1268 قرار حقل و36 split و23 archive قيد المراجعة؛ لا يمكن ادعاء ترحيل تاريخ V2.
- Java غير متاحة في PATH ولا جهاز Android اختُبر. Windows DPAPI لمفتاح الملفات اختُبر فعليًا؛ Android Room/Keystore ما زالا مفتوحين. طابور SQLite اختُبر على Node 24 فقط.
- لا واجهات أعمال مكتملة أو تقارير مالية أو مخزن/عهدة مكتملين. API local DB option موجود؛ لا account admin مُنشأ في قاعدة V3. المرفقات أصبحت متصلة بالفهرس والـAPI ضمن حدود Card 07؛ لا scanner/approval workflow أو UI أو دعم هاتف. تفاصيل محاسبة الخصومات ومراكز الأقسام تحتاج مراجعة قبل تشغيل حقيقي.
- `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY` يحتوي حزمة جزئية قديمة؛ manifest 61 ملفًا و60 بصمة غير محدث بعد توسعة المصدر. لا installer/APK/Recovery Kit/screenshots، ولا تُسمه RC جاهزًا.

## تعليمات الاستمرار
- لا تعِد إنشاء/استرجاع ملفات V2، ولا تشغل سكربتات أو أوامر في V2 أو system.
- لا تستخدم `git checkout/reset/clean/stash` أو stage شامل، ولا تتصل بخدمة خارجية.
- بعد كل مجموعة: اختبارات V3 المحددة، syntax، boundary، baseline، وتحديث ملفات التتبع بأرقام حقيقية. لا تكتب VERIFIED لمتطلب ما لم يكتمل نطاق قبوله.
- لا تعديل للخطة الرئيسية أو إعدادات النشر. لا production cutover.

## مذكرة الاستئناف الأحدث — 2026-12-14
اكتملت جولة إعادة التحقق المرئي والاختبارات وتجهيز الحزمة الجزئية. حزمة `C:\Users\Carlos.wok\Desktop\MADAR-V3-DELIVERY` تضم 255 ملفًا/254 بصمة سليمة، source 165/165 مطابق، 11 لقطة، 0 روابط نسبية مكسورة و0 ملفات فارغة/محظورة. نتائج suite 150/150 وبقية الفحوص موثقة في `TEST-RESULTS.md` و`evidence/validation-summary-2026-12-14.json`. أول شرط غير مكتمل Card04؛ لا source snapshot أو mappings معتمدة. Cards21–30 و§13 لا تزال غير مكتملة. لا Ubuntu/V2/main أو stage/commit/push/cutover.

## أحدث استئناف — 2026-12-14، Android ونتائج الاختبار
- نقطة الاستئناف: أول شرط غير مكتمل هو Card04؛ لا snapshot تاريخي أو mappings مصرح/معتمد. أكمل الأجزاء المستقلة حسب التبعيات ولا تنتظر موافقة بين المراحل. لا اتصال Ubuntu/V2 ولا cutover.
- أُضيف Android rep/admin debug/test داخل madar-v3/apps/android. آخر build: APK للمندوب والإدارة، وrelease غير موقع غير موزع. Instrumentation 2/2 PASS وsmoke emulator API36 PASS بلقطات نظيفة بإعداد 1GB. Android API/المصادقة/المزامنة/خريطة الإدارة واختبار الهاتف غير متاحة بعد؛ Cards22–23 IN_PROGRESS.
- نتيجة تاريخية من checkpoint سابق: Node suite 154/154، syntax143، schema-draft1/1، boundaries PASS، migration3/3، baseline152/152؛ أحدث suite 155/155 موثق في TEST-RESULTS.md.
- أعد مزامنة MADAR-V3-DELIVERY من مصدر madar-v3 فقط دون بيانات build أو مفاتيح. أرفق APKات debug كأدلة اختبار صريحة، صور Android، تقارير JSON، أحدث سجلات التقدم والاختبار، وحدّث SHA256SUMS. افحص الروابط والبصمات بعد ذلك.
- لا تحذف أثر smoke السابق في %APPDATA%\MADAR V3؛ طلب التنظيف التكراري رُفض آليًا. البيانات synthetic فقط. لا stage/commit/push أو تعديل خارج قائمة الكتابة المسموحة.

## حالة التسليم بعد تحديث Android — 2026-12-14
- 313 ملفًا في الحزمة غير SHA256SUMS.txt؛ manifest 313 بصمة؛ 208 ملف مصدر يطابق madar-v3 بايتًا ببايت.
- نتيجة تاريخية قبل إضافة اختبار Card04: 154/154 في 131,949.5ms؛ الأحدث 155/155 في evidence/card04-migration-plan-review-2026-12-14.json.
- استمر من أول شرط Card04 ثم بقية الميزات المستقلة؛ وجود APKات debug لا يعني أن Cards22–23 مكتملة.


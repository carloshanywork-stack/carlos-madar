## تحديث 2026-12-15 — GPS jitter filtering للعرض فقط
- واجهة الويب صارت تطبق haversine وتقسيم فجوة >300ث وتجميع نقاط <12م لكل مقطع ضمن `gps-track-presentation.mjs`؛ التطبيق في `renderGpsTrack` فقط. صف الجلسة ما زال يعرض عدد النقاط الخام (11 في بروفة صناعية) وSVG رسم 2 segments/4 vertices فقط، دون أي تغيير في `gps_points` أو `estimatedDistanceMeters`/`gaps` المحسوبة في API.
- أُصلح عطل 404 للوحدة الجديدة: أي relative import جديد في `app.mjs` يجب أن يُسجل في `WEB_ASSETS` داخل `apps/api/server.mjs`؛ أضيف اختبار regression يتحقق من ذلك لكل الواردات الحالية.
- حد الإثبات: بروفة UI تمت على PostgreSQL مؤقت وبيانات GPS صناعية فقط؛ لا Android runtime، ولا خريطة طرق/خرائط حقيقية، ولا اختبار jitter على جهاز GPS فعلي. full suite **213/213**، syntax **185**، boundaries PASS، baseline **152/152**.

## تحديث 2026-12-15 — Card07 Android upload slice
- لم يعد دقيقًا القول إن Android photo sync غير موجود مطلقًا: `SyncQueueWorker` الآن يفك الملف المحفوظ مشفرًا بعد التحقق، يرفع chunks بعقد V3/idempotent operation IDs، ويربط زيارة المندوب بدور before/after اختاره المستخدم. Room 1→2 يحفظ الاختيار دون حذف بيانات.
- إثباته build/unit/AndroidTest compile فقط: 30/30 لكل flavor. لا جهاز/AVD؛ لم يُشغل HTTP transfer أو migration على Android فعلي، ولا إثبات end-to-end مع Defender. الحالة Card07/22 تبقى IN_PROGRESS.
- الصور المرفوعة تبقى pending حتى مراجعة Defender على Windows، والتنزيل محجوب قبلها. RAM upload محدود 50MiB؛ لا stream-decrypt مباشر، لذلك يلزم مراجعة memory profile على أجهزة Android منخفضة الذاكرة واختبار process-death/retry.
- دليل البناء `madar-v3/.artifacts/android/android-build.json`؛ لا APK توزيع/تسجيل إصدار، ولا تغيير versionCode لهذه builds المحلية.
- تحديث التحقق: اختبار HTTP loopback صناعي داخل JVM أثبت التدفق الكامل من resume offset إلى link؛ rep/admin **31/31 unit** لكل flavor. هذا لا يختبر Room migration أو كاميرا أو Keystore أو WorkManager على Android runtime، ولا اتصالًا بخادم API حقيقي.

## تحديث 2026-12-15 — Android Card25 export لا يزال compile/unit فقط
- Android rep/admin يملكان معاينة تقرير منقح وحفظ SAF اختياريًا؛ 4/4 diagnostics tests لكل flavor و19/19 unit/build PASS.
- Mobile Dev أعاد `devices=[]`; لا اختبار runtime للواجهة أو `ACTION_CREATE_DOCUMENT` أو حفظ التقرير على جهاز. لا تُعتبر هذه الشريحة مُثبتة على Android فعلي.
- وصف المستخدم يظل attestation رغم التنقيح الآلي، لذلك يجب أن يراجع المحتوى قبل التصدير. لا توجد مرفقات أو إرسال تلقائي.
- Card25 غير مكتملة رغم إضافة admin tracking/resolution؛ ما زال تسجيل الأجهزة والتحديثات/التوزيع وAndroid runtime مفتوحًا. Card04 ما زالت تتطلب snapshot تاريخي مصرح به وmappings معتمدة.

## تحديث 2026-12-15 — payroll admin شُغّل اختباريًا، FIN reports جزئية
- اختبار PGlite جديد يمر عبر اعتماد الأجر والحركات والمسير والدفعات الجزئية والتسوية النهائية والملف والتقارير وPDF/XLSX؛ هذا يزيل فجوة الاختبار المسجلة تاريخيًا لـPAY، لكنه لا يكمل Card14: لا توجد منظومة attendance يومية ومراجعة الفروق، أو مواعيد/تذكيرات تلقائية، أو تسوية تصحيح بعد الصرف وفق PAY-01.
- تقارير FIN تعرض الآن قيودًا مرحلة وخزنة ومستحقات ومراكز وربحًا مباشرًا لعينة تكاليف مثبتة، لكنها ليست FIN-02 كاملة: بعض عناصر cost allocation غير قابلة للتوثيق قبل اعتماد قواعد المحاسبة، ولا يشمل direct cost كل الإنفاق/التسليم أو اختبار drill-down شامل. يلزم مراجعة mapping/overhead قبل أي استعمال فعلي.
- الاختبارين المركّزين للـpayroll وfinance **2/2 PASS**؛ syntax المعدل PASS. full suite وvisual UI rehearsal بعد التغيير لم ينفذا بعد.

## تحديث 2026-12-15 — SELL statement/overdue UI ليست دورة بيع مكتملة
- أصبح كشف حساب PDF محليًا، وقائمة overdue read-only، وواجهة تقسيم التحصيل على فواتير العميل الأقدم أولًا؛ test API/document/dashboard PASS وweb rehearsal 21/21.
- قائمة overdue محسوبة وقت القراءة ولا تخزن `reminders` ولا ترسل تنبيهًا؛ زر statement ينزل PDF محليًا فقط. لا external send.
- المخطط status CHECK لا يسمح `overpaid`، ولا توجد customer-credit ledger/unapplied-payment reconciliation. التحصيل الحالي يفرض تخصيص كل القروش على فواتير مفتوحة ويمنع overcollect. لا نضيف overpaid إلى DB status بلا طريقة حفظ/استخدام الرصيد.
- إلغاء/رد نقد/retained amount وتأثير cost/work order، عكس journal/payment والرجوع، revision/additional invoice بعد السداد غير موجودة؛ لا تنفذها دون lifecycle/audit والقرار المحاسبي المناسب.
- full suite بعد آخر تعديل الاستعلام والواجهة لم يُعَد بعد وقت كتابة هذا الإدخال.

# MADAR V3 — المسائل المعروفة

## تحديث 2026-12-15 — Card08 concurrency والـactor-scoped pull
- PGlite وPostgreSQL 18.7 المحلي المؤقت يثبتان عشر عمليات متزامنة؛ اختبار PostgreSQL استخدم عشرة backend sessions منفصلة وhandlers متداخلة. كل حساب سحب نتيجته وحدها، وسباق ماكينة واحدة خزّن applied/conflict بلا دمج صامت. suite 176/176 وsyntax159 وboundaries وbaseline152/152 PASS.
- التحقق جرى على قاعدة loopback مؤقتة، ولا يثبت throughput إنتاج أو شبكة/أجهزة. ما زالت entity snapshots وchange feed العام والاستهلاك offline داخل Android/Windows غائبة؛ Card08 تظل IN_PROGRESS.
- يظل العائق الأول للتسليم التاريخي Card04: لا snapshot مصدر مصرح به ولا mappings معتمدة. لا تتصل بـV2/Ubuntu لسد الفجوة.

## تحديث 2026-12-15 — متابعة تشخيص الأدمن داخل V3
- إضافة المراجعة لا تغلق Card25: تسجيل الأجهزة والتحديثات/التوزيع واختبار Android runtime ما زالت غائبة. الاستيراد يدوي فقط، والنتائج المعروضة في rehearsal صناعية.
- التحقق المحلي الأحدث 175/175 tests، syntax159، boundaries PASS، baseline152/152؛ الواجهة 14 لقطة و0 أخطاء browser/HTTP. لا تعني هذه النتائج قبولًا شاملًا أو جاهزية تشغيل.
- محرك Card04 اجتاز DB-02 الصناعي على هدفين؛ المصالحة الحقيقية لـCard28 غير مثبتة لغياب snapshot وموافقات mappings. Card21–30/§13 تحمل أعمالًا واختبارات وتبعيات مفتوحة؛ لا RC.
- لا يوجد وصول إلى Ubuntu أو V2، ولا تنفيذ cutover؛ هذه الحدود مستمرة.

## تحديث 2026-12-15 — تنظيف محاولات الدخول (Card06)
- تم تنظيف صفوف rate-limit hashes المنتهية عند محاولة دخول لاحقة، بعد مرور نافذة 15 دقيقة وانتهاء القفل؛ الاختبار يثبت بقاء القفل الحي وحذف hash لاسم دخول مجهول منتهي. الدليل `evidence/auth-login-attempt-expiry-cleanup-2026-12-15.json`.
- ما زال غير موجود throttling حسب مصدر/عنوان IP موثوق. لا تضع proxy trust تلقائيًا أو تعتمد `X-Forwarded-For` دون بنية موثقة؛ الاختبار محلي فقط.

## تحديث 2026-12-15 — Card25 diagnostics جزئي فقط
- أضيفت معاينة/تصدير تشخيصي آمن إلى Windows، مع allowlist وإزالة أسرار وبيانات شخصية/مالية، حفظ يدوي دون overwrite أو إرسال. اختبارات controller وsource/packaged smoke نجحت، وsuite 165/165؛ كتابة الملف الفعلية اختُبرت تحت `.local-data` المؤقت.
- أضيفت متابعة الحالة وتاريخ مراجعتها للأدمن. ما زال تنفيذ Android/API، وتسجيل الأجهزة والتوزيع/التحديثات الاختيارية واختبار جهاز/تثبيت حقيقي مفتوحًا. لم يُختبر native Save dialog تفاعليًا؛ اختبار controller يحقن نتيجة اختيار المسار فقط.
- Card25 تظل IN_PROGRESS، ولا تتجاوز هذه الشريحة غياب تكامل auth/DB الافتراضي `AUTH_NOT_CONFIGURED` أو عائق Card04 التاريخي.

## تحديث 2026-12-15 — hardening Card04 لا يحل غياب المصدر
- suite `npm test -- --test-concurrency=1` أصبح **159/159 PASS** بعد إصلاح own-key table lookup واكتشاف تكرار IDs؛ كل الصفوف المكررة تُحجز ولا تدخل الهدف، والجدول `constructor` يبقى unmapped. الاختبار المركز 3/3 وبروفة الترحيل PASS.
- العائق الخارجي ما زال قائمًا: لا snapshot تاريخي مسموح به ولا mappings معتمدة. لا يمكن إثبات المطابقة التاريخية أو اكتمال الصفوف دون ذلك؛ لا تصل إلى V2/Ubuntu ولا تخترع mapping.

## تحديث 2026-12-15 — FSM للزيارة محليًا، Android runtime ما زال محجوبًا
- `V3Dao.createPlannedVisit` يقصر الإدخال الأول على `planned/not_started`، ولا يوجد upsert عام. `transitionVisitAndOperation` يطبق انتقالًا ذريًا ويرفض أي حالة خارج `planned → in_progress → completed`، ويحمي event/reason والهوية/الإصدار ويرفض حالة DB أقدم من الشاشة. العرض العربي يميز النتيجة. **15/15 unit tests لكل flavor** وAndroidTest compile PASS؛ راجع `evidence/android-visit-fsm-2026-12-15.json`.
- Mobile Dev أكد أن `devices=[]`. لذلك اختبار Room/SQLCipher instrumentation والواجهة/GPS والخلفية والكاميرا على APK الحالي لم يُنفذ؛ تجميع AndroidTest لا يثبت السلوك وقت التشغيل. لا تستخدم ADB بديلًا.
- Card22 ما زالت IN_PROGRESS: لا auth/API/sync أو خريطة/ملاحة، والـ60s fallback غير قابلة لضبط الأدمن، ولا انتقال من قواعد منشورة/العمل دون اتصال على جهاز. Card23 لا تزال shell بلا تسجيل دخول أو إجراءات حيّة.
- لا يتغير أول blocker عام: Card04 تحتاج snapshot تاريخية مسموحًا بها ومصفوفة mappings معتمدة. لا اتصال بـV2/Ubuntu ولا تخمين. Cards24–30 و§13 تظل غير مكتملة.

## تحديث 2026-12-15 — حدود Windows auth وغياب جهاز Android
- التحقق الحالي: suite **159/159**، syntax151، Android unit tests 15/15 لكل flavor، boundaries/source smoke/packaged smoke/Android+Windows builds PASS، baseline152/152 قبل آخر تعديل (أعيد التحقق بعده). اختبار تصادم listener يثبت عدم إرسال أي طلب إلى منفذ مشغول. المثبت unsigned؛ لم يُشغّل أو يُثبت.
- **Card21:** API Windows الافتراضي لا يتصل بخدمة auth أو قاعدة V3، ويرجع `AUTH_NOT_CONFIGURED`. اختبارات session client الصناعية لا تثبت حسابًا حقيقيًا. الأعمال والمزامنة والتنزيل/LAN والتحرير والتثبيت/الترقية ما زالت ناقصة.
- **Cards22–23:** Mobile Dev وAndroid device discovery أعادا `devices=[]`؛ لا AVD ولا هاتف متاح. لا دليل runtime للـSQLCipher/Room في APK الحالي، ولا UI smoke أو كاميرا/GPS خلفية على جهاز.
- **Card22 GPS:** بوابة الدقة اجتازت unit/build checks فقط؛ مهلة fallback الثابتة 60 ثانية غير مضبوطة من الأدمن، وسلوك provider callback/foreground service/mock-source ما زال يحتاج جهازًا. لا تدّعِ تحقق GPS فعليًا.
- **Card04:** لا لقطة مصدر تاريخية مسموح بها ولا mappings معتمدة؛ لا يُحل ذلك بالاتصال بـV2/Ubuntu أو اختلاق قيم. Cards24–30 و§13 تعتمد على البطاقات/الأجهزة/التكاملات وتظل غير مكتملة.
- المطلوب لمتابعة Card04: مصدر تاريخي معزول مصرح به ومصفوفة mappings معتمدة. ولاختبار Android: جهاز/AVD ظاهر في Mobile Dev. لا Ubuntu/V2 أو cutover.

## تحديث 2026-12-14 — Windows auth client
- أضيفت واجهة دخول وعميل جلسة آمن، لكن API الذي يبدأه التطبيق الافتراضي لا يركب خدمة auth أو قاعدة أعمال، لذلك يرجع `AUTH_NOT_CONFIGURED`. نجاح smoke الصناعي يثبت بروتوكول العميل والتخزين فقط، لا حساب دخول حقيقي. يلزم تكامل V3 محلي معتمد واختباره بقاعدة اختبار معزولة قبل عدّ Card21 مكتملة.
- Card21 ما زالت تفتقد مزامنة/عمليات أعمال ودور/تنزيلات كاملة وLAN والمنسق وتعافي التصميم، كما لا يوجد تثبيت/ترقية فعلية. المثبت غير موقّع وأداة builder prerelease.
- المانع العام الأسبق ما زال Card04: لا snapshot تاريخي مصرح به أو mappings معتمدة. لا تصل إلى V2/Ubuntu لسد الفجوة. Android runtime وCards24–30 و§13 أيضًا تمنع RC.
- آخر تحقق 14 ديسمبر: 157/157، PostgreSQL test PASS، syntax147، boundaries PASS، source/packaged smoke PASS، installer build PASS، baseline152/152؛ التفاصيل في `evidence/windows-auth-slice-2026-12-14.json`.

- أضيف SQLCipher 4.21.0، ومفتاح passphrase عشوائي مغلف بمفتاح Android Keystore، مع fail-closed على metadata مفقودة/تالفة. أُعيد بناء rep/admin debug وAndroidTest compile والنسخ غير الموقعة بنجاح عند 2026-12-14T09:47:49.4747066Z؛ التقرير evidence/android-room-encryption-build.json. runtime لم يُنفذ.
- اختبار synthetic جديد يغطي 20 جدولًا/34 صفًا من أنماط §04، ويثبت quarantine وإعادة تشغيل منقحة بلا إدخال أو ازدواج. لا يثبت source mapping ولا يزيل عائق اللقطة التاريخية؛ التفاصيل evidence/card04-migration-plan-review-2026-12-14.json.
- أضيف SQLCipher 4.21.0، ومفتاح passphrase عشوائي مغلف بمفتاح Android Keystore، مع fail-closed على metadata مفقودة/تالفة. أعيد البناء بعد تحديث التبعية؛ النتيجة الجديدة ستضاف عند اكتماله.
- أربعة Android instrumentation tests موجودة، بينها فحص عدم ظهور ترويسة SQLite وإعادة فتح DB ورفض envelope تالف. لم تُشغّل بعد التغيير. واجهة Mobile Dev أعادت `connected=false` ثم `devices=[]` ولا تكتشف AVD داخل `madar-v3/.tools/`; لا تستخدم ADB أو إعداد SDK عام بديلًا.
- صور Android ونتيجة 2/2 PASS القديمة تخص البناء قبل SQLCipher، وموسومة `pre-sqlcipher`. لا يوجد UI smoke حديث مع الـAPK الجديد، ولا جهاز هاتف فعلي.
- لا مسار ترقية من قاعدة Room plaintext أنشأها build اختبار سابق؛ التنفيذ الحالي يقفل إذا وُجد DB أو sidecar بلا بيانات مفتاح سليمة، ولا يمسحها/يستبدلها. يلزم runtime verification ثم قرار/ترحيل آمن إن ظهر أن هناك بيانات يجب حفظها.
- أول blocker عام Card04 لا يزال غياب source snapshot وmappings تاريخية معتمدة. Cards21–30/§13 مفتوحة؛ التسليم partial.

## أحدث تحديث — 2026-12-14، Windows Card21 جزئية
- Card21: shell معزول، queue مشفر، source/packaged smoke وinstaller build ناجح؛ لا login/sync أو عمليات أعمال/تنزيلات/LAN/تحرير Offline. لا اختبار تثبيت/ترقية فعلي. لا تعتبر البطاقة VERIFIED.
- توقيع/بناء: installer NSIS x64 غير موقّع لعدم توفر شهادة. electron-builder 27 alpha17 pre-release مطلوب حاليًا لتجاوز شجرة audit؛ audit صفر مع tar8.1.8، لكن tool prerelease يظل خطرًا. stable v26 ظهر فيها 14 findings وv25.1.0 ظهر فيها 21 ولم نعتمدها.
- أثر خارج المشروع من بروفة: %APPDATA%\MADAR V3 يحتوي connection-state.json وSQLite مشفرًا ومفتاح safeStorage وملفات Chromium أنشأها smoke الأول قبل عزل APPDATA. آخر تعديل 2026-12-14 09:12، وكل البروفات اللاحقة بقيت تحت .local-data/. طلب recursive cleanup للمجلد المؤكد رُفض تلقائيًا؛ لم نحاول الالتفاف، والمجلد لم يُحذف. البيانات synthetic فقط؛ لا V2/Ubuntu/API إنتاج.
- المصفوفة المتبقية: أول شرط عام Card04 بلا source snapshot أو mappings تاريخية معتمدة. Cards21–25 و27–30 وبوابات §13 جزئية/مفتوحة. حزمة التسليم تبقى partial، لا RC تشغيلي ولا جاهزة للمقارنة.
- الدليل المحلي evidence/windows-card21-evidence-2026-12-14.json وصورة الشاشة madar-v3/.artifacts/windows/MADAR-V3-dashboard-smoke.png.

## آخر تحديث — 2026-12-14 بعد التحقق من مخطط قاعدة V3 الدائمة
- `madar_v3_local` فُحصت read-only على endpoint V3 الثابت. state version 1 ببصمة `e5738c6c7ce704e4088338d5cd50a94dc0178473ad7b66ba66229a52c997aabd`، ومخططها 151/1208/1778/323؛ `report_selections` يستخدم قيدًا أقدم، ولا توجد report versions/selections. أمر `migrate:local-schema:v2` رفضها قبل إنشاء backup أو تغيير.
- لا تشغّل API على القاعدة ولا توسّع ترحيل v2 بمجرد مطابقة fingerprint؛ يلزم ترحيل منفصل يحافظ على مخططها وبياناتها. التكاملات تختبر بقواعد محلية عشوائية مؤقتة فقط.
- هذا عائق تشغيل محلي مستقل عن غياب snapshot V2/الموافقات التاريخية. لا يوجد اتصال Ubuntu أو بيانات V2.

## آخر تحديث — 2026-12-14 بعد تصدير Card12
- **Card12:** PDF عربي وPowerPoint RTL يتولدان عند الطلب. thumbnail الصور يفشل مغلقًا عند غياب الربط/القبول/المخزن/تطابق البصمة. اختيار note صريح بعد صورة على نفس الكارت ويظل المصدر محفوظًا. الأدلة synthetic. لا توجد عينة بنك تاريخية موثقة للمقارنة ولا صورة مقبولة من runtime كامل؛ لا تُحسب البطاقة VERIFIED.
- **محرك التصدير:** تسليم V3 يحتاج `npm ci` ثم `npm run install:report-browser` على كل نظام مستهدف. هذا ينزل Chromium محليًا لأول مرة؛ الحزمة لا تضم browser binaries لأنها خاصة بنظام التشغيل. غياب المحرك يمنع تصدير PDF برسالة خطأ آمنة.
- **قاعدة V3 المحلية:** schema version 1 القديمة ستتوقف عند bootstrap بسبب fingerprint mismatch. Migration v2 ببوابة exact fingerprint ونسخة `pg_dump` قبل تعديل قيدي `report_selections` موجودة ومختبرة على PGlite؛ لم تُطبّق على `madar_v3_local` الدائمة ضمن هذا الاستئناف.
- **مقارنة PowerPoint:** تحقّق XML من `rtl="1"` وغياب private notes ومراجع الصور في كل الشرائح، ولم يتوفر Corel/PowerPoint لتجربة فتح تطبيق مكتبي. المقارنة بعينة البنك/الخطوط المتوقعة مفتوحة.

## آخر تحديث — 2026-12-14 بعد بروفة PostgreSQL محلية لـCard26
- **Recovery:** نجحت بروفة PostgreSQL dump/restore لمخطط V3 وprobe صناعي بقواعد مؤقتة على loopback؛ الكود والتقرير موجودان. لم يعد صحيحًا القول إنه لا توجد أي بروفة، لكن لا تزال حزمة التعافي ناقصة: لا استرجاع ملفات/مفاتيح أو SQLite/عدادات أو وجهة ثانية أو جهاز، وتبعيات 04/07/24/25 غير مكتملة.
- **التحقق الحالي:** `npm test -- --test-concurrency=1` 145/145؛ recovery schema 155/1292/1920/348 مع cleanup متحقق؛ `check:syntax` 129؛ boundaries PASS؛ migration rehearsal 3/3 ثم 3 reused بلا issues؛ baseline 152/152.
- **الموقف:** Card26 IN_PROGRESS ولا تُحسب VERIFIED. RC الكامل يظل محجوبًا ببوابات §13 وبنود KNOWN-02/03/05/06/16/17 وغيرها؛ لا خدمة حقيقية أو cutover.

## آخر تحديث — 2026-12-14 بعد إكمال واجهة جزئية للتقارير وGPS
- **Card12 وقت كتابة التحديث السابق:** لم يكن التصدير والفتح البصري متاحين حينها؛ الحالة الحالية موضحة في التحديث الأحدث أعلاه.
- **Card13:** واجهة playback يومية بخط نسبي وroute proposal فقط. لا Android foreground/background service أو خريطة جغرافية أو أخذ عينات متغير أو جهاز فعلي.
- **Card04:** لا source snapshot أو mapping تاريخي معتمد؛ الاستيراد الحالي fixture صناعي 3 صفوف. لا تُقرأ قاعدة أو نسخة V2 ولا تنشأ قواعد تحويل تخمينية.
- **فحص مرئي:** أداة `node_repl` فشلت مرتين قبل عرض المتصفح بـ`The directory name is invalid. (os error 267)`؛ لا screenshots. مسار العمل الظاهر في البيئة لا يطابق checkout الفعلي `C:\Users\Carlos.wok\Desktop\carlos-madar`.
- **إصدارات الأجهزة (ملاحظة تاريخية قبل تجهيز أدوات V3):** وقت التحديث السابق لم تكن Java/Gradle/Android SDK في PATH ولم يكن APK متاحًا. أُنشئ لاحقًا Android test shell موثق في أحدث تحديث هذا الملف؛ ما زال لا يوجد هاتف فعلي أو تسجيل دخول/مزامنة، وRecovery Kit شامل ومراجعة الأداء على 10 مستخدمين غير منفذين.
- **التحقق الحالي:** `npm test -- --test-concurrency=1` 145/145، PostgreSQL schema 154/1290/1917/347، syntax 128، boundaries/rehearsal/baseline PASS. API/Web مغلقان، PostgreSQL الاختبار pre-existing على loopback 55432 PID 52392.
- **التسليم:** المجلد `MADAR-V3-DELIVERY` اتحدث إلى 184 ملفًا و183 hash صحيحًا، لكنه يظل partial وPENDING دون artifacts والأدلة أعلاه.
- **القبول:** mappings المحاسبية غير معتمدة، والملفات تظل scan-pending دون ماسح؛ عداد الفاتورة offline عرضة restore/reinstall. لا تعلن RC لحين استكمال بوابات §13 أو إبقائها صراحة تسليمًا جزئيًا عند العائق الخارجي.

## تحديث الحالة — 2026-12-14 بعد Cards 18–20
- **Cards 18–20:** أُنجزت شرائح proposal-only للرص وخدمة إصدار/تحصيل البيع وخدمة عامل backend؛ التفاصيل والاختبارات في `CURRENT-STATE.md`, `PROGRESS.md`, `TEST-RESULTS.md`. استبدل التوصيف الأقدم في KNOWN-18/19/20 بالتصحيح أدناه.
- **KNOWNS الجارية:** snapshot المصدر/المطابقة المعتمدة، الفحص المرئي، scanner، Android/Room/Keystore/أجهزة فعلية، rollback-protection لرقم Offline، mappings المحاسبية ومراجعة البيع. لا يوجد ما يبرر تشغيل V3 خارج المحاكاة المحلية.
- **KNOWN-08:** قاعدة `madar_v3_local` موجودة لكن بصمة schema أصبحت قديمة بعد إضافة مخطط العهد والمخزون؛ `ensureLocalV3Schema` يتطلب migration صريحة، لذلك لم نفتحها بالمخطط الجديد. تكامل PostgreSQL يستخدم قاعدة مؤقتة loopback. لا تُشغّل `api:local:db` إلى أن تجهز migration معزولة.
- **KNOWN-16:** DB/runtime المحليان متاحان الآن وsmoke `/` وsetup status نجح. عائق الفحص المرئي مستمر؛ computer-use helper فشل 3 مرات بـ`os error 267` قبل فتح متصفح، لذلك لا screenshots أو دليل responsive/theme. أُغلقت معاينة PGlite المؤقتة بعد الفشل وحُذف سكربتها.
- إدارة حسابات وأجهزة وسجل نشاط/تعارضات/اعتمادات متاحة في واجهة الأدمن، وhistory code/site للماكينات عبر API/واجهة. لا يجعل هذا البطاقات 05/06/09/10 مكتملة؛ snapshots والعملاء/الواجهات والقبول ما زالت واسعة.
- **تحديث KNOWN-14:** Card 07 صار عنده API upload/download chunked وfile links scoped للزيارة/الكارت وsoft-delete/restore preview وتقرير integrity. Windows DPAPI موصول في API المحلي. الملفات تظل pending؛ لا antivirus scan أو اعتماد نتيجة ولا UI إدارة. لا Android key/device أو cleanup لملف يتيم أو إصدار بعد v1.
- **تحديث Card 05/08 — 2026-12-15:** يوجد الآن `GET /api/v3/rep/maintenance-work` بصفحات keyset، ربط بحساب الموظف، وصلاحية `maintenance.work.read` وإسقاط آمن للحقول. لم يُوصل بعميل Android/Windows أو تخزين offline. queue worker ما زال loopback فقط؛ cursor معرض للرجوع عند استعادة قاعدة أقدم، ولا invoice service كامل؛ pull يعيد إيصالات عمليات صاحب الحساب ولا يعيد global payloads/attachments/entity snapshots.
- Card 16 أضيفت له خدمة backend ومخطط transaction لشراء مخزون الصيانة وعهد النقد والمواد والأدوات، لكن واجهة الأرصدة/الأوامر غير مبنية؛ لا خامات ورشة بدون رصيد ألواح ولا حجوزات/قص بواقي. متوسط التكلفة متحرك افتراض مؤقت يحتاج مراجعة مالك قبل التشغيل.
- نتائج آخر full suite: **106/106**، syntax **91**، schema **150/1211/1786/327**، boundaries PASS، migration rehearsal PASS، baseline **152/152**؛ تفاصيلها في TEST-RESULTS.

## KNOWN-01 — سجل المتابعة غير موجود عند الاستئناف
- الشدة: ملاحظة نطاق؛ لا تمنع التنفيذ.
- الدليل: لا يوجد .madar-development/ ولا madar-v3/ ولا الملفات المطلوبة في الحالة المحلية قبل إنشاء هذا السجل؛ §14 من الخطة يذكر أن Goal لم يبدأ وقت الوثيقة.
- المحاولات/البدائل: فحص أسماء الملفات محليًا والبحث في Git history عن madar-v3 و.madar-development؛ لم يظهر إنجاز V3.
- الأثر: يبدأ التقدم من البطاقة 00. لا يُنسب إنجاز من تقارير V2 أو madar-flow إلى V3.

## KNOWN-02 — بيانات الإنتاج غير متاحة ضمن هذا التفويض
- الشدة: قيد تحقق للترحيل النهائي؛ لا يمنع بناء محرك ترحيل واختباره صناعيًا.
- الدليل: §00 يمنع الاتصال بالخادم أو قواعد V2 أو تخزينها، و§02 يطلب إعلان غياب اللقطة بدل نسخها.
- الأثر: لا يمكن إثبات مطابقة تاريخ V2 الحقيقي. المطلوب هو عينات اصطناعية وتقرير استثناءات منقح.

## KNOWN-03 — Android SDK/runtime والأجهزة غير جاهزة
- الشدة: يمنع بناء/اختبار Android فعليًا؛ اختبارات PostgreSQL المحلية لم تعد محجوبة.
- الدليل: Java غير موجودة في PATH؛ `adb` موجود لكن لم تُحصَ الأجهزة أو يُشغّل emulator. PostgreSQL 18.7 binaries وcluster اختبار مستقل أصبحا تحت `madar-v3/.tools/` و`.local-data/`.
- المحاولات/البدائل: لا جهاز حقيقي أو emulator تم تشغيله؛ PostgreSQL المحلي مربوط حصريًا بـ127.0.0.1:55432 ويُستخدم لقواعد اختبار مؤقتة فقط.
- الأثر: لا ادعاء باختبار Room/Keystore أو APK على Android قبل توفير runtime/device معزول؛ لا يمنع استمرار وظائف V3 مستقلة.

## KNOWN-04 — الجرد الساكن قد لا يرى SQL الديناميكي
- الشدة: متوسطة؛ تؤثر في اكتمال مصفوفة الحقول والتحويل.
- الدليل: مولد المصدر يحلل CREATE TABLE/INDEX المكتوب و`ensureColumn` الحرفي فقط، ولا ينفذ migrations أو يبني SQL ديناميكيًا.
- المعالجة: إبقاء عناصر غير مرئية أو محتملة في REVIEW، وبناء اختبار تجريبي بلا مصدر حي؛ عدم استخدام تعداد schema المصدر الحي.

## KNOWN-05 — تحويل الحقول التاريخية لم يُعتمد بعد
- الشدة: مانع لإثبات ترحيل تاريخ V2، وليس مانعًا لتصميم V3 أو اختبار المحرك الصناعي.
- الدليل: مصفوفة 2026-12-13 بعد إضافة fields داخل V3 تسجل 1889 تعريف مصدر؛ 562 مرشحًا بنفس اسم حقل، و1268 يحتاج قرار تحويل/تمديد/أرشفة، و36 split حسب نوع الأمر، و23 archive-review. كلهم ما زالوا مراجعة؛ الاسم وحده لا يثبت التكافؤ.
- المحاولات/البدائل: أُضيف مخطط V3 منطقي و149 جدولًا PostgreSQL مع projections SQLite/Room، وخطة تمنع إسقاط السجلات غير المحسومة. المحرك يسجل بصمات وعدّادات وإشعارات فروق لثلاث شرائح صناعية فقط.
- الأثر: لا تشغيل أو ادعاء مطابقة تاريخية حقيقية. سيبقى تقرير التحويل جزئيًا ما لم يعتمد المالك كل استثناء في بيئة منفصلة لاحقًا.

## KNOWN-06 — محرك الترحيل يدعم شريحة دليل فقط
- الشدة: يمنع اعتبار بطاقة 04 أو ترحيل المصدر مكتملًا؛ لا يمنع مواصلة بناء وظائف V3 المستقلة.
- الدليل: `src/migration/synthetic-import.mjs` يملك قواعد صناعية محدودة لـ`clients` و`machines` و`employees` فقط. `LEGACY-<id>` في fixture الموظف معرّف تقني مشتق للاختبار وليس كودًا تاريخيًا؛ لا يثبت قرار ربط الموظف ولا يسمح بتحويل بيانات V2. أضيف `db/design/SOURCE-REVIEW-CATALOG.json` لتغطية 1889 صف field map و168 اسم جدول من مصدرين ساكنين؛ كل الحالات ما زالت REVIEW. 165 جدولًا بلا قاعدة تحويل يظهر `REVIEW_TABLE` ولا يُستورد.
- المحاولات/البدائل: اختبار PGlite اجتاز كل الجداول الـ165، وأثبت replay بلا تضاعف issues وعدم تخزين قيم الصف في reconciliation. `npm run rehearse:migration` يعيد إنشاء هدف PGlite من الصفر ويشغل fixture مرتين بلا زيادة أو issues. اختبارات PGlite وPostgreSQL أثبتت rollback بعد كتابة جزئية، ورفض الحقول/القواعد غير المعتمدة ومسارات الملفات وعلاقة العميل المفقودة. `migration_batch_tables` يحفظ counts وhashes والاستثناءات دون قيم المصدر.
- الأثر: لا ترحيل حقيقي أو كامل. أضف قواعد وصور صناعية لكل نطاق على حدة قبل أن تصف أداة الترحيل بالكاملة.

## KNOWN-07 — حماية تخمين كلمة المرور جزئية
- الشدة: تمنع اعتبار AUTH-01..03 مكتملة أو استخدام خدمة الدخول دون حماية إضافية.
- الدليل: `sessions.mjs` ينفذ scrypt ورسالة دخول عامة وحدًا دائمًا لكل مفتاح دخول مُجزّأ: 5 إخفاقات خلال 15 دقيقة تقفل المفتاح 15 دقيقة، والاعتماد الصحيح يمسح العداد. اختبار PGlite غطى حد المحاولات والقفل ومسح العداد.
- المحاولات/البدائل: لا عنوان IP موثوق من موصل reverse proxy في عقد الدخول حتى الآن؛ لا سياسة تنظيف/تشغيل لقاعدة V3 دائمة. سجل المحاولات لا يخزن login الخام لكنه لا يوقف توزيع الهجوم على أسماء متعددة.
- الأثر: تحسن مقاومة إعادة التخمين على اسم واحد فقط. يلزم rate limit على مستوى المصدر/حافة الشبكة ومراجعة تنظيف/الاحتفاظ قبل استخدام تشغيل حقيقي.

## KNOWN-08 — لا يوجد Pool/Bootstrap متصل ببدء API الافتراضي
- الشدة: يمنع تشغيل API أعمال من الأمر الافتراضي أو اعتباره إصدارًا قابلًا للاستخدام.
- الدليل: `pg` و`postgres-transaction-adapter.mjs` اختُبرا على PostgreSQL 18.7 محلي حقيقي. اختبار التكامل ينشئ Pool بقيم loopback ثابتة وقاعدة مؤقتة، ويختبر API handler. `api:local` لا ينشئ Pool ولا يمرر services، لذلك تبقى auth/sync 503 عند التشغيل الافتراضي.
- المحاولات/البدائل: لا DB URL أو إعداد اتصال إنتاجي أو خدمة خارجية؛ قواعد التكامل المؤقتة تُحذف بعد الاختبار. لا يوجد bootstrap/deployment config ضمن V3.
- الأثر: يلزم إعداد تشغيل محلي صريح بقيم V3 وحدود loopback، ثم اختباره قبل الواجهات. لا يبرر ذلك الاتصال بسيرفر Ubuntu أو أي قاعدة مشتركة.

## KNOWN-09 — حماية مفتاح الطابور وتكامل العملاء غير مكتملين
- الشدة: تمنع اعتبار WIN-01/APP-01/SYNC-01 مكتملة أو استخدام مخزن عمليات حقيقي.
- الدليل: `src/sync/encrypted-sqlite-queue.mjs` يحفظ SQLite records مشفرة بكتل AES-256-GCM ويدعم الاستعادة بعد reopen. يوجد `electron-safe-storage-key-provider.mjs` لكن اختبارات الموصل تستخدم mock؛ لم يُشغّل Electron أو DPAPI الفعلي، ولا Room/Keystore موجود.
- المحاولات/البدائل: اختبارات الذاكرة تغطي retry/dependencies/lease/receipt، واختبارات SQLite والمفتاح الاصطناعية تغطي التشفير وrollback وrestart وAAD ورفض fallback.
- الأثر: يلزم تشغيل آمن للـprovider بعد Electron ready والتحقق بDPAPI، إضافة Room migrations/Keystore، lifecycle آمن للحسابات والجهاز، leases وتطبيق العميل قبل تشغيل queue فعلية.

## KNOWN-10 — تغطية Windows runtime ما زالت جزئية
- الشدة: تمنع اعتبار Windows storage جاهزًا للتوزيع الكامل.
- الدليل المحدّث: npm run rehearse:windows:local وnpm run rehearse:windows:packaged نجحا. النسخة المجمّعة Electron 45.7.0 استخدمت واجهة safeStorage الفعلية لفتح/إعادة فتح طابور V3 مشفر في profile اختباري معزول. قاعدة الطابور بلا ترويسة SQLite أو اسم جدول مكشوف؛ أثر المفتاح يحمل protected safeStorage marker. انظر evidence/windows-safe-storage-runtime-2026-12-14.json.
- ما لم يُختبر: Node 22 على مضيف البناء، Windows بإصدارات أخرى، profile مستخدم مثبت، عملية طابور غير فارغة وتحديثها، أو تثبيت/ترقية NSIS. البروفتان الحاليّتان لا تختبران التثبيت.
- الأثر: جزء Electron safeStorage لم يعد mock-only، لكن بطاقة 21 تظل IN_PROGRESS إلى حين اكتمال تدفقات العمل والمزامنة والاختبارات المثبتة.## KNOWN-11 — كشف الرواتب يحتاج إدخال الحركات وواجهة واعتمادًا منفصلًا
- الشدة: يمنع اعتبار PAY-01/02 والبطاقة 14 مكتملين أو استخدام الصرف الفعلي.
- الدليل: `src/payroll/run-service.mjs` ينشئ snapshot للموظفين النشطين من salary_history وحركات الشهر، يرفض البيانات الناقصة والحالات اليدوية، ويسجل تطبيق الأقساط والقيد عند اعتماد كشف `prepared`. `database-service.mjs` يربط الصرف الجزئي بالرصيد والخزنة والدفتر. تكامل PostgreSQL صناعي اختبر المثال 6100، قسط 1000، الاعتماد/replay، والدفعات.
- المحاولات/البدائل: اختبارت transaction واحدة، idempotency، تطبيق قسط لا يخصم الخزنة مرة ثانية، تحديث حالة القسط، وتوازن دفتر المصروف/الالتزام/السلفة.
- الأثر: لا خدمة لإضافة/تعديل الأساسي والحضور والإضافي أو تسوية مرتبطة بعد الصرف، لا تذكير أو ملف موظف/تقارير/تصدير/واجهة، ولا ربط راتب بمركز القسم. الحسابات لا تبدأ دون mappings مفتوحة ومعتمدة، ولا يوجد bootstrap DB افتراضي.

## KNOWN-12 — خزنة ودفتر V3 شريحة فقط وتحتاج مراجعة محاسبية
- الشدة: تمنع اعتبار FIN-01/02 أو البطاقة 15 مكتملة أو استخدامها تشغيليًا.
- الدليل: `src/finance/treasury-service.mjs` يسجل إيراد نقدي ومصروف فئة ومركز تكلفة وتحويلًا من/إلى الحساب الرئيسي عبر clearing؛ CIB يوزع المبلغ بالقروش على DISTINCT machines من زيارات مكتملة مع اختيار الخزنة أو البنك. اختبارات PostgreSQL اصطناعية تغطي duplicate visits، زيارة pending، صفر ماكينات، replay، overspend، over-return وتوازن القيد.
- المحاولات/البدائل: حركات الأموال داخل transaction مع قفل خزنة، mapping حساب معتمد، وفترات مفتوحة؛ لا يُسجل تحويل الحساب الرئيسي كإيراد ولا يجمع رصيده.
- الأثر: لا تقارير دخل وربح/تدفق/مراكز، أو مصروف على أمر/مسار/زيارة، أو عهدة ومخزن وتسويات وردّ، أو CIB approval/reallocation لإيراد شهر سابق. آلية إقفال الفترات وchart of accounts لا زالت غير معدة، وسياسة عرض الخصومات والأجور تحتاج مراجعة محاسبية.

## KNOWN-13 — دورة الصيانة والدليل بلا واجهة متكاملة أو تقرير
- الشدة: تمنع اعتبار MNT-01..03 والبطاقة 11/12 مكتملة.
- الدليل: خدمة V3 تنفذ دورة CIB والزيارات والأسباب والتصريح والمتابعة وإعادة الفتح. بطاقة 10 لديها create commands للعميل والمنطقة والموقع والماكينة، وتغيير كود/موقع الماكينة بتاريخ وversion checks، ومسار قراءة paged. أضيف web shell يعرض الدليل وأوامره، لكن ليس متصلًا بruntime DB تلقائي ولا لديه مراجعة بصرية أو قراءة machine history. لا صور أو رفع/استكمال أو مراجعات/تقارير PDF وPowerPoint أو GPS.
- المحاولات/البدائل: PGlite واختبارات PostgreSQL المحلية اختبرت المسارات ببيانات صناعية؛ API القراءة يطبق allowlist حقول ولا يشمل الملاحظات الداخلية أو الاتصال. اختبار الأصول و`auth/me` نجح؛ computer-use helper لم يبدأ، لذا لا توجد screenshots.
- الأثر: لا يمكن مقارنة دورة صيانة كاملة أو إنتاج مستند بنكي. يلزم runtime وواجهة V3 متكاملة وإكمال الروابط/الصور والتقرير، مع فصل الملاحظات الداخلية عن العامة.

## KNOWN-14 — المرفقات مشفرة لكن الفحص والواجهة ودورة الإصدار ناقصة
- الشدة: تمنع اعتبار BCK-03/MNT-03 أو البطاقة 07 مكتملة، وتحجب تنزيل الملفات الجديدة.
- الدليل: `file-transfer-service.mjs` وAPI يدعمان نقلًا مجزأً حتى 256 KiB، استكمالًا بعد إعادة التشغيل، replay مرتبطًا بالجلسة والجهاز، وتحقق حجم/SHA-256؛ المخزن staging مشفر وWindows DPAPI موصول. `file-link-service.mjs` يقيد الزيارة/الكارت حسب صلاحية المندوب، ويضيف soft-delete/restore preview وتقرير integrity. `LOCAL-FILE-STORE.md` يسجل العقد والحدود. اختبارات صناعية وnative DPAPI مرّت.
- المحاولات/البدائل: Windows runtime يحقن Defender AMSI ويفحص بايتات المخزن المشفر في الذاكرة. يتطلب AM service/AV/real-time وتوقيعات لا تتجاوز 7 أيام؛ غير متوفر/timeout/result غير معروف يظل pending. نتيجة clean تسجل scanner/version/digest/actor في `file_operations` و`audit_log`; detected يعزل local location ويمنع الربط والتنزيل. بروفة UI استخدمت Defender الحقيقي ورجعت clean بتوقيع `1.465.96.0`.
- الأثر: Card07 ما زالت IN_PROGRESS؛ المراجعة متاحة على Windows فقط ولم تُختبر عينة كشف malware فعلية، وAMSI لا يعطي ضمانًا ضد كل تهديد. لا Android Keystore/Room أو مزامنة مرفقات Android، لا file versions بعد v1، ولا أداة تنظيف/reconcile لblob يتيم بعد فشل معاملة الفهرس. روابط الحذف تستبقي الأصل.
- تحديث 2026-12-15: أصبح replay لإنشاء upload transfer يرفض إعادة استخدام operationId عند تغيير displayName؛ الاختبار الصناعي transfer 3/3، syntax181، boundaries وbaseline152/152 PASS. لا يزيل ذلك أيًا من الحدود أعلاه.
- تحديث 2026-12-15: أضيفت معاينة API محدودة لسجلات الملفات غير المرتبطة، وتستبعد مراجع الأعمال والروابط المحذوفة والتحويلات الجارية، ولا تحذف أو تعدّل. الاختبارات المركزة file 3/3 وAPI 2/2، syntax181 وboundaries PASS. لا تفحص blobs مادية ولا توجد واجهة إدارية لها؛ Card07 تظل IN_PROGRESS.
- تحديث 2026-12-15: أضيفت واجهة زر/جدول داخل مركز صحة النظام وبروفة فعلية على قاعدة PostgreSQL مؤقتة مع سجل synthetic؛ 22 screenshot، 0 browser errors/overflow، والمسار أعاد 200 وظهر الصف والتنبيه. بعد التكامل full suite 206/206، syntax181، boundaries، baseline152/152 PASS. فحص المحتوى والقرص، الماسح، إصدارات Android، ودورة استعادة/تنظيف حقيقية ما زالت غير موجودة.
- تحديث 2026-12-15: أضيفت مراجعة Defender AMSI الفعلية في Windows وفحص content-digest audit. workflow/API 7/7 PASS؛ بروفة UI 23 لقطة و0 browser errors، actual result clean/signature `1.465.96.0`؛ full serial suite 208/208، syntax183 وboundaries/baseline PASS. Android upload تحقق لاحقًا باختبار JVM loopback 1/1 لكل flavor وبناء 31/31 لكل flavor؛ لا Android runtime.

## KNOWN-15 — pull المزامنة يعيد نتائج العمليات فقط
- الشدة: تمنع اعتبار SYNC-03 أو البطاقة 05/08 مكتملة.
- الدليل: `GET /api/v3/sync/pull` يقرأ `sync_pull_events` بcursor متزايد ويعيد حالة العملية/الكيان/النسخة لصاحب الحساب مع `sync.pull`؛ لا يعيد payload.
- المحاولات/البدائل: PGlite اختبر التصفح والاستئناف والنطاق والـallowlist، وPostgreSQL المحلي اختبر حدثًا حقيقيًا من خدمة صيانة داخل المعاملة ومنع المندوب من رؤية حدث الأدمن.
- الأثر: لا snapshots أو تغييرات كيانات، ولا إرسال نشر الأدمن لمستخدم آخر، ولا قرارات conflict/approval ذرية. يلزم سجل أحداث نطاقه وصلاحياته وتعريفه لكل كيان قبل الاعتماد عليه لمزامنة البيانات.

## KNOWN-16 — مراجعة واجهة الويب المرئية متعذرة
- الشدة: تمنع قبول Card 09 واختبارات المقاسات/الوضعين؛ لا تمنع تطوير واختبار بقية المراحل محليًا.
- الدليل: `api:local:db` وPGlite integration يثبتان أن runtime V3 يعمل محليًا على loopback. فشل computer-use helper ثلاث مرات سابقة، وفشلت محاولة `node_repl` أخرى في 2026-12-14 قبل `list_apps` برسالة `The directory name is invalid. (os error 267)`؛ لم تُلتقط screenshots.
- المحاولات/البدائل: خدمة API الاختبارية وقاعدة loopback المؤقتة انتهتا؛ لا حساب اختبار محفوظ أو خدمة دائمة. لا يوجد متصفح آلي متاح داخل حزمة V3.
- الأثر: responsive/theme وRTL وتفاعلات login/directory/admin لم تُراجع بصريًا. يلزم إصلاح helper قبل إعادة محاولة بشرية/آلية ملتزمة بقناة CUA.

## KNOWN-17 — عداد الفواتير Offline لا يقاوم استرجاع نسخة أقدم
- الشدة: مانع لإصدار فاتورة Offline نهائية بأمان.
- الدليل: `v3_offline_invoice_ranges.next_number` و`v3_offline_invoice_number_reservations` محفوظان في ملف SQLite نفسه؛ اختبارات الإغلاق وإعادة الفتح والتلاعب نجحت، لكنها لا تحاكي rollback للملف إلى backup أقدم أو إعادة تثبيت.
- الأثر: قد يعيد جهاز قديم تخصيص رقم محلي طُبع سابقًا قبل وصوله للخادم. سيرفض الخادم ازدواج الرقم عند المزامنة، لكنه لا يمنع ورقتين مطبوعتين قبلها. أمر الحجز الحالي لا ينشئ فاتورة ولا يطبعها.
- المطلوب: مخزن monotonic مستقل عن backup أو آلية موثوقة من النظام تمنع rollback، ثم اختبار استعادة نسخة أقدم على جهاز Windows V3 معزول؛ لا يوجد هذا الدليل حاليًا.

## KNOWN-18 — Card 16 لا تزال جزئية وسياسة تقييم المخزون مؤقتة
- الشدة: تمنع قبول INV-01/02 أو اعتبار المشتريات/العهد جاهزة للتشغيل.
- الدليل: `inventory-custody-service.mjs`, `inventory-query-service.mjs` وواجهة `المخزون والعُهد` تدعم الكتالوج ومخزن الصيانة والسعر المرجعي اليدوي، عهد النقد/المواد/الأدوات، الشراء/الصرف/الاستهلاك/الرد وقراءة الرصيد/الحركة. PGlite وPostgreSQL/API اختبرا 1000−350−200=450 و10−4−2=4 وتوازن الدفتر؛ suite الحالي 136/136.
- التحديث: أضيفت مشتريات خامة الورشة المنفصلة عن رصيد الألواح، التسوية الإدارية متعددة البنود، وإدارة البواقي والحجز والتحرير وتأكيد القص ومراجعة تكلفة الأدمن بقيد متوازن. اختبر المخزون/العهدة وAPI.
- ما يظل مفتوحًا: فحص واجهة بصري، اعتماد سياسة تقييم المخزون/فتح الرصيد، ومراجعة محاسبية؛ لا تعتبر Card16 VERIFIED ولا تستخدمها تشغيلًا.

## KNOWN-19 — دورة عرض السعر Card17 ليست اعتمادًا تجاريًا كاملًا
- الشدة: يمنع قبول PRICE-01/02 أو إنشاء/إعادة تسعير عرض سعر معتمد.
- الدليل: `pricing-calculator.mjs` و`packaging-calculator.mjs` و`pricing-service.mjs` تحفظ مسودات `quotations/quote_versions/cost_snapshots/packaging_lines`، مع diff قرار السعر المرجعي وواجهة تسعير. أمثلة القروش والتغليف وfull suite الحالي 136/136.
- ما يظل مفتوحًا: لا دورة تقديم/قبول عرض أو PDF/طباعة/هوية، لا أمر ورشة يتبع موافقة العميل، ولا re-pricing مربوط بإقفال التكلفة الفعلية. السعر المحفوظ لا يمثل موافقة عميل أو إصدار فاتورة.
- الأثر: Card17 IN_PROGRESS ولا يُعامل كمستند تجاري جاهز.

## KNOWN-20 — Card18 proposal للقص بلا تكامل Corel أو اعتماد إنتاج
- الشدة: تمنع اعتبار اقتراح الرص حقيقيًا أو مقبولًا ضمن INV-02/PRICE-02.
- الدليل: محرك المستطيلات يعيد SVG و`previewOnly=true`; مصدر الخامة والباقي يُراجعان من V3، لكن مخزون الألواح غير متحقق، ولا تُحجز البواقي.
- الحدود: لا CDR/DXF أو إعادة فتح داخل Corel، لا أشكال حرة أو دوران غير 90°، لا ملف تصميم مرتبط/خطة محفوظة/تعديل عامل. الباقي يمكن أن يصبح محجوزًا بعد الاستجابة.
- المطلوب: تحقق Corel مستقل عن التصدير، تأكيد مشغل وحجز ذري قبل التنفيذ، واختبار تطابق هندسي وتوافق المخزون؛ الملف الأصلي لا يُمس.

## KNOWN-21 — Card19 إصدار ودفعات البيع backend فقط
- الشدة: تمنع SALE-01..03 وRC تجاري متكامل.
- الدليل: `sales-invoice-service.mjs` يصدر فاتورة مباشرة على رقم محجوز لجهاز Windows، ويتطلب حسابات `accounts_receivable`, `sales_revenue`, و`sales_tax_payable` عند وجود ضريبة. التحصيل النقدي ينشئ سندًا واحدًا ودفعات موزعة ويمنع تجاوز الرصيد. كشف العميل قراءة فقط عبر API.
- الحدود: لا mappings معتمدة/مراجعة محاسبية، quote approval أو work order، UI إصدار/تحصيل، PDF أو طباعة، reminders/تصدير كشف، دفعات أجل أو إلغاء/عكس/تسوية/استرداد. حقول الخصم/الاستحقاق تغير مخطط V3 فقط ولا توجد migration للقاعدة المحلية القديمة. عداد Offline لا يقاوم restore (KNOWN-17).
- المطلوب: اعتماد chart/mappings، إكمال تدفق البيع والمستند والواجهة مع اختبارات مرئية، وتوفير monotonic counter آمن قبل طباعة Offline. لا تغيير أرقام بعد الإلغاء ولا إعادة استخدام.

## KNOWN-22 — Card20 خدمات العامل دون Windows workspace
- الشدة: تمنع تشغيل الورشة على جهاز عامل أو قبول WO-01.
- الدليل: `work-order-service.mjs` وخدمات القائمة/API تدير الاستلام بعامل واحد، segments الوقت، مراحل النطاق، مصروفًا معلقًا، وإدخال تسليم من الأدمن. اختبارات PGlite تثبت الحواجز وإخفاء السعر في قائمة العامل.
- الحدود: لا عميل Windows/UI أو تخزين عمل محلي Offline أو إدارة إنشاء/إسناد أمر من عرض معتمد؛ مراجعة/رفض المصروف وتوزيعه على التكلفة الفعلية غير موجودين. لا اختبار بصري أو بقاء بعد إغلاق العميل.
- المطلوب: Windows client مستقل وتدفق واجهة عامل/أدمن، وخدمة اعتماد للمصروف وتسوية فعلية، واختبارها على Windows معزول قبل اعتبار Card20 مكتملة.

## KNOWN-23 — قاعدة V3 المحلية أقدم من ترحيل v2 المدعوم
- الشدة: تمنع تشغيل API المحلي على `madar_v3_local`، ولا تمنع الاختبار بقواعد مؤقتة.
- الدليل: فحص read-only على `127.0.0.1:55432` أظهر version 1 ببصمة غير مدعومة (`e5738c6c…c997aabd`) ومخطط 151/1208/1778/323. قيدا `report_selections` أقدم من الشكل الذي يتوقعه migration v2. صفوف `report_versions` و`report_selections` صفرية.
- المحاولة/النتيجة: `npm run migrate:local-schema:v2` عاد بـ`LOCAL_SCHEMA_MIGRATION_UNSUPPORTED` قبل `pg_dump` أو كتابة. لم يُنشأ backup ولم يتغير المخطط أو البيانات.
- المطلوب: تحليل source schema/history محليًا وبناء ترحيل منفصل transactional مع backup واستعادة/مصالحة قبل تشغيل قاعدة التطوير. لا تسمح بتوسيع migration لمجرد version 1 أو fingerprint وحده؛ استخدم PostgreSQL المؤقت للاختبارات.

## تحديث أخير — 2026-12-14، نتائج الواجهة والحزمة
- أصبح لدينا 11 screenshot لصفحات ويب محددة، و0 browser/HTTP errors، RTL وبدون overflow على 1440×960 و390×844؛ التوصيف الأقدم «لا صور واجهة» يُقرأ كتاريخي. لا يوجد قبول بصري شامل أو تطبيق Windows/Android.
- الاختبارات الحالية 150/150، PostgreSQL 154/1290/1917/347، syntax 137، migration/recovery/UI/boundaries/baseline PASS في حدودها المسجلة. مصدر تاريخ V2/mappings، Windows/Android، ماسح الملفات، تعافي كامل و§13 تبقى غير مكتملة.
- حزمة المراجعة: 255 ملفًا، 254 بصمة صحيحة، 165 ملف مصدر مطابق، بلا روابط نسبية مكسورة أو ملفات فارغة أو ملفات ذات أسماء/امتدادات محظورة.

## أحدث تحديث — 2026-12-14، Android Cards22–23 جزئية
- تم تجاوز ضغط ذاكرة المحاكي الذي كان يسبب حوار ANR من Android System UI: المحاولة على 1.5GB لم تقبل بصريًا، ثم إعداد 1GB أعطى ذاكرة مضيف حرة قرابة 650MB ولقطتي rep/admin نظيفتين. تقرير smoke الحالي PASS، ويُحتفظ بالصور والتقرير. ذلك لا يعد اختبار جهاز حقيقي.
- تطبيق المندوب يحتفظ بزيارات synthetic محليًا، Room، طابور AES-GCM، صور staged ومشفرة، خدمة foreground للموقع وحالة صريحة للأخطاء. Worker لا يرسل شبكة. تطبيق الأدمن شاشة Online-only بلا live metrics أو إجراءات حقيقية.
- البناء: APK debug للمندوب 3,065,600 بايت وSHA-256 90A19BE486823731FC61A92819852EDBF4B6C738743EA10A655B620675ED52FE؛ APK debug للأدمن 3,065,668 بايت وSHA-256 66BC06180AEAA8297B03FE4002C3B83A09295204FC9161A1C3DD29AF27BFDED8. release غير موقع وغير مرفق. Instrumentation 2/2 PASS.
- المتبقي: لا مصادقة/اتصال API/مزامنة، خريطة أو إجراءات إدارة Android، تشفير كامل لقاعدة Room أو ترقية، اختبار GPS بالخلفية/الكاميرا/الانقطاع على هاتف حقيقي، أو توقيع مستقل. Cards22–23 IN_PROGRESS.
- سطر المشروع وقت تحديث سابق: suite 154/154، syntax143، boundaries PASS، schema-draft1/1، synthetic migration 3 imported + 3 reused، baseline152/152. الأحدث 155/155 موثق أعلى الملف. أول شرط عام ما زال Card04؛ الحزمة تظل partial.



## تحديث 2026-12-16 — Card25 releases وstatic Vercel preview
- سجل الإصدارات يستخدم الجداول الموجودة وصلاحية `devices.manage`؛ لا يضيف توزيع ملفات/تنزيل APK أو تحديثًا تلقائيًا. Card25 تظل IN_PROGRESS.
- المعاينة المولدة static تستخدم بيانات صناعية مكتوبة في `preview-shim.mjs`. لا API/قاعدة/حساب فعلي، وكل POST/PATCH لا يكتب شيئًا. لا تستخدم الرابط لتجربة معاملات حقيقية أو بيانات عملاء.
- بروفة Playwright 29 حالة و0 أخطاء/overflow لا تعادل تحققًا على backend، جهاز Android أو بيانات حقيقية. محاولة Vercel رجعت `login_required` قبل إنشاء رابط؛ يلزم إعادة تسجيل المالك للدخول. إن نجح deployment المؤقت لاحقًا ينتهي بعد 60 دقيقة ما لم يُعمل claim.
- baseline checker لا ينجح حاليًا لأن SHA HEAD المثبت `7bf30cbe…` أقدم من HEAD الفعلي `30f171145…`؛ لا تُعدّل fingerprints أو قاعدة البيانات لتغطية هذا الانحراف تلقائيًا.


# MADAR V3 local baseline

Captured before any V3 code or delivery write on 2026-12-13 (Africa/Cairo).
This is a read-only fingerprint of the pre-existing workspace; file contents are not copied here.

## Repository identity
- Root: C:\Users\Carlos.wok\Desktop\carlos-madar
- Branch: feat/cloud-neon-vercel
- HEAD: 7bf30cbe1a9601fa09958481f91f84aa589a13bc
- Local main ref: 7ee5b30519b04897fe34c184cd6bbac07954da82
- origin/feat/cloud-neon-vercel local tracking ref: 7bf30cbe1a9601fa09958481f91f84aa589a13bc
- Worktree layout: one checkout at this root; no additional worktree was listed.
- Index: 0 staged paths at baseline.
- V3 source, tracking, sibling delivery directories: absent before this file was created.

## Pre-existing working-tree changes
- 152 status entries: 112 modified, 4 deleted, 36 untracked (including root audit/plan artifacts).
- The status and SHA-256 manifest below fingerprints every changed, deleted, or untracked path. This preserves work present before V3.
- No cleanup, checkout, reset, stash, staging, or file restoration was performed.

### Exact porcelain status
 M madar-v2/.env.example
 M madar-v2/ANDROID_PACKAGING.md
 M madar-v2/CLOUD_MIGRATION.md
 M madar-v2/android/app/build.gradle
 M madar-v2/android/native-platform/app/build.gradle.kts
 M madar-v2/android/native-platform/app/src/main/res/xml/network_security_config.xml
 D madar-v2/api/cron/backup-to-drive.js
 M madar-v2/api/cron/photo-deletion-purge.js
 M madar-v2/capacitor.config.ts
 M madar-v2/client/src/lib/api.js
 M madar-v2/client/src/modules/auth/SignInPage.jsx
 M madar-v2/client/src/modules/dashboard/OverviewPage.jsx
 M madar-v2/client/src/modules/finance/FinancePage.jsx
 M madar-v2/client/src/modules/finance/finance-operation-id.js
 M madar-v2/client/src/modules/maintenance/OrderDetail.jsx
 M madar-v2/client/src/modules/settings/SettingsPage.jsx
 M madar-v2/client/src/modules/workshop/CutPlanPartRow.jsx
 M madar-v2/client/src/modules/workshop/CutPlanPreviewModal.jsx
 M madar-v2/client/src/modules/workshop/CutPlanTemplateManagerModal.jsx
 M madar-v2/client/src/modules/workshop/PieceCalculatorSummary.jsx
 M madar-v2/client/src/modules/workshop/QuotationEstimatorModal.jsx
 M madar-v2/client/src/modules/workshop/TechnicianWorkspacePage.jsx
 M madar-v2/client/src/modules/workshop/WorkshopOrderDetail.jsx
 M madar-v2/client/src/modules/workshop/WorkshopPage.jsx
 M madar-v2/client/src/modules/workshop/workshop.css
 M madar-v2/client/vite.config.js
 M madar-v2/desktop-app/main.cjs
 M madar-v2/desktop-app/offline.html
 M madar-v2/desktop-app/server-settings.html
 M madar-v2/desktop-app/sign_and_deploy.sh
 M madar-v2/desktop-app/update.ps1
 M madar-v2/package-lock.json
 M madar-v2/package.json
 M madar-v2/scripts/build-android.js
 M madar-v2/scripts/build-desktop.js
 D madar-v2/scripts/gdrive-backup-sync.js
 M madar-v2/scripts/migrate-sqlite-to-neon.js
 D madar-v2/scripts/upload-storage-to-gdrive.js
 M madar-v2/scripts/verify-neon-modules.mjs
 M madar-v2/scripts/verify-postgres-schema.mjs
 M madar-v2/server/app.js
 M madar-v2/server/config/env.js
 M madar-v2/server/database/init.js
 M madar-v2/server/database/neon-connection.js
 M madar-v2/server/database/neon-executor.js
 M madar-v2/server/database/neon-init.js
 M madar-v2/server/database/postgres-schema.js
 M madar-v2/server/database/schema.postgres.sql
 M madar-v2/server/modules/clients/neon-service.js
 M madar-v2/server/modules/clients/routes.js
 M madar-v2/server/modules/finance/invoices.service.js
 M madar-v2/server/modules/finance/neon-invoices.js
 M madar-v2/server/modules/finance/routes.js
 D madar-v2/server/modules/gdrive-storage.js
 M madar-v2/server/modules/maintenance/cloud-storage-explorer.js
 M madar-v2/server/modules/maintenance/neon-export.js
 M madar-v2/server/modules/maintenance/neon-follow-ups.js
 M madar-v2/server/modules/maintenance/neon-machine-import.js
 M madar-v2/server/modules/maintenance/neon-maintenance.js
 M madar-v2/server/modules/maintenance/neon-photo-review.js
 M madar-v2/server/modules/maintenance/neon-trip-folders.js
 M madar-v2/server/modules/maintenance/routes.js
 M madar-v2/server/modules/notifications/email.js
 M madar-v2/server/modules/notifications/routes.js
 M madar-v2/server/modules/rep/automatic-diagnostics.js
 M madar-v2/server/modules/rep/neon-location.js
 M madar-v2/server/modules/rep/neon-machine-corrections.js
 M madar-v2/server/modules/rep/neon-support.js
 M madar-v2/server/modules/rep/neon-visit-sync.js
 M madar-v2/server/modules/rep/routes.js
 M madar-v2/server/modules/supervisor/routes.js
 M madar-v2/server/modules/system/backup.js
 M madar-v2/server/modules/system/health.js
 M madar-v2/server/modules/system/neon-backup.js
 M madar-v2/server/modules/system/neon-release-artifacts.js
 M madar-v2/server/modules/visibility.js
 M madar-v2/server/modules/workshop/cut-planning.service.js
 M madar-v2/server/modules/workshop/job-templates.service.js
 M madar-v2/server/modules/workshop/neon-cut-snapshots.js
 M madar-v2/server/modules/workshop/neon-workshop.js
 M madar-v2/server/modules/workshop/piece-costing.service.js
 M madar-v2/server/modules/workshop/profile-cut-planning.service.js
 M madar-v2/server/modules/workshop/quotations.service.js
 M madar-v2/server/modules/workshop/routes.js
 M madar-v2/server/modules/workshop/service.js
 M madar-v2/server/modules/workshop/technician.service.js
 M madar-v2/test/accounting-ledger.test.js
 M madar-v2/test/android-packaging.test.js
 M madar-v2/test/auth.test.js
 M madar-v2/test/cloud-storage-explorer.test.js
 M madar-v2/test/desktop-packaging.test.js
 M madar-v2/test/finance-operation-id.test.js
 M madar-v2/test/finance-settlement-idempotency.test.js
 M madar-v2/test/job-costing-production.test.js
 M madar-v2/test/maintenance-multi-area.test.js
 M madar-v2/test/n8n-delivery.test.js
 M madar-v2/test/p2-cut-planning.test.js
 M madar-v2/test/p5-workshop-quotation-integration.test.js
 M madar-v2/test/p6-cut-offcut-issue.test.js
 M madar-v2/test/phase3-warehouse.test.js
 M madar-v2/test/phase4-finance.test.js
 M madar-v2/test/piece-costing-calculator.test.js
 M madar-v2/test/pilot-integration-regression.test.js
 M madar-v2/test/production-offcuts-quality.test.js
 M madar-v2/test/r4-quotation-cut-snapshot.test.js
 M madar-v2/test/r6-integration-invariants.test.js
 M madar-v2/test/r8-operational-ledger.test.js
 M madar-v2/test/rep-automatic-diagnostics.test.js
 M madar-v2/test/s3-workshop-reservations.test.js
 M madar-v2/test/system-health.test.js
 M madar-v2/test/ui-design-system.test.js
 M madar-v2/test/windows-release-candidate.test.js
 M madar-v2/test/workshop-cost-closeout.test.js
 M madar-v2/test/workshop-job-templates.test.js
 M madar-v2/test/workshop-production-gate.test.js
 M madar-v2/vercel.json
?? MADAR-API-INDEX-2026-12-11.md
?? MADAR-GAPS-2026-12-11.md
?? MADAR-SYSTEM-PATHS-2026-12-11.md
?? MADAR-V3-MASTER-PLAN.md
?? madar-v2/LOCAL_NEON_RECOVERY.md
?? madar-v2/api/cron/backup-neon.js
?? madar-v2/api/cron/invoice-due-reminders.js
?? madar-v2/client/src/modules/maintenance/maintenance-photo-upload.js
?? madar-v2/client/src/modules/workshop/WorkshopProductionSettingsModal.jsx
?? madar-v2/scripts/generate-postgres-schema-fresh.mjs
?? madar-v2/scripts/mirror-neon-to-local.mjs
?? madar-v2/scripts/restore-neon-drill.mjs
?? madar-v2/scripts/run-tests.mjs
?? madar-v2/server/database/neon-schema-migrations.js
?? madar-v2/server/modules/finance/invoice-due-reminders.js
?? madar-v2/server/modules/finance/invoice-lifecycle.js
?? madar-v2/server/modules/finance/neon-invoice-lifecycle.js
?? madar-v2/server/modules/maintenance/photo-client-upload.js
?? madar-v2/server/modules/operations-events-stream.js
?? madar-v2/server/modules/private-blob-storage.js
?? madar-v2/server/modules/workshop/neon-production-settings.js
?? madar-v2/server/modules/workshop/production-settings.js
?? madar-v2/server/modules/workshop/work-session.service.js
?? madar-v2/test/auth-setup-form.test.js
?? madar-v2/test/env-config.test.js
?? madar-v2/test/invoice-due-reminders.test.js
?? madar-v2/test/maintenance-photo-client-upload.test.js
?? madar-v2/test/mirror-neon-to-local.test.js
?? madar-v2/test/neon-connection.test.js
?? madar-v2/test/neon-maintenance-photo-upload.test.js
?? madar-v2/test/neon-schema-migrations.test.js
?? madar-v2/test/operations-events-stream.test.js
?? madar-v2/test/private-blob-storage.test.js
?? madar-v2/test/restore-neon-drill.test.js
?? madar-v2/test/workshop-rotation-removal.test.js
?? madar-v2/test/workshop-work-session.test.js

### Changed file fingerprints
 M | madar-v2/.env.example | 5173 bytes | sha256:2a31d8ee25342034fa07cf6ed5b2d52e736910bfa026fd844921f043b337c159
 M | madar-v2/ANDROID_PACKAGING.md | 20166 bytes | sha256:f200d2958e1fd323e92b913ff035b4345d6f4262a2f2926daba67c72344e30de
 M | madar-v2/CLOUD_MIGRATION.md | 20339 bytes | sha256:cbe23dea18adc2f3a0992e2a8545925bd342cb1eaf4fb58143c92c9841a4c501
 M | madar-v2/android/app/build.gradle | 5878 bytes | sha256:c46a3684074e116b339d8be94f6f8c3348165c7816175f71a014297969ca9371
 M | madar-v2/android/native-platform/app/build.gradle.kts | 7553 bytes | sha256:e46c03d5c2e588db248d009250c0f98b1ca709c36993c0f6d5758a5cf6bb8ea4
 M | madar-v2/android/native-platform/app/src/main/res/xml/network_security_config.xml | 264 bytes | sha256:8c0633d76d7099322a1300e66dd07e185b64395e1ba936156018d5e208c45088
 D | madar-v2/api/cron/backup-to-drive.js | absent (deleted in worktree)
 M | madar-v2/api/cron/photo-deletion-purge.js | 1658 bytes | sha256:53d7625105883a7d109a23d61146794b0ecd6fa462f7010b583a1f6a48e2720a
 M | madar-v2/capacitor.config.ts | 2355 bytes | sha256:3820065e406b66c5ede52500e53ac7693db9b61448f0771801d4413c678070bf
 M | madar-v2/client/src/lib/api.js | 7115 bytes | sha256:1d2cf0dc415f1cc432245ae054f8a5dbe8fa4737b05dd027eb2821eb596cef6c
 M | madar-v2/client/src/modules/auth/SignInPage.jsx | 12035 bytes | sha256:dc34c00db779b5b9464c7fc3b25b95cff55253461b66f62139bd499e7da6200f
 M | madar-v2/client/src/modules/dashboard/OverviewPage.jsx | 29916 bytes | sha256:bdb34aa3436f261c6bd1aaade4d31698aa13c7ed2c82f340edcb193098c0a00e
 M | madar-v2/client/src/modules/finance/FinancePage.jsx | 55684 bytes | sha256:5fe864e3e3e1f4bc9a9fa967eb120fbbc62dc48cd1bfb0051bcb3a4468c2de73
 M | madar-v2/client/src/modules/finance/finance-operation-id.js | 9592 bytes | sha256:2c7a42949acbda8690095ffcaacc9451f321a04fe0a9619143250f1de2775f63
 M | madar-v2/client/src/modules/maintenance/OrderDetail.jsx | 118599 bytes | sha256:d807379166ba741231675a8414dedd7e671dacd402eaf93678e611619b6dc390
 M | madar-v2/client/src/modules/settings/SettingsPage.jsx | 52808 bytes | sha256:2414835998a3f7bfa532bb598254e22ddde9d0a76c4f812cc1782ceaef28d7ad
 M | madar-v2/client/src/modules/workshop/CutPlanPartRow.jsx | 8494 bytes | sha256:47a5a9c56899ba573d586b921a8a702cf276c238dabbc5f6958865c30219901f
 M | madar-v2/client/src/modules/workshop/CutPlanPreviewModal.jsx | 35988 bytes | sha256:15e5d50c084caf55ac619acd4b99b6c6b738323fa2589e8af2ccfb6c4fe4e82b
 M | madar-v2/client/src/modules/workshop/CutPlanTemplateManagerModal.jsx | 3120 bytes | sha256:a2003a07c75fe20f89cbbb2fa5990e4d93c24dc52a77c6ac3369ccbaeb6689ec
 M | madar-v2/client/src/modules/workshop/PieceCalculatorSummary.jsx | 15722 bytes | sha256:9956a6e845c6973346408bf31c49241b271a2eede1a9a15cf07c145245bf1092
 M | madar-v2/client/src/modules/workshop/QuotationEstimatorModal.jsx | 57370 bytes | sha256:58aaa239bfaefbb4019cad5b2c247fcc82bd35e330a76c5cc3db010534bc1e24
 M | madar-v2/client/src/modules/workshop/TechnicianWorkspacePage.jsx | 15842 bytes | sha256:babad644ca8d782d9cbfb8aaeae142ad54a14bcbec7c9440a54b17c827c6bb9f
 M | madar-v2/client/src/modules/workshop/WorkshopOrderDetail.jsx | 60463 bytes | sha256:e5527957eaf9754b06119a3038c009c5bf2c305feee47e55dbed08898d5e75de
 M | madar-v2/client/src/modules/workshop/WorkshopPage.jsx | 34432 bytes | sha256:240fba2248ba548dd736debad3a4d4dba0d0ae490aa1169f91d2db84e7510286
 M | madar-v2/client/src/modules/workshop/workshop.css | 24773 bytes | sha256:7e65150805e3e725ef131db94d420601d1da9c1a8ea3c778ae5397cbc4bc94b5
 M | madar-v2/client/vite.config.js | 3840 bytes | sha256:7f6bccd04e2d0f2ba6e7549d232c98a526de455a0879484d4aa3e39bcaf41bfa
 M | madar-v2/desktop-app/main.cjs | 39911 bytes | sha256:1e56cbc10d851dcd9e244bd9d10f7e63b11635f1e01f0ac00c831c72690ba9f5
 M | madar-v2/desktop-app/offline.html | 10942 bytes | sha256:08ce11ff0cdcbdfb022816e66414d5a7e446819a704baf232c58413460ec03fb
 M | madar-v2/desktop-app/server-settings.html | 7067 bytes | sha256:afc362a33438027bf7352164c59d56863780ed6bf140ca884680fe29cfd863b7
 M | madar-v2/desktop-app/sign_and_deploy.sh | 2837 bytes | sha256:d1311451d9a0c3ef198f620e8c4bf27493307010e1e558cffe7febc6d81716a4
 M | madar-v2/desktop-app/update.ps1 | 7742 bytes | sha256:dbbe5bd47e2985cd163276b6404169b3139d180fcfdd455a642817b8509448a7
 M | madar-v2/package-lock.json | 178609 bytes | sha256:15fc1945fb261f90a47224b1d38d86ecf0dc2d9325bfc38995d7150ff77aea51
 M | madar-v2/package.json | 3133 bytes | sha256:0bc9fc3afa6cab0ff52a72e00f1812d979f758587b41a432fe93014158bea164
 M | madar-v2/scripts/build-android.js | 11118 bytes | sha256:d30178ae47f4b4f89f2125c53cf59d96aa89c754dc12f89f31d67fdd189adde2
 M | madar-v2/scripts/build-desktop.js | 6383 bytes | sha256:4baee2d23a75ebff1e15750435f49effc786fbb62554da0b435e1d6095c64f61
 D | madar-v2/scripts/gdrive-backup-sync.js | absent (deleted in worktree)
 M | madar-v2/scripts/migrate-sqlite-to-neon.js | 7789 bytes | sha256:b1f3163057d7d099d5a3a7d7fc5d08df7368b0cb61d3bdf55a580083df04a6ee
 D | madar-v2/scripts/upload-storage-to-gdrive.js | absent (deleted in worktree)
 M | madar-v2/scripts/verify-neon-modules.mjs | 173070 bytes | sha256:861a2bf6b7a62689e848ea411e245fd4065fb81ee51502665880a2b8ddc50935
 M | madar-v2/scripts/verify-postgres-schema.mjs | 11998 bytes | sha256:9846862f32b900bbb871302620ffab204dc0df2d9e4e24334dfad1230fd060c6
 M | madar-v2/server/app.js | 48956 bytes | sha256:3b08316988c97a41a3764201718fa0539f51739e684cf6ba4537418f4781ddfa
 M | madar-v2/server/config/env.js | 5805 bytes | sha256:418160e68025d8edfddfd140a5871d280255f1eb22b6b8f3de98784fcd35c8ed
 M | madar-v2/server/database/init.js | 239961 bytes | sha256:01b355e7497de981c11f2d2c3978af7ddad9d63bcf95359093a9261abd7736cf
 M | madar-v2/server/database/neon-connection.js | 5706 bytes | sha256:ce1c67da3907905c06397a7892c331a790f26845121fcc81197b4d54311835b6
 M | madar-v2/server/database/neon-executor.js | 3565 bytes | sha256:1187c07cc43107bc42b0d2e3aed6994783edfa9f7dc52d55713adeb2b4aee14c
 M | madar-v2/server/database/neon-init.js | 3681 bytes | sha256:fa8b304aee76186fa9c0838e5d2c81242efe29227193107168c3bcd55009f3cd
 M | madar-v2/server/database/postgres-schema.js | 512 bytes | sha256:9ca59fbeaa283066017705c010dd6745f5a66fe5d91d78ed8ca614de93ffdb96
 M | madar-v2/server/database/schema.postgres.sql | 227291 bytes | sha256:b5e17b1dd1d3bc75ec9fe33ca0ef43c06a8040922681ef76f283b537ddd7ea08
 M | madar-v2/server/modules/clients/neon-service.js | 18418 bytes | sha256:26b2cf7bb468c8f2cd9ce94fa1795c997b58d995260f4d577d4c73f336dabf74
 M | madar-v2/server/modules/clients/routes.js | 3946 bytes | sha256:8add8d18a7f8bc8986a59135ec0f90cf3448b59fad2353dee987f3a95253b0c9
 M | madar-v2/server/modules/finance/invoices.service.js | 42271 bytes | sha256:d9dfee2f1daff9f396d97b655872b4b867eab69d6a6101ea6b84f63db39dd6d5
 M | madar-v2/server/modules/finance/neon-invoices.js | 35072 bytes | sha256:1c03701b0c2163b12c47e988cc3ed0e133b69a159a57f8e18871514baee0f0e4
 M | madar-v2/server/modules/finance/routes.js | 13714 bytes | sha256:e0bb11916f1d06346d4b0ad3937e77f20510c0a7d98c640aea9dae649099b322
 D | madar-v2/server/modules/gdrive-storage.js | absent (deleted in worktree)
 M | madar-v2/server/modules/maintenance/cloud-storage-explorer.js | 2800 bytes | sha256:fc98be7e615b17990c66ca25776c86e311d867c15f261e05fcbcecc1dff43377
 M | madar-v2/server/modules/maintenance/neon-export.js | 18873 bytes | sha256:913d2efbcf2962645d0aa09dfd00f4d8e07c2650bfcaedf9346cf3b25804f228
 M | madar-v2/server/modules/maintenance/neon-follow-ups.js | 14080 bytes | sha256:6c38d54129454bd8f423fd032aff48c0eb49270162eede6523d294b180fdd4bc
 M | madar-v2/server/modules/maintenance/neon-machine-import.js | 2142 bytes | sha256:8b71b1a485d7154514a7c63b5c7cd7db179a5e5bc583ec23d3fe7c140a4af5f4
 M | madar-v2/server/modules/maintenance/neon-maintenance.js | 99069 bytes | sha256:d90c50967964c545f8c7dd0115b1a49aac7a4ebec3b20b90b6f49ee5f8b83c36
 M | madar-v2/server/modules/maintenance/neon-photo-review.js | 12182 bytes | sha256:58e379dd71f14946a52a022a6bb878ba6e3c4b287a003d368c8f42bee9429934
 M | madar-v2/server/modules/maintenance/neon-trip-folders.js | 29332 bytes | sha256:97e42290213de396906ba4bef33f918bb54b1f0e26626634405302bb4079243c
 M | madar-v2/server/modules/maintenance/routes.js | 54442 bytes | sha256:19368cc9c19c643c92f5f155bb099835d2004fa47d91bbb0f2376a7486753072
 M | madar-v2/server/modules/notifications/email.js | 1575 bytes | sha256:0880a9ae6603b4bd2c95c34e1db4d0922fe66bb57a646939294d6b28966f483d
 M | madar-v2/server/modules/notifications/routes.js | 2671 bytes | sha256:faf18509638ec4dc713d40cbdc169fd4f5307d1b0b1ba3e49495dd9b4d66196c
 M | madar-v2/server/modules/rep/automatic-diagnostics.js | 6311 bytes | sha256:1811f94628f87d872b130818ee689655bec0b2c3e0e14091fa08de2edc3ca2b6
 M | madar-v2/server/modules/rep/neon-location.js | 31206 bytes | sha256:b2ee8db731d954facd5012af2fad130047772147458f14978018269e8bcf7cfb
 M | madar-v2/server/modules/rep/neon-machine-corrections.js | 21846 bytes | sha256:d3038053a5de751b97f6727d23c653ecf2ad5bf7d6020e19235fccc6ebc8fd28
 M | madar-v2/server/modules/rep/neon-support.js | 30423 bytes | sha256:2606237055822cc025613734073a097f29e898657b57e30137f8d0a32841bcf3
 M | madar-v2/server/modules/rep/neon-visit-sync.js | 18891 bytes | sha256:b12dd983a391f6b224e233f22987fc0874eff07170bdf542fc5eb5a81f70f308
 M | madar-v2/server/modules/rep/routes.js | 25667 bytes | sha256:d5c0ad75693327211eec3cf0008a2a99185fc8eeb508e7989efafc1d481ab27b
 M | madar-v2/server/modules/supervisor/routes.js | 10420 bytes | sha256:119d691cbbc220b9afe291a4c8d393aae091150928b12a6b81427cf2b7ae58c1
 M | madar-v2/server/modules/system/backup.js | 41148 bytes | sha256:d07eb7d14ddcd33653b94d294c7787a8eb2c4f9ff02367d39651b111e9f93902
 M | madar-v2/server/modules/system/health.js | 3962 bytes | sha256:dfda35571ddbb64a1012a7342928b91faa118f4af16b6da15d519ca9bce3f6a6
 M | madar-v2/server/modules/system/neon-backup.js | 12873 bytes | sha256:8b654189dda9cd81305e6666186c314b73f6fb6e10bd1adfbb987a8bd510132f
 M | madar-v2/server/modules/system/neon-release-artifacts.js | 5815 bytes | sha256:33d51913d348b0b0d6e71916f5303eb50338d7b442ddd036ee69829821a32c3a
 M | madar-v2/server/modules/visibility.js | 4287 bytes | sha256:8259c1958557ad754de08a0550f1980105e6f2287cac741f0fe2c4390349a9d2
 M | madar-v2/server/modules/workshop/cut-planning.service.js | 45660 bytes | sha256:5b78c5fa69dd93f1c15a1cf22b4f8a46bbff6f926546038a8dd8d0d269b3c5fd
 M | madar-v2/server/modules/workshop/job-templates.service.js | 18319 bytes | sha256:61120b74660e393897cd415e550cd919686c80d04ce9c226b93cfeba37b42d57
 M | madar-v2/server/modules/workshop/neon-cut-snapshots.js | 6412 bytes | sha256:f1009fdc313f46d6b027ea9d6722e9bdede375729128906367f238aaa9d447db
 M | madar-v2/server/modules/workshop/neon-workshop.js | 136837 bytes | sha256:b2ba9dbe5a6aa7f6ea80e9a2e026f558ab9b2f36ee2035b904c7882d2d0b08e4
 M | madar-v2/server/modules/workshop/piece-costing.service.js | 53411 bytes | sha256:bc97abee66f7d0f237b8935fd31c423506b123b60e14812f067d95056c91a0cf
 M | madar-v2/server/modules/workshop/profile-cut-planning.service.js | 9468 bytes | sha256:ba55e5d920787091328163204ac628b291b98fc1eb6410adf4bfa235ae58435c
 M | madar-v2/server/modules/workshop/quotations.service.js | 67488 bytes | sha256:6c27fa043dfb9682761edc0d4aa0c46f04821d8b384ab2e3b7515ce087f3a344
 M | madar-v2/server/modules/workshop/routes.js | 41936 bytes | sha256:6a8c0c0a302d17dfa2dbd985f74b1c882189bc4c14b9d0e09e8eff6519d36fbe
 M | madar-v2/server/modules/workshop/service.js | 55798 bytes | sha256:3e0eb355c42ffb157c83f69cd23cad48adee8f6fdd155a13573859f91fae5395
 M | madar-v2/server/modules/workshop/technician.service.js | 10750 bytes | sha256:a10dcc7c2a4a8b3c3837eaaf454a976f8fab7ac92e25d458c41236683343ec96
 M | madar-v2/test/accounting-ledger.test.js | 11601 bytes | sha256:d08b37da1484222a1a04014172351b3c459eee26280a1b380ee7b00b5239249d
 M | madar-v2/test/android-packaging.test.js | 19517 bytes | sha256:b4e3d53fba5e2d8baac8b72242d1b4256b2e36ba6cb4902b4774a7cd853da6f5
 M | madar-v2/test/auth.test.js | 15974 bytes | sha256:d81f3b96f4f36f5c097f37a7b9d1cd1a5fa6894639c88d179dc3db613dd9ba36
 M | madar-v2/test/cloud-storage-explorer.test.js | 1798 bytes | sha256:ddd0a7d46d87161c22c629e5143190f93865083f0c7ea26de92d3bd5c00d26e0
 M | madar-v2/test/desktop-packaging.test.js | 8237 bytes | sha256:07eec0e765db3324a95e9de6685b88136ec597809f41f35d07b53c1f60b6f9c3
 M | madar-v2/test/finance-operation-id.test.js | 13424 bytes | sha256:253bd7c9947395f7cd38b0ea4e5d3aba2adbd949300152bf4485e87d1430bcce
 M | madar-v2/test/finance-settlement-idempotency.test.js | 20121 bytes | sha256:a727f40894d365430fc55a6e5bb9089bb3051cd7212c9ff6c07f0b8a188ba782
 M | madar-v2/test/job-costing-production.test.js | 35364 bytes | sha256:f23a4d39bdd5e39369f6a482d443768e8430ee11965e1b2126e94f943988b7f5
 M | madar-v2/test/maintenance-multi-area.test.js | 90237 bytes | sha256:548da195960acb10578e9d6e06bc81e6fd02763e63a07af4cc394bef48112daa
 M | madar-v2/test/n8n-delivery.test.js | 6005 bytes | sha256:4d3a3811cbb4e51fbdd066da6f9ea296af3671e0e868e7077ada2680bfd21fcb
 M | madar-v2/test/p2-cut-planning.test.js | 24514 bytes | sha256:95d3a24110e48c0381383f72f94ab5424494f673b7aa0cca122db4890efc56da
 M | madar-v2/test/p5-workshop-quotation-integration.test.js | 9313 bytes | sha256:1640a9dde14d5f913f66d9cb39056202b76542df9d4016b7570de0e77aeb251f
 M | madar-v2/test/p6-cut-offcut-issue.test.js | 15907 bytes | sha256:5298e9e8654d4166e2ecf7eb159aebb839a62a05dad3cfce2e379584ebf26f76
 M | madar-v2/test/phase3-warehouse.test.js | 26503 bytes | sha256:9702489d73c45c082e7a797e77b78be0c39bd2100ff774995be1ddda480a4891
 M | madar-v2/test/phase4-finance.test.js | 31959 bytes | sha256:352c544fafbbbe26ca56126dfa2008ebe1b19b58bb2cc8336b211e793f8faabf
 M | madar-v2/test/piece-costing-calculator.test.js | 24453 bytes | sha256:187cec0387bfc9406b00ac6790f6fe5d64f7e3302052917f3a5d2841a80df937
 M | madar-v2/test/pilot-integration-regression.test.js | 42306 bytes | sha256:4a80b54b81109a5d4e72b87c8d9132f9428d3c99044018efe33d6e023cb0ba4d
 M | madar-v2/test/production-offcuts-quality.test.js | 27886 bytes | sha256:6b500c001b4c6433cdffb97d8f1661e56cb4d65be5a33e1ef8c5dde99584fbe1
 M | madar-v2/test/r4-quotation-cut-snapshot.test.js | 17155 bytes | sha256:dcdf0ea722fd1fc1ad9f10b435eb5adc66ee23c4f4da57e8d850c67b543a5d96
 M | madar-v2/test/r6-integration-invariants.test.js | 10378 bytes | sha256:fa16f8d4f1a24c1c3b431b3f1debffad6a0a0c08e71d5e66b238968f37354b4e
 M | madar-v2/test/r8-operational-ledger.test.js | 16861 bytes | sha256:fcb84acab79f33fef20333617319ed71034b4ab3a6f264c4b971619e0d53ca21
 M | madar-v2/test/rep-automatic-diagnostics.test.js | 6452 bytes | sha256:3d91c083af6d1ed34b1532330cad646087065ed046e8a8463c67d844a784a88a
 M | madar-v2/test/s3-workshop-reservations.test.js | 22449 bytes | sha256:04350550444d771c193c9c42c5c3f1da269e973b23539fd7056f80d45a63c8e6
 M | madar-v2/test/system-health.test.js | 4049 bytes | sha256:90afb4bb3dab50658df017fb1f71bdea3b88f3384a47ea0ebdc5d3123305e3dd
 M | madar-v2/test/ui-design-system.test.js | 5321 bytes | sha256:8a22022340c95d81464189c02188119390890331a9346bcf505ba79ad9e75931
 M | madar-v2/test/windows-release-candidate.test.js | 6609 bytes | sha256:24d2f128dd8cafc8180cf964f024db967b5e12bbdc5c73538c37a962ea5b17db
 M | madar-v2/test/workshop-cost-closeout.test.js | 26515 bytes | sha256:91b4b43821f6278d3fcf8fef425d6ad228abb045f314fe78f15df7eb97454f2f
 M | madar-v2/test/workshop-job-templates.test.js | 5104 bytes | sha256:e630049d8b23fba5b880226f757e3ed6800a108ecbefa59beedc8d252c6ee8f2
 M | madar-v2/test/workshop-production-gate.test.js | 4961 bytes | sha256:96d603c7055a3f8f68efb315538f555e31232e976bf0822f8ca0a6712cd52565
 M | madar-v2/vercel.json | 1078 bytes | sha256:ef03791057121e32d5d1937f944f6c655d1342e9df3ece8570e49861bff88e11
?? | MADAR-API-INDEX-2026-12-11.md | 56855 bytes | sha256:a2d9204904664bad90524abb7814a3591f95e31e3f2cbf2d3be72b943de48416
?? | MADAR-GAPS-2026-12-11.md | 18976 bytes | sha256:78dcdc2cbd0195d7470dcb08f79ffc28ba0268b010f20f73ab9d8a86d1b8fce9
?? | MADAR-SYSTEM-PATHS-2026-12-11.md | 17311 bytes | sha256:b98508274e1aba3362c3f9687434a6c41980e1dc2a40cf84d0cea63aa87059b2
?? | MADAR-V3-MASTER-PLAN.md | 131458 bytes | sha256:bdd21cdf6f7891d86696c77a75a4de58aae5ee866c8a2fa6d9af2fb943fc153f
?? | madar-v2/LOCAL_NEON_RECOVERY.md | 5172 bytes | sha256:e3c7feb32005a837a1254ff0ffd1c5471bd3468fd6df4ff2b9303c6cb7e1101f
?? | madar-v2/api/cron/backup-neon.js | 2344 bytes | sha256:d97b481fdda815e043c68c1ea1a9a5e15035c1bd526a6276a5ca4aafa868c510
?? | madar-v2/api/cron/invoice-due-reminders.js | 1307 bytes | sha256:f62c8c4d28969ab32fef1df189d35324dc3929990b60a604dd600f7b3323abde
?? | madar-v2/client/src/modules/maintenance/maintenance-photo-upload.js | 2649 bytes | sha256:e1d6849e33dff4871604f973f758f7fe3331da354204c43e2eb7abcf65e84706
?? | madar-v2/client/src/modules/workshop/WorkshopProductionSettingsModal.jsx | 11191 bytes | sha256:908dfcafd6d7533178943c7620acea88eb86253ec8c76b278ab5407cfdd59585
?? | madar-v2/scripts/generate-postgres-schema-fresh.mjs | 1568 bytes | sha256:9b4d5014c14a489e768f6fb49ed9ed246b5d5af05f9ac15daf24dc1fc78bda78
?? | madar-v2/scripts/mirror-neon-to-local.mjs | 8424 bytes | sha256:7c70bcf7583e0202b1b4cc6176d11683ddf21da15007fe688cdbb4451d6ff5bc
?? | madar-v2/scripts/restore-neon-drill.mjs | 26372 bytes | sha256:a68332d5643f0ef6c8cada96de33f5d2ee2925266cef4275cbb84c75a2b81507
?? | madar-v2/scripts/run-tests.mjs | 932 bytes | sha256:507b44d7aa10a0a7d4c9230c3d2541f40120de71494cf4467e9be34a3ca0bce4
?? | madar-v2/server/database/neon-schema-migrations.js | 4123 bytes | sha256:e85fbf5ed2d37c8e9dcdcc3be4cd25ca11f131d1398f45ef29485adcc29c276c
?? | madar-v2/server/modules/finance/invoice-due-reminders.js | 11900 bytes | sha256:8ecdcfb84e8eed2cd83f6b4d9163147d0c821ad49456e92bd4a91b5e09f433a2
?? | madar-v2/server/modules/finance/invoice-lifecycle.js | 17533 bytes | sha256:f2a509d8da0eaaa6b70956579947aac0a98b71171d7bb0fa7d82eacc02668a8c
?? | madar-v2/server/modules/finance/neon-invoice-lifecycle.js | 18392 bytes | sha256:1a5f5016bfe6d7f684a4dd81093ef10868745db052b8f0fb8a08cd4b098e8ce9
?? | madar-v2/server/modules/maintenance/photo-client-upload.js | 2018 bytes | sha256:9bb0adf9f00b6f878d3a1051690ffb377ad963e635e3e23a6f6bba2c16067028
?? | madar-v2/server/modules/operations-events-stream.js | 5508 bytes | sha256:ff6793c5fdd0745e69f1f1f6578c9a3c93e5120d5c835927f619c4f9bc186401
?? | madar-v2/server/modules/private-blob-storage.js | 6447 bytes | sha256:388ec522690497e786ad9bc22b147a8688be062ef0c0ca7993275d493fd69df0
?? | madar-v2/server/modules/workshop/neon-production-settings.js | 10778 bytes | sha256:96d613529039771df8fcc89416dcd906ed467de0427a0b41cf80ea25ca813ab6
?? | madar-v2/server/modules/workshop/production-settings.js | 10518 bytes | sha256:e0f0ebc054fdfd205048a611df692a49357f0bba9f39b068e06bf4accccb19b7
?? | madar-v2/server/modules/workshop/work-session.service.js | 12933 bytes | sha256:0f7b69db941619dcffd4ec867eb4a893f6a7ebc3f8982cae8403ddf484c5a412
?? | madar-v2/test/auth-setup-form.test.js | 598 bytes | sha256:15addd422e4d4c26f076e266f3143507ad6a65f5e6af89f707057da559d79961
?? | madar-v2/test/env-config.test.js | 542 bytes | sha256:d04ccf7ea3bc2c96898b9103f85b1f7fb2c3aced05a2c1f47e8ce4d817299385
?? | madar-v2/test/invoice-due-reminders.test.js | 1643 bytes | sha256:36167469d8a18c11ddf0cfedc5d2b87abd64e73956a4388cae5850b7b7101ec4
?? | madar-v2/test/maintenance-photo-client-upload.test.js | 4806 bytes | sha256:cfb3274d0f0a9806be14a71a7da6e3481fa07abddbb98e36a3911a55517b9b95
?? | madar-v2/test/mirror-neon-to-local.test.js | 4091 bytes | sha256:9403cf7170cb7a1ad4fac12e34f6368cc0f96ebe570d84899b54b14710af0911
?? | madar-v2/test/neon-connection.test.js | 2629 bytes | sha256:8843c493fbe3769e23cf7039b8f24f6d892b251541a578e2afbada0ad7a764b5
?? | madar-v2/test/neon-maintenance-photo-upload.test.js | 7762 bytes | sha256:aa878dcc3930e051cab6693cc17e80b26aa72c8f2e0ee6ab3f1f5f2742004b66
?? | madar-v2/test/neon-schema-migrations.test.js | 5133 bytes | sha256:d912b97375fa08388d39baab434fc66a21145ce1d1ac08a214e0f609834ec641
?? | madar-v2/test/operations-events-stream.test.js | 4811 bytes | sha256:3350c762fd43a925fd54921c3da2d1aaf1cd4a975a51108e498224ba5803cc17
?? | madar-v2/test/private-blob-storage.test.js | 4836 bytes | sha256:1999fd2a8ee3c71b75e8f2d66f225a962030bec5df5a09d3d9d383bb18ef71b9
?? | madar-v2/test/restore-neon-drill.test.js | 3624 bytes | sha256:eab02f63521fbc3368da86f6b25011d8307e4584ece4aa80964fcc6ed6932fe7
?? | madar-v2/test/workshop-rotation-removal.test.js | 773 bytes | sha256:5e1e96b831181021a78161bf30722314041812ae709d1dcc4726eb923ee211cd
?? | madar-v2/test/workshop-work-session.test.js | 8248 bytes | sha256:400511cf02cffb040b4d0e4702e7a0cfe79912c575af34709e895d94fbe4c7c5

## Local branch comparison
Read-only comparison against the existing local main ref only; no fetch or remote request:
M	madar-v2/.env.example
A	madar-v2/CLOUD_MIGRATION.md
A	madar-v2/api/cron/backup-to-drive.js
A	madar-v2/api/cron/photo-deletion-purge.js
M	madar-v2/client/DESIGN.md
M	madar-v2/client/index.html
M	madar-v2/client/public/icon-192.png
M	madar-v2/client/public/icon-512.png
M	madar-v2/client/public/icon.svg
M	madar-v2/client/public/manifest.json
M	madar-v2/client/src/App.jsx
M	madar-v2/client/src/components/layout/AppShell.jsx
M	madar-v2/client/src/components/layout/Sidebar.jsx
M	madar-v2/client/src/components/notifications/NotificationBell.jsx
M	madar-v2/client/src/lib/exports/client-excel-export.js
M	madar-v2/client/src/lib/format.js
M	madar-v2/client/src/main.jsx
M	madar-v2/client/src/modules/accounting/AccountingPage.jsx
M	madar-v2/client/src/modules/archive/ArchivePage.jsx
M	madar-v2/client/src/modules/archive/MaintenanceAreaAnalysis.jsx
M	madar-v2/client/src/modules/attendance/AttendanceDashboardPage.jsx
M	madar-v2/client/src/modules/auth/SignInPage.jsx
M	madar-v2/client/src/modules/dashboard/OverviewPage.jsx
M	madar-v2/client/src/modules/finance/PaymentTermsPreview.jsx
M	madar-v2/client/src/modules/maintenance/MachineDirectoryMap.jsx
M	madar-v2/client/src/modules/maintenance/MaintenancePhotoComponents.jsx
M	madar-v2/client/src/modules/maintenance/MaintenancePptxExportModal.jsx
M	madar-v2/client/src/modules/maintenance/OrderDetail.jsx
M	madar-v2/client/src/modules/rep/MachineVisitSheet.jsx
M	madar-v2/client/src/modules/rep/OfflineMapPanel.jsx
M	madar-v2/client/src/modules/rep/OfflineRouteMap.jsx
M	madar-v2/client/src/modules/rep/RepApp.jsx
M	madar-v2/client/src/modules/rep/image-processing.js
M	madar-v2/client/src/modules/rep/rep-helpers.js
M	madar-v2/client/src/modules/settings/AuditLogPage.jsx
M	madar-v2/client/src/modules/settings/SettingsPage.jsx
M	madar-v2/client/src/modules/supervisor/SupervisorRadarMap.jsx
M	madar-v2/client/src/modules/supervisor/SupervisorRadarPage.jsx
M	madar-v2/client/src/modules/system/RepAutomaticDiagnostics.jsx
M	madar-v2/client/src/modules/system/RepSupportAdminPage.jsx
M	madar-v2/client/src/modules/warehouse/WarehousePage.jsx
M	madar-v2/client/src/modules/workshop/WorkshopPage.jsx
A	madar-v2/client/src/styles/app-redesign.css
M	madar-v2/client/src/styles/auth.css
M	madar-v2/client/src/styles/base.css
M	madar-v2/client/src/styles/tokens.css
A	madar-v2/client/src/styles/workspace.css
M	madar-v2/package-lock.json
M	madar-v2/package.json
M	madar-v2/scripts/gdrive-backup-sync.js
A	madar-v2/scripts/generate-postgres-schema.mjs
M	madar-v2/scripts/migrate-sqlite-to-neon.js
A	madar-v2/scripts/upload-storage-to-gdrive.js
A	madar-v2/scripts/verify-neon-modules.mjs
A	madar-v2/scripts/verify-postgres-schema.mjs
M	madar-v2/server/app.js
M	madar-v2/server/database/connection.js
M	madar-v2/server/database/neon-connection.js
A	madar-v2/server/database/neon-executor.js
M	madar-v2/server/database/neon-init.js
A	madar-v2/server/database/postgres-schema.js
M	madar-v2/server/database/schema.postgres.sql
M	madar-v2/server/modules/archive-period.js
A	madar-v2/server/modules/auth/neon-device-session.js
M	madar-v2/server/modules/auth/neon-service.js
M	madar-v2/server/modules/clients/neon-service.js
M	madar-v2/server/modules/clients/routes.js
M	madar-v2/server/modules/employees/attendance-export.js
M	madar-v2/server/modules/employees/attendance-routes.js
A	madar-v2/server/modules/employees/neon-attendance.js
A	madar-v2/server/modules/employees/neon-employees.js
A	madar-v2/server/modules/employees/neon-staff.js
M	madar-v2/server/modules/employees/routes.js
M	madar-v2/server/modules/employees/staff-routes.js
A	madar-v2/server/modules/finance/neon-business-targets.js
A	madar-v2/server/modules/finance/neon-invoices.js
A	madar-v2/server/modules/finance/neon-ledger.js
A	madar-v2/server/modules/finance/neon-operational-ledger.js
A	madar-v2/server/modules/finance/neon-treasury.js
A	madar-v2/server/modules/finance/neon-workshop-service-expenses.js
M	madar-v2/server/modules/finance/routes.js
A	madar-v2/server/modules/gdrive-storage.js
M	madar-v2/server/modules/maintenance/analysis.js
M	madar-v2/server/modules/maintenance/area-notes.js
A	madar-v2/server/modules/maintenance/cloud-storage-explorer.js
M	madar-v2/server/modules/maintenance/export.js
A	madar-v2/server/modules/maintenance/neon-analysis.js
A	madar-v2/server/modules/maintenance/neon-cib-sites.js
A	madar-v2/server/modules/maintenance/neon-consumables.js
A	madar-v2/server/modules/maintenance/neon-export.js
A	madar-v2/server/modules/maintenance/neon-follow-ups.js
A	madar-v2/server/modules/maintenance/neon-machine-import.js
A	madar-v2/server/modules/maintenance/neon-machine-map.js
A	madar-v2/server/modules/maintenance/neon-machine-route.js
A	madar-v2/server/modules/maintenance/neon-maintenance-notes.js
A	madar-v2/server/modules/maintenance/neon-maintenance.js
A	madar-v2/server/modules/maintenance/neon-photo-review.js
A	madar-v2/server/modules/maintenance/neon-trip-folders.js
M	madar-v2/server/modules/maintenance/photo-review.js
M	madar-v2/server/modules/maintenance/routes.js
M	madar-v2/server/modules/maintenance/service.js
M	madar-v2/server/modules/maintenance/trip-folder.js
M	madar-v2/server/modules/operations-events.js
A	madar-v2/server/modules/operations/neon-tasks.js
M	madar-v2/server/modules/operations/routes.js
M	madar-v2/server/modules/rep/automatic-diagnostics.js
A	madar-v2/server/modules/rep/device-heartbeat.js
A	madar-v2/server/modules/rep/neon-custody.js
A	madar-v2/server/modules/rep/neon-location.js
A	madar-v2/server/modules/rep/neon-machine-corrections.js
A	madar-v2/server/modules/rep/neon-rep.js
A	madar-v2/server/modules/rep/neon-route.js
A	madar-v2/server/modules/rep/neon-support.js
A	madar-v2/server/modules/rep/neon-visit-sync.js
A	madar-v2/server/modules/rep/route-projection.js
M	madar-v2/server/modules/rep/routes.js
M	madar-v2/server/modules/rep/service.js
M	madar-v2/server/modules/rep/support.js
A	madar-v2/server/modules/supervisor/neon-approved-visits.js
A	madar-v2/server/modules/supervisor/neon-supervisor.js
A	madar-v2/server/modules/supervisor/neon-visit-review.js
M	madar-v2/server/modules/supervisor/routes.js
M	madar-v2/server/modules/supervisor/service.js
M	madar-v2/server/modules/system/backup.js
A	madar-v2/server/modules/system/neon-backup.js
A	madar-v2/server/modules/system/neon-release-artifacts.js
A	madar-v2/server/modules/system/neon-releases.js
M	madar-v2/server/modules/system/rep-release-routes.js
M	madar-v2/server/modules/system/rep-support-routes.js
M	madar-v2/server/modules/warehouse/export.js
A	madar-v2/server/modules/warehouse/neon-stock-count.js
A	madar-v2/server/modules/warehouse/neon-warehouse.js
M	madar-v2/server/modules/warehouse/routes.js
M	madar-v2/server/modules/warehouse/service.js
A	madar-v2/server/modules/workshop/costing-calculation.js
M	madar-v2/server/modules/workshop/costing.js
M	madar-v2/server/modules/workshop/job-templates.service.js
A	madar-v2/server/modules/workshop/neon-costing.js
A	madar-v2/server/modules/workshop/neon-cut-snapshots.js
A	madar-v2/server/modules/workshop/neon-procurement.js
A	madar-v2/server/modules/workshop/neon-workshop.js
M	madar-v2/server/modules/workshop/piece-costing.service.js
M	madar-v2/server/modules/workshop/quotations.service.js
M	madar-v2/server/modules/workshop/routes.js
A	madar-v2/test/cloud-storage-explorer.test.js
M	madar-v2/vercel.json

## Build and automation boundary inspection
- .git/hooks contains only Git sample hooks; core.hooksPath is unset.
- The existing .cursor afterFileEdit hook was inspected. It runs only for four named system/ UI files; no matching path was changed in this work.
- No .github/workflows directory was present.
- Root vercel.json routes the existing madar-flow web/API services; it does not identify an isolated V3 preview destination.
- Root package.json belongs to a separate n8n package and is not a MADAR V3 build entrypoint.
- No Git commit, push, Vercel deploy, external service, server, production database, or V2 runtime was contacted.
- Because the existing repository deployment binding is not proven safe for V3, the plan's no-push/local-only route applies.

## Evidence limits
- Master plan §14 says no V3 Goal or phase had started when it was written.
- .madar-development/, madar-v3/, and MADAR-V3-DELIVERY/ were absent. git log --all -- madar-v3 .madar-development returned no matching history.
- A local filename search found no requested tracking files. Other audit records were not treated as V3 completion evidence.
- No V2 database, storage, environment secrets, or device data were opened or copied.


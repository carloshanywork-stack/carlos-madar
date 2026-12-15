import fs from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../src/auth/sessions.mjs';
import { bootstrapLocalV3Database, openLocalV3Database } from '../src/db/local-runtime-database.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_DB = 'madar_v3_demo';

function detUuid(tag) {
  const hex = createHash('sha256').update(`MADAR-V3-DEMO:${tag}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function seedDemo() {
  const boot = await bootstrapLocalV3Database({ databaseName: DEMO_DB });
  const pool = await openLocalV3Database({ databaseName: DEMO_DB });
  const client = await pool.connect();

  const demoPassword = process.env.MADAR_V3_DEMO_PASSWORD || `MadarV3!${randomBytes(6).toString('hex')}`;
  const passwordHash = await hashPassword(demoPassword);

  try {
    await client.query('BEGIN');

    const existing = await client.query(`SELECT COUNT(*)::int AS c FROM clients WHERE client_code LIKE 'DEMO-C%'`);
    if (existing.rows[0].c >= 30) {
      await client.query('COMMIT');
      process.stdout.write(`MADAR V3 demo database '${DEMO_DB}' already seeded (${existing.rows[0].c} demo clients).\n`);
      return;
    }

    // 1. Departments
    const depts = [
      { id: detUuid('dept:admin'), code: 'ADMIN', name: 'الإدارة العامة' },
      { id: detUuid('dept:maintenance'), code: 'MAINT', name: 'قسم الصيانة الميدانية' },
      { id: detUuid('dept:workshop'), code: 'WORKSHOP', name: 'قسم الورشة والإنتاج' }
    ];
    for (const d of depts) {
      await client.query(
        `INSERT INTO departments (id, code, name, status, created_at, updated_at)
         VALUES ($1,$2,$3,'active',NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [d.id, d.code, d.name]
      );
    }

    // 2. Role IDs
    const roleRows = await client.query(`SELECT id, code FROM roles`);
    const roleMap = Object.fromEntries(roleRows.rows.map((r) => [r.code, r.id]));

    // 3. Employees & Users (2 admins, 5 reps, 3 workshop)
    const people = [
      { key: 'admin1', code: 'EMP-A01', name: 'أحمد سامي (تجريبي)', login: 'demo.admin1', role: 'admin', app: 'web', dept: depts[0].id },
      { key: 'admin2', code: 'EMP-A02', name: 'منى حسن (تجريبي)', login: 'demo.admin2', role: 'admin', app: 'windows', dept: depts[0].id },
      { key: 'rep1', code: 'EMP-R01', name: 'محمود عادل (تجريبي)', login: 'demo.rep1', role: 'rep', app: 'rep-android', dept: depts[1].id },
      { key: 'rep2', code: 'EMP-R02', name: 'كريم طارق (تجريبي)', login: 'demo.rep2', role: 'rep', app: 'rep-android', dept: depts[1].id },
      { key: 'rep3', code: 'EMP-R03', name: 'يوسف نبيل (تجريبي)', login: 'demo.rep3', role: 'rep', app: 'rep-android', dept: depts[1].id },
      { key: 'rep4', code: 'EMP-R04', name: 'عمر خالد (تجريبي)', login: 'demo.rep4', role: 'rep', app: 'rep-android', dept: depts[1].id },
      { key: 'rep5', code: 'EMP-R05', name: 'حسن إبراهيم (تجريبي)', login: 'demo.rep5', role: 'rep', app: 'rep-android', dept: depts[1].id },
      { key: 'wk1', code: 'EMP-W01', name: 'مصطفى سعيد (تجريبي)', login: 'demo.worker1', role: 'workshop', app: 'windows', dept: depts[2].id },
      { key: 'wk2', code: 'EMP-W02', name: 'رامي فوزي (تجريبي)', login: 'demo.worker2', role: 'workshop', app: 'windows', dept: depts[2].id },
      { key: 'wk3', code: 'EMP-W03', name: 'تامر علي (تجريبي)', login: 'demo.worker3', role: 'workshop', app: 'windows', dept: depts[2].id }
    ];

    const empIds = {};
    const adminUserId = detUuid('user:admin1');

    for (const p of people) {
      const empId = detUuid(`emp:${p.key}`);
      const userId = detUuid(`user:${p.key}`);
      empIds[p.key] = empId;
      await client.query(
        `INSERT INTO employees (id, department_id, employee_code, full_name, start_date, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'2025-01-01','active',NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [empId, p.dept, p.code, p.name]
      );
      await client.query(
        `INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'active',NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [userId, empId, p.login, p.login.toLowerCase(), passwordHash]
      );
      const roleId = roleMap[p.role] ?? roleMap.admin;
      const appCodes = p.role === 'admin' ? ['web', 'windows', 'admin-android'] : [p.app];
      for (const appCode of appCodes) {
        await client.query(
          `INSERT INTO app_access (user_id, app_code, enabled, changed_by, changed_at)
           VALUES ($1,$2,true,$3,NOW()) ON CONFLICT (user_id, app_code) DO NOTHING`,
          [userId, appCode, adminUserId]
        );
        await client.query(
          `INSERT INTO user_roles (user_id, role_id, app_code, valid_from, granted_by)
           VALUES ($1,$2,$3,NOW(),$4) ON CONFLICT DO NOTHING`,
          [userId, roleId, appCode, adminUserId]
        );
      }
      const platform = p.app === 'rep-android' ? 'android' : p.app === 'windows' ? 'windows' : 'web';
      await client.query(
        `INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_by, approved_at, created_at)
         VALUES ($1,$2,$3,$4,$5,'approved',$6,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [detUuid(`device:${p.key}`), userId, p.app, platform, `demo-install-${p.key}`, adminUserId]
      );
    }

    // 4. 30 Synthetic Clients
    const clientIds = [];
    const clientNames = [
      'بنك النيل التجريبي', 'مجموعة الأهرام التجارية', 'شركة الدلتا للصناعات', 'سلسلة الواحة ماركت',
      'مطاعم القمر الحديثة', 'مستشفى السلام النموذجي', 'مؤسسة الشرق للتوزيع', 'شركة النور للأجهزة',
      'مجموعة المعادي بلازا', 'صيدليات الأمل الكبرى', 'شركة الإسكندرية للمطاحن', 'مجمع التحرير التجاري',
      'شركة الجيزة للتعبئة', 'مؤسسة الفجر للخدمات', 'مجموعة الزمالك سنتر', 'شركة طنطا للأغذية',
      'مجمع المنصورة الإداري', 'شركة السويس للنقل', 'مجموعة بورسعيد الحرة', 'شركة الإسماعيلية الحديثة',
      'مؤسسة الفيوم للضيافة', 'شركة بني سويف للتوريدات', 'مجمع أسيوط الطبي', 'شركة قنا للمنتجات',
      'مؤسسة الأقصر السياحية', 'شركة أسوان للطاقة', 'مجموعة العاشر الصناعية', 'شركة بدر للتصنيع',
      'مؤسسة أكتوبر للاتصالات', 'شركة الشروق للتسوق'
    ];
    for (let i = 0; i < 30; i++) {
      const cid = detUuid(`client:${i}`);
      clientIds.push(cid);
      const code = `DEMO-C${String(i + 1).padStart(3, '0')}`;
      await client.query(
        `INSERT INTO clients (id, client_code, name, name_ar, name_en, contact_name, phone, address, status, created_at, updated_at)
         VALUES ($1,$2,$3,$3,$4,$5,$6,$7,'active',NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [cid, code, clientNames[i], `Demo Client ${i + 1}`, `مسؤول تجريبي ${i + 1}`, `0100000${String(i).padStart(4, '0')}`, `عنوان تجريبي - منطقة ${i + 1}`]
      );
    }

    // 5. 20 Areas
    const areaNames = [
      'مدينة نصر', 'مصر الجديدة', 'المعادي', 'التجمع الخامس', 'وسط البلد',
      'المهندسين', 'الدقي', 'الزمالك', 'الشيخ زايد', '6 أكتوبر',
      'سموحة', 'سيدي جابر', 'المنشية', 'ستانلي', 'طنطا',
      'المنصورة', 'الزقازيق', 'الإسماعيلية', 'بورسعيد', 'العاشر من رمضان'
    ];
    const areaIds = [];
    for (let i = 0; i < 20; i++) {
      const aid = detUuid(`area:${i}`);
      const cid = clientIds[i % 5];
      areaIds.push({ id: aid, clientId: cid, name: areaNames[i] });
      await client.query(
        `INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'active',NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [aid, cid, areaNames[i], areaNames[i].trim().toLowerCase()]
      );
    }

    // 6. 60 Sites
    const siteIds = [];
    for (let i = 0; i < 60; i++) {
      const area = areaIds[i % areaIds.length];
      const sid = detUuid(`site:${i}`);
      const lat = 30.0 + (i % 10) * 0.015;
      const lng = 31.2 + Math.floor(i / 10) * 0.018;
      siteIds.push({ id: sid, areaId: area.id, clientId: area.clientId });
      await client.query(
        `INSERT INTO sites (id, area_id, name, latitude, longitude, address, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [sid, area.id, `فرع تجريبي ${i + 1} - ${area.name}`, lat, lng, `شارع تجريبي ${i + 1}`]
      );
    }

    // 7. 500 Machines
    const machineIds = [];
    for (let i = 0; i < 500; i++) {
      const site = siteIds[i % siteIds.length];
      const mid = detUuid(`machine:${i}`);
      machineIds.push({ id: mid, clientId: site.clientId, siteId: site.id });
      const code = `DM-${String(i + 1).padStart(4, '0')}`;
      await client.query(
        `INSERT INTO machines (id, client_id, site_id, code, name_ar, name_en, status, latitude, longitude, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
        [mid, site.clientId, site.id, code, `ماكينة تجريبية ${code}`, `Demo Machine ${code}`, 30.01 + (i % 50) * 0.002, 31.21 + Math.floor(i / 50) * 0.003]
      );
    }

    // 8. 12 Months of Maintenance History (cycles, orders, assignments, cards, visits)
    const months = Array.from({ length: 12 }, (_, m) => `2026-${String(m + 1).padStart(2, '0')}`);
    const repKeys = ['rep1', 'rep2', 'rep3', 'rep4', 'rep5'];
    for (let mIdx = 0; mIdx < months.length; mIdx++) {
      const month = months[mIdx];
      const cycleId = detUuid(`cycle:${month}`);
      const orderId = detUuid(`morder:${month}`);
      const isOpen = mIdx === months.length - 1;
      await client.query(
        `INSERT INTO maintenance_cycles (id, client_id, month, status, created_at, created_by)
         VALUES ($1,$2,$3,$4,NOW(),$5) ON CONFLICT (id) DO NOTHING`,
        [cycleId, clientIds[0], month, isOpen ? 'open' : 'closed', adminUserId]
      );
      await client.query(
        `INSERT INTO maintenance_orders (id, cycle_id, status, opened_at, created_at, created_by)
         VALUES ($1,$2,$3,$4,NOW(),$5) ON CONFLICT (id) DO NOTHING`,
        [orderId, cycleId, isOpen ? 'assigned' : 'completed', `${month}-01T08:00:00Z`, adminUserId]
      );
      const areaSlice = areaIds.slice(0, 4);
      for (let aIdx = 0; aIdx < areaSlice.length; aIdx++) {
        await client.query(
          `INSERT INTO order_areas (order_id, area_id, display_position)
           VALUES ($1,$2,$3) ON CONFLICT (order_id, area_id) DO NOTHING`,
          [orderId, areaSlice[aIdx].id, aIdx]
        );
      }
      await client.query(
        `INSERT INTO order_assignments (id, order_id, employee_id, assigned_by, assigned_at, status)
         VALUES ($1,$2,$3,$4,NOW(),'assigned') ON CONFLICT (id) DO NOTHING`,
        [detUuid(`assign:${month}`), orderId, empIds[repKeys[mIdx % 5]], adminUserId]
      );
      for (let c = 0; c < 10; c++) {
        const machine = machineIds[(mIdx * 10 + c) % machineIds.length];
        const cardId = detUuid(`card:${month}:${c}`);
        const cardStatus = isOpen && c >= 5 ? 'pending' : 'completed';
        await client.query(
          `INSERT INTO maintenance_cards (id, order_id, machine_id, status, permit_required, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW(),NOW()) ON CONFLICT (id) DO NOTHING`,
          [cardId, orderId, machine.id, cardStatus, c === 9]
        );
        if (cardStatus === 'completed') {
          await client.query(
            `INSERT INTO visits (id, card_id, rep_employee_id, started_at, ended_at, outcome, public_reason, source_operation_id, created_at)
             VALUES ($1,$2,$3,$4,$5,'completed','صيانة دورية وتنظيف وفحص كامل',$6,NOW()) ON CONFLICT (id) DO NOTHING`,
            [detUuid(`visit:${month}:${c}`), cardId, empIds[repKeys[c % 5]], `${month}-${String(c + 2).padStart(2, '0')}T09:00:00Z`, `${month}-${String(c + 2).padStart(2, '0')}T09:45:00Z`, detUuid(`visit-op:${month}:${c}`)]
          );
        }
      }
    }

    // 9. Accounting Foundation
    const accounts = [
      { key: 'cash', code: '1010', name: 'الخزنة الرئيسية', type: 'asset' },
      { key: 'bank', code: '1020', name: 'الحساب البنكي الرئيسي', type: 'asset' },
      { key: 'ar', code: '1100', name: 'ذمم العملاء', type: 'asset' },
      { key: 'advances', code: '1200', name: 'سلف الموظفين', type: 'asset' },
      { key: 'clearing', code: '1900', name: 'حساب مقاصة التحويلات', type: 'asset' },
      { key: 'payroll_payable', code: '2100', name: 'رواتب مستحقة', type: 'liability' },
      { key: 'sales_rev', code: '4010', name: 'إيرادات المبيعات والورشة', type: 'revenue' },
      { key: 'maint_rev', code: '4020', name: 'إيرادات عقود الصيانة', type: 'revenue' },
      { key: 'op_exp', code: '5010', name: 'مصروفات تشغيلية', type: 'expense' },
      { key: 'payroll_exp', code: '5020', name: 'مصروفات الرواتب والأجور', type: 'expense' }
    ];
    for (const a of accounts) {
      await client.query(
        `INSERT INTO accounts (id, code, name, account_type, active, system_key, created_at)
         VALUES ($1,$2,$3,$4,true,$5,NOW()) ON CONFLICT (id) DO NOTHING`,
        [detUuid(`acc:${a.key}`), a.code, a.name, a.type, a.key]
      );
    }
    for (const month of months) {
      await client.query(
        `INSERT INTO accounting_periods (id, month, status, created_at)
         VALUES ($1,$2,'open',NOW()) ON CONFLICT (id) DO NOTHING`,
        [detUuid(`period:${month}`), month]
      );
    }
    for (const d of depts) {
      await client.query(
        `INSERT INTO cost_centers (id, code, name, department_id, active)
         VALUES ($1,$2,$3,$4,true) ON CONFLICT (id) DO NOTHING`,
        [detUuid(`cc:${d.code}`), `CC-${d.code}`, `مركز تكلفة ${d.name}`, d.id]
      );
    }

    // 10. 500 Treasury Transactions
    for (let i = 0; i < 500; i++) {
      const isReceipt = i % 3 !== 0;
      const amountPiasters = (1500 + (i % 40) * 250) * 100;
      const month = months[i % 12];
      const day = String((i % 27) + 1).padStart(2, '0');
      await client.query(
        `INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
         VALUES ($1,$2,$3,$4,'demo_seed',$5,$6,$7,$8,'posted') ON CONFLICT (id) DO NOTHING`,
        [detUuid(`treasury:${i}`), isReceipt ? 'in' : 'out', isReceipt ? 'receipt' : 'expense', amountPiasters, detUuid(`treasury-src:${i}`), detUuid(`treasury-op:${i}`), `${month}-${day}T12:00:00Z`, adminUserId]
      );
    }

    // 11. 150 Invoices + Items
    for (let i = 0; i < 150; i++) {
      const invId = detUuid(`invoice:${i}`);
      const cid = clientIds[i % clientIds.length];
      const month = months[i % 12];
      const day = String((i % 25) + 1).padStart(2, '0');
      const subtotal = (2500 + (i % 20) * 750) * 100;
      const status = i % 5 === 0 ? 'issued' : i % 3 === 0 ? 'partially_paid' : 'paid';
      const docNum = `V3-2026-${String(i + 1).padStart(5, '0')}`;
      await client.query(
        `INSERT INTO invoices (id, document_number, kind, client_id, status, currency, subtotal_piasters, discount_piasters, tax_piasters, total_piasters, due_date, created_at, created_by, issued_at, issued_by)
         VALUES ($1,$2,'sales',$3,$4,'EGP',$5,0,0,$5,$6,NOW(),$7,$8,$7) ON CONFLICT (id) DO NOTHING`,
        [invId, docNum, cid, status, subtotal, `${month}-28`, adminUserId, `${month}-${day}T10:00:00Z`]
      );
      await client.query(
        `INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price_piasters, line_total_piasters, display_position)
         VALUES ($1,$2,$3,1,$4,$4,0) ON CONFLICT (id) DO NOTHING`,
        [detUuid(`invitem:${i}`), invId, `بند تجريبي - تصنيع وتوريد طلب #${i + 1}`, subtotal]
      );
    }

    // 12. 100 Quotations → Approved Quote Versions → Workshop Orders + Stage Logs
    const wkStatuses = ['queued', 'in_progress', 'ready', 'delivered'];
    const wkKeys = ['wk1', 'wk2', 'wk3'];
    for (let i = 0; i < 100; i++) {
      const qId = detUuid(`quote:${i}`);
      const qvId = detUuid(`qver:${i}`);
      const woId = detUuid(`worder:${i}`);
      const cid = clientIds[i % clientIds.length];
      await client.query(
        `INSERT INTO quotations (id, client_id, display_number, status, created_by, created_at)
         VALUES ($1,$2,$3,'approved',$4,NOW()) ON CONFLICT (id) DO NOTHING`,
        [qId, cid, `QT-2026-${String(i + 1).padStart(4, '0')}`, adminUserId]
      );
      await client.query(
        `INSERT INTO quote_versions (id, quotation_id, version, status, chosen_margin_piasters, created_at, created_by)
         VALUES ($1,$2,1,'approved',$3,NOW(),$4) ON CONFLICT (id) DO NOTHING`,
        [qvId, qId, (500 + (i % 10) * 150) * 100, adminUserId]
      );
      const st = wkStatuses[i % wkStatuses.length];
      const empId = st === 'queued' ? null : empIds[wkKeys[i % 3]];
      const disp = `WO-2026-${String(i + 1).padStart(4, '0')}`;
      const scope = JSON.stringify({
        itemDescription: `طلب تصنيع تجريبي #${i + 1} - لوحة أكريليك مخصصة`,
        quantity: (i % 8) + 1,
        stageNames: ['التجهيز', 'القص', 'التجميع', 'الفحص والتغليف']
      });
      await client.query(
        `INSERT INTO workshop_orders (id, approved_quote_version_id, responsible_employee_id, display_number, status, accepted_scope, approved_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,NOW(),$7) ON CONFLICT (id) DO NOTHING`,
        [woId, qvId, empId, disp, st, scope, adminUserId]
      );
      if (st !== 'queued') {
        await client.query(
          `INSERT INTO stage_logs (id, workshop_order_id, employee_id, stage_name, action, occurred_at, notes, operation_id)
           VALUES ($1,$2,$3,'التجهيز','started',NOW(),'بدء العمل التجريبي',$4) ON CONFLICT (id) DO NOTHING`,
          [detUuid(`stlog:${i}`), woId, empId, detUuid(`stlog-op:${i}`)]
        );
      }
    }

    await client.query('COMMIT');

    const hintDir = resolve(root, '.local-data');
    fs.mkdirSync(hintDir, { recursive: true });
    fs.writeFileSync(resolve(hintDir, 'demo-access.local.json'), JSON.stringify({
      database: DEMO_DB,
      host: '127.0.0.1',
      port: 55432,
      note: 'Local synthetic demo accounts only. Never commit or share.',
      accounts: people.map((p) => ({ login: p.login, role: p.role, app: p.app })),
      generatedAt: new Date().toISOString()
    }, null, 2) + '\n', { mode: 0o600 });

    process.stdout.write(`MADAR V3 demo database '${DEMO_DB}' seeded successfully!\n`);
    process.stdout.write(`Counts: 10 employees/users, 30 clients, 20 areas, 60 sites, 500 machines, 12 maintenance months, 500 treasury entries, 150 invoices, 100 quotations/workshop orders.\n`);
    process.stdout.write(`Schema bootstrap: v${boot.schema.version}; roles=${boot.authorization.roles}; permissions=${boot.authorization.permissions}.\n`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedDemo().catch((error) => {
  process.stderr.write(`MADAR V3 demo seed failed: ${error?.code ?? ''} ${error?.message ?? error}\n`);
  process.exitCode = 1;
});

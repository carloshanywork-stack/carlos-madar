import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import sharp from 'sharp';

const root = mkdtempSync(join(tmpdir(), 'madar-rep-visit-review-'));
process.env.MADAR_V2_DATABASE_PATH = join(root, 'test.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(root, 'storage');
process.env.MADAR_V2_DATA_DIR = join(root, 'data');
process.env.STORAGE_MOUNT_PATH = '';
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';

const { app } = await import('../server/app.js');
const { db } = await import('../server/database/connection.js');
const { initializeDatabase } = await import('../server/database/init.js');

initializeDatabase({ initialAdminPassword: 'Rep-Visit-Status-Admin-2026!' });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(root, { recursive: true, force: true });
});

async function request(path, cookie, body) {
  const form = body instanceof FormData;
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-App-Version-Code': '46',
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  const contentType = response.headers.get('content-type') ?? '';
  return {
    status: response.status,
    body: contentType.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()),
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}

const admin = (await request('/api/auth/login', null, {
  username: 'admin',
  password: 'Rep-Visit-Status-Admin-2026!',
})).cookie;
assert.ok(admin, 'The isolated test administrator must log in.');

async function makeRep(label) {
  const username = `review-status-${label}-${randomUUID().slice(0, 8)}`;
  const password = 'Rep-Visit-Status-2026!';
  const created = await request('/api/users', admin, {
    username, password, full_name: username, role: 'rep', assignedRegions: [],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await request('/api/rep/login', null, { username, password });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { id: Number(created.body.id), username, cookie: login.cookie };
}

const owner = await makeRep('owner');
const other = await makeRep('other');
const jpeg = await sharp({ create: { width: 60, height: 50, channels: 3, background: '#446688' } }).jpeg().toBuffer();

function fixture() {
  const code = `RVS-${randomUUID().slice(0, 8)}`;
  const clientId = Number(db.prepare('INSERT INTO clients (code,name) VALUES (?,?)').run(code, code).lastInsertRowid);
  const machineId = Number(db.prepare(`INSERT INTO machines (code,name_ar,area,latitude,longitude,is_location_locked)
    VALUES (?,?,'Cairo',30,31,1)`).run(code, code).lastInsertRowid);
  const orderId = Number(db.prepare("INSERT INTO maintenance_orders (order_code,client_id,area,status) VALUES (?,?,'Cairo','in_progress')")
    .run(code, clientId).lastInsertRowid);
  const cardId = Number(db.prepare('INSERT INTO maintenance_cards (order_id,machine_id) VALUES (?,?)')
    .run(orderId, machineId).lastInsertRowid);
  for (const rep of [owner, other]) {
    db.prepare('INSERT INTO maintenance_order_reps (order_id,user_id) VALUES (?,?)').run(orderId, rep.id);
  }
  return { code, cardId };
}

function visitForm(f, visitUuid = randomUUID()) {
  const now = new Date().toISOString();
  const form = new FormData();
  form.append('visit', JSON.stringify({
    visitUuid,
    cardId: f.cardId,
    machineCode: f.code,
    regionName: 'Cairo',
    machineCondition: 'working',
    reasonIds: [],
    notes: '',
    capturedAt: now,
    beforeCapturedAt: [now, now, now],
    afterCapturedAt: [],
    location: { latitude: 30, longitude: 31, accuracy: 5, updatedAt: now },
  }));
  for (let index = 0; index < 3; index += 1) {
    form.append('beforePhoto', new Blob([jpeg], { type: 'image/jpeg' }), `before-${index}.jpg`);
  }
  return { form, visitUuid };
}

test('a representative can read the supervisor decision for their own visit only', async () => {
  const f = fixture();
  const { form, visitUuid } = visitForm(f);
  const upload = await request('/api/rep/sync-visit', owner.cookie, form);
  assert.equal(upload.status, 200, JSON.stringify(upload.body));
  assert.equal(upload.body.visitUuid, visitUuid);

  const path = `/api/rep/visits/${visitUuid}/review-status`;

  const pending = await request(path, owner.cookie);
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  assert.equal(pending.body.success, true);
  assert.equal(pending.body.visitUuid, visitUuid);
  assert.equal(pending.body.status, 'pending_review');
  assert.equal(pending.body.reviewSource, 'supervisor');
  assert.equal(pending.body.reviewNote, null);
  assert.equal(pending.body.reviewedAt, null);

  const forbidden = await request(path, other.cookie);
  assert.equal(forbidden.status, 404, 'Another representative must not read this visit.');

  const forbiddenAdmin = await request(path, admin);
  assert.equal(forbiddenAdmin.status, 403);

  const anonymous = await request(path, null);
  assert.equal(anonymous.status, 401);

  assert.equal((await request(`/api/rep/visits/${randomUUID()}/review-status`, owner.cookie)).status, 404);
  assert.equal((await request('/api/rep/visits/not-a-uuid/review-status', owner.cookie)).status, 404);

  const visitId = db.prepare('SELECT id FROM rep_visits WHERE visit_uuid = ?').get(visitUuid).id;
  const decision = await request(`/api/supervisor/visits/${visitId}/review`, admin, {
    action: 'approve',
    note: 'تم اعتماد صور الزيارة.',
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));

  const approved = await request(path, owner.cookie);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.visitUuid, visitUuid);
  assert.equal(approved.body.status, 'approved');
  assert.equal(approved.body.reviewSource, 'supervisor');
  assert.equal(approved.body.reviewNote, 'تم اعتماد صور الزيارة.');
  assert.ok(approved.body.reviewedAt);

  assert.equal((await request(path, other.cookie)).status, 404);

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_visits WHERE visit_uuid = ?').get(visitUuid).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_visit_photos WHERE visit_id = ?').get(visitId).count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_visit_reviews WHERE visit_id = ?').get(visitId).count, 1);
});

test('a reshoot decision exposes its note to the owning representative', async () => {
  const f = fixture();
  const { form, visitUuid } = visitForm(f);
  const upload = await request('/api/rep/sync-visit', owner.cookie, form);
  assert.equal(upload.status, 200, JSON.stringify(upload.body));

  const visitId = db.prepare('SELECT id FROM rep_visits WHERE visit_uuid = ?').get(visitUuid).id;
  const decision = await request(`/api/supervisor/visits/${visitId}/review`, admin, {
    action: 'reshoot',
    note: 'أعد تصوير اللوحة بعد التنظيف.',
  });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));

  const result = await request(`/api/rep/visits/${visitUuid}/review-status`, owner.cookie);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, 'reshoot_requested');
  assert.equal(result.body.reviewSource, 'supervisor');
  assert.equal(result.body.reviewNote, 'أعد تصوير اللوحة بعد التنظيف.');
});

test('an idempotent visit upload still returns the same decision without duplicating work', async () => {
  const f = fixture();
  const { form, visitUuid } = visitForm(f);
  const first = await request('/api/rep/sync-visit', owner.cookie, form);
  assert.equal(first.status, 200, JSON.stringify(first.body));

  const replay = await request('/api/rep/sync-visit', owner.cookie, form);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.idempotent, true);
  assert.equal(replay.body.visitUuid, visitUuid);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rep_visits WHERE visit_uuid = ?').get(visitUuid).count, 1);
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS count FROM rep_visit_photos photo
      JOIN rep_visits visit ON visit.id = photo.visit_id WHERE visit.visit_uuid = ?`).get(visitUuid).count,
    3,
  );
});

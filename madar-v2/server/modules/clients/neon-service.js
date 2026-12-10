import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { execute, pgTransaction, query, queryOne } from '../../database/neon-connection.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import {
  allowOnlyKeys,
  HttpError,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';
import { storageDirectory, writeStorageFile, removeStorageFile } from '../storage.js';
import { isR2Configured, uploadToR2, deleteFromR2 } from '../storage-r2.js';

const clientColumns = `
  id, code, name, COALESCE(name_ar, name) AS name_ar, name_en,
  contact_name, phone, email, address, notes,
  primary_color, secondary_color, logo_path, created_at
`;

function optionalColor(value, label) {
  const color = optionalText(value, label, { maxLength: 9 });
  if (color !== null && !/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i.test(color)) {
    throw new HttpError(400, `${label} must be a hex color such as #12A4EF.`);
  }
  return color;
}

function validateClientCode(value) {
  const code = requireText(value, 'code', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    throw new HttpError(400, 'code may contain only letters, numbers, dots, underscores, and hyphens.');
  }
  return code;
}

function validateClientEmail(email) {
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'email must be a valid email address.');
  }
}

async function nextClientCodeNeon(tx) {
  const rows = await tx.query("SELECT code FROM clients WHERE code ~ '^C-[0-9]+$'");
  const largest = rows.reduce((maximum, row) => {
    const match = /^C-(\d+)$/.exec(row.code);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 1000);
  return `C-${String(largest + 1).padStart(4, '0')}`;
}

export async function listClientsNeon() {
  await ensureNeonSchema();
  return query(`
    SELECT ${clientColumns}
    FROM clients
    WHERE deleted_at IS NULL
    ORDER BY LOWER(name), id
  `);
}

export async function getClientProfileNeon(clientId) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  const client = await queryOne(
    `SELECT ${clientColumns} FROM clients WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  if (!client) throw new HttpError(404, 'Client was not found.');

  const [activeMaintRow, completedMaintRow, activeWorkshopRow, machines, maintWork, workshopWork] = await Promise.all([
    queryOne(
      `SELECT COUNT(*)::int AS count FROM maintenance_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_progress', 'review')`,
      [id],
    ),
    queryOne(
      `SELECT COUNT(*)::int AS count FROM maintenance_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status = 'archived'`,
      [id],
    ),
    queryOne(
      `SELECT COUNT(*)::int AS count FROM workshop_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_production', 'ready')`,
      [id],
    ),
    query(
      `SELECT m.id, m.code, m.name_ar, m.name_en, m.area,
         deployed.site_area, deployed.first_seen_at, deployed.last_seen_at
       FROM client_machines AS deployed
       JOIN machines AS m ON m.id = deployed.machine_id
       WHERE deployed.client_id = $1
         AND deployed.active = 1
         AND m.active = 1
         AND m.deleted_at IS NULL
       ORDER BY LOWER(deployed.site_area), LOWER(m.name_ar), m.id`,
      [id],
    ),
    query(
      `SELECT id, order_code AS code, status, updated_at AS "updatedAt"
       FROM maintenance_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_progress', 'review')
       ORDER BY updated_at DESC, id DESC LIMIT 20`,
      [id],
    ),
    query(
      `SELECT id, order_code AS code, status, updated_at AS "updatedAt"
       FROM workshop_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_production', 'ready')
       ORDER BY updated_at DESC, id DESC LIMIT 20`,
      [id],
    ),
  ]);

  const workNow = [
    ...maintWork.map((order) => ({ ...order, source: 'maintenance', sourceLabel: 'صيانة', href: '/maintenance' })),
    ...workshopWork.map((order) => ({ ...order, source: 'workshop', sourceLabel: 'ورشة', href: `/workshop/${order.id}` })),
  ].sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')));

  return {
    ...client,
    logo_url: client.logo_path ? `/api/clients/${id}/logo` : null,
    statistics: {
      activeMaintenanceOrders: Number(activeMaintRow?.count ?? 0),
      completedMaintenanceVisits: Number(completedMaintRow?.count ?? 0),
      activeWorkshopOrders: Number(activeWorkshopRow?.count ?? 0),
    },
    machines,
    workNow,
  };
}

async function sumCentsNeon(sql, params, label) {
  const row = await queryOne(sql, params);
  const cents = BigInt(row?.cents ?? '0');
  if (cents > BigInt(Number.MAX_SAFE_INTEGER) || cents < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HttpError(500, `${label} exceeds the safe integer-cents range.`);
  }
  return Number(cents);
}

export async function getClientStatementNeon(clientId) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  const client = await queryOne(
    'SELECT id, code, name FROM clients WHERE id = $1 AND deleted_at IS NULL',
    [id],
  );
  if (!client) throw new HttpError(404, 'Client was not found.');

  const approvedSales = `
    FROM invoices WHERE client_id = $1 AND kind = 'sales'
      AND status = 'approved' AND deleted_at IS NULL
  `;
  const [totalBilledCents, outstandingBalanceCents, totalPaidCents, overdueInvoices] = await Promise.all([
    sumCentsNeon(`SELECT CAST(COALESCE(SUM(total_cents), 0) AS TEXT) AS cents ${approvedSales}`, [id], 'Client billed total'),
    sumCentsNeon(`SELECT CAST(COALESCE(SUM(remaining_cents), 0) AS TEXT) AS cents ${approvedSales}`, [id], 'Client outstanding balance'),
    sumCentsNeon(
      `SELECT CAST(COALESCE(SUM(entry.amount_cents), 0) AS TEXT) AS cents
       FROM treasury_entries entry
       JOIN invoices invoice ON invoice.id = entry.invoice_id
       WHERE invoice.client_id = $1 AND invoice.kind = 'sales'
         AND invoice.status = 'approved' AND invoice.deleted_at IS NULL
         AND entry.kind = 'income'`,
      [id],
      'Client paid total',
    ),
    query(
      `SELECT id, code, total_cents, paid_total_cents, remaining_cents,
         payment_status, created_at,
         FLOOR(EXTRACT(EPOCH FROM (NOW() - created_at)) / 86400)::int AS days_overdue
       FROM invoices
       WHERE client_id = $1 AND kind = 'sales' AND status = 'approved'
         AND deleted_at IS NULL AND remaining_cents > 0
         AND created_at < NOW() - INTERVAL '60 days'
       ORDER BY created_at, id`,
      [id],
    ),
  ]);

  return {
    client,
    totalBilledCents,
    totalPaidCents,
    outstandingBalanceCents,
    overdueInvoices,
    hasOverdueDebt: overdueInvoices.length > 0,
  };
}

export async function createClientNeon(input, actorId = null) {
  await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'name', 'nameAr', 'nameEn', 'contactName', 'phone', 'email', 'address', 'notes',
    'primaryColor', 'secondaryColor',
  ]);

  const client = {
    name: requireText(body.nameAr ?? body.name, body.nameAr !== undefined ? 'nameAr' : 'name', { maxLength: 200 }),
    nameAr: body.nameAr === undefined ? null : requireText(body.nameAr, 'nameAr', { maxLength: 200 }),
    nameEn: optionalText(body.nameEn, 'nameEn', { maxLength: 200 }),
    contactName: optionalText(body.contactName, 'contactName', { maxLength: 200 }),
    phone: optionalText(body.phone, 'phone', { maxLength: 80 }),
    email: optionalText(body.email, 'email', { maxLength: 254 }),
    address: optionalText(body.address, 'address', { maxLength: 1000 }),
    notes: optionalText(body.notes, 'notes', { maxLength: 10000 }),
    primaryColor: optionalColor(body.primaryColor, 'primaryColor'),
    secondaryColor: optionalColor(body.secondaryColor, 'secondaryColor'),
  };
  validateClientEmail(client.email);

  return pgTransaction(async (tx) => {
    const code = await nextClientCodeNeon(tx);
    const created = await tx.queryOne(
      `INSERT INTO clients
        (code, name, name_ar, name_en, contact_name, phone, email, address, notes,
         primary_color, secondary_color, storage_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING ${clientColumns}`,
      [
        code, client.name, client.nameAr, client.nameEn, client.contactName,
        client.phone, client.email, client.address, client.notes,
        client.primaryColor, client.secondaryColor, code,
      ],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'create',
      entityType: 'client',
      entityId: created.id,
      newValues: { code, ...client },
    });
    return created;
  });
}

export async function updateClientNeon(clientId, input, actorId = null) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'code', 'name', 'nameAr', 'nameEn', 'contactName', 'phone', 'email', 'address', 'notes',
    'primaryColor', 'secondaryColor',
  ]);
  if (Object.keys(body).length === 0) throw new HttpError(400, 'At least one client field must be supplied.');
  if (body.name !== undefined && body.nameAr !== undefined
      && requireText(body.name, 'name', { maxLength: 200 }) !== requireText(body.nameAr, 'nameAr', { maxLength: 200 })) {
    throw new HttpError(400, 'name and nameAr must match when both are provided.');
  }

  const hasArabicName = body.nameAr !== undefined || body.name !== undefined;
  const requestedArabicName = body.nameAr !== undefined
    ? requireText(body.nameAr, 'nameAr', { maxLength: 200 })
    : body.name !== undefined
      ? requireText(body.name, 'name', { maxLength: 200 })
      : undefined;

  try {
    return await pgTransaction(async (tx) => {
      const current = await tx.queryOne(
        `SELECT id, code, name, name_ar, name_en, contact_name, phone, email, address, notes,
           primary_color, secondary_color, logo_path
         FROM clients WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!current) throw new HttpError(404, 'Client was not found.');

      const next = {
        code: body.code === undefined ? current.code : validateClientCode(body.code),
        name: hasArabicName ? requestedArabicName : current.name,
        nameAr: hasArabicName ? requestedArabicName : current.name_ar,
        nameEn: body.nameEn === undefined ? current.name_en : optionalText(body.nameEn, 'nameEn', { maxLength: 200 }),
        contactName: body.contactName === undefined ? current.contact_name : optionalText(body.contactName, 'contactName', { maxLength: 200 }),
        phone: body.phone === undefined ? current.phone : optionalText(body.phone, 'phone', { maxLength: 80 }),
        email: body.email === undefined ? current.email : optionalText(body.email, 'email', { maxLength: 254 }),
        address: body.address === undefined ? current.address : optionalText(body.address, 'address', { maxLength: 1000 }),
        notes: body.notes === undefined ? current.notes : optionalText(body.notes, 'notes', { maxLength: 10000 }),
        primaryColor: body.primaryColor === undefined ? current.primary_color : optionalColor(body.primaryColor, 'primaryColor'),
        secondaryColor: body.secondaryColor === undefined ? current.secondary_color : optionalColor(body.secondaryColor, 'secondaryColor'),
      };
      validateClientEmail(next.email);
      if (next.code !== current.code && await tx.queryOne('SELECT 1 FROM clients WHERE code = $1 AND id != $2', [next.code, id])) {
        throw new HttpError(409, 'That client code is already in use.');
      }

      const updated = await tx.queryOne(
        `UPDATE clients
         SET code = $1, name = $2, name_ar = $3, name_en = $4, contact_name = $5, phone = $6, email = $7,
           address = $8, notes = $9, primary_color = $10, secondary_color = $11
         WHERE id = $12 AND deleted_at IS NULL
         RETURNING ${clientColumns}`,
        [
          next.code, next.name, next.nameAr, next.nameEn, next.contactName, next.phone, next.email,
          next.address, next.notes, next.primaryColor, next.secondaryColor, id,
        ],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: 'update',
        entityType: 'client',
        entityId: id,
        oldValues: {
          code: current.code, name: current.name, name_ar: current.name_ar, name_en: current.name_en,
          contact_name: current.contact_name, phone: current.phone, email: current.email,
          address: current.address, notes: current.notes,
          primary_color: current.primary_color, secondary_color: current.secondary_color,
        },
        newValues: {
          code: next.code, name: next.name, name_ar: next.nameAr, name_en: next.nameEn,
          contact_name: next.contactName, phone: next.phone, email: next.email,
          address: next.address, notes: next.notes,
          primary_color: next.primaryColor, secondary_color: next.secondaryColor,
        },
      });
      return updated;
    });
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'That client code is already in use.');
    throw error;
  }
}

export async function deactivateClientNeon(clientId, actorId = null) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  return pgTransaction(async (tx) => {
    const client = await tx.queryOne(
      'SELECT id, code, name FROM clients WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    if (!client) throw new HttpError(404, 'Client was not found.');

    const activeMaint = await tx.queryOne(
      `SELECT COUNT(*)::int AS count FROM maintenance_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_progress', 'review')`,
      [id],
    );
    const activeWorkshop = await tx.queryOne(
      `SELECT COUNT(*)::int AS count FROM workshop_orders
       WHERE client_id = $1 AND deleted_at IS NULL AND status IN ('in_production', 'ready')`,
      [id],
    );
    if ((activeMaint?.count ?? 0) > 0 || (activeWorkshop?.count ?? 0) > 0) {
      throw new HttpError(409, 'Client cannot be deactivated while active maintenance or workshop orders exist.');
    }

    const updated = await tx.queryOne(
      `UPDATE clients SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING deleted_at`,
      [id],
    );
    if (!updated) throw new HttpError(409, 'Client was already deactivated.');
    await recordAuditAsync({
      tx,
      actorId,
      action: 'delete',
      entityType: 'client',
      entityId: id,
      oldValues: { code: client.code, name: client.name, deleted_at: null },
      newValues: { code: client.code, name: client.name, deleted_at: updated.deleted_at },
    });
    return { ...client, deleted_at: updated.deleted_at };
  });
}

function validateImageSignature(file, extension) {
  const bytes = file.buffer;
  const valid = extension === '.png'
    ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : ['.jpg', '.jpeg'].includes(extension)
      ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : extension === '.webp'
        ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        : false;
  if (!valid) throw new HttpError(400, 'Logo content does not match its image extension.');
}

export async function saveClientLogoNeon(clientId, file, actorId = null) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  if (!file?.buffer?.length) throw new HttpError(400, 'A logo image file is required.');
  const client = await queryOne(
    'SELECT id, storage_code, logo_path FROM clients WHERE id = $1 AND deleted_at IS NULL',
    [id],
  );
  if (!client) throw new HttpError(404, 'Client was not found.');

  const extension = extname(file.originalname).toLowerCase();
  validateImageSignature(file, extension);
  const storedPath = `${storageDirectory('clients', client.storage_code, 'logo')}/${randomUUID()}${extension}`;

  let savedLocal = null;
  if (isR2Configured()) {
    const contentType = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
    }[extension] || 'application/octet-stream';
    await uploadToR2(storedPath, file.buffer, contentType);
  } else {
    savedLocal = await writeStorageFile(storedPath, file.buffer);
  }

  try {
    await pgTransaction(async (tx) => {
      await tx.execute('UPDATE clients SET logo_path = $1 WHERE id = $2', [storedPath, id]);
      await recordAuditAsync({
        tx,
        actorId,
        action: 'logo_upload',
        entityType: 'client',
        entityId: id,
        oldValues: { logo_path: client.logo_path },
        newValues: { logo_path: storedPath },
      });
    });
  } catch (error) {
    if (isR2Configured()) {
      await deleteFromR2(storedPath).catch(() => {});
    } else if (savedLocal) {
      await removeStorageFile(savedLocal.absolutePath).catch(() => {});
    }
    throw error;
  }

  return getClientProfileNeon(id);
}

export async function getClientLogoNeon(clientId) {
  await ensureNeonSchema();
  const id = positiveId(clientId, 'clientId');
  const client = await queryOne(
    'SELECT id, storage_code, logo_path FROM clients WHERE id = $1 AND deleted_at IS NULL',
    [id],
  );
  if (!client) throw new HttpError(404, 'Client was not found.');
  if (!client.logo_path) throw new HttpError(404, 'Client has no logo.');
  const expectedPrefix = `${storageDirectory('clients', client.storage_code, 'logo')}/`;
  if (!client.logo_path.startsWith(expectedPrefix)) throw new HttpError(403, 'Client logo is outside its storage directory.');
  return client.logo_path;
}

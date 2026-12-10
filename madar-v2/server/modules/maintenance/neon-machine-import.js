import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { ensureGDriveFolder } from '../gdrive-storage.js';
import { HttpError } from '../http.js';
import { parseMachineImportRows } from './service.js';

function safeAreaFolderName(value) {
  const safe = String(value).normalize('NFKC').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\.+$/g, '');
  if (!safe || safe === '.' || safe === '..') throw new HttpError(400, 'Area must be a valid folder name.');
  return safe.slice(0, 120);
}

export async function importMachinesNeon(file, actorId = null, executor = pgExecutor, ensureFolder = ensureGDriveFolder) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const { machines, skipped } = parseMachineImportRows(file);
  const addedMachines = [];
  const updatedMachines = [];
  for (const machine of machines) {
    await ensureFolder(`Machines/${machine.code}`);
    await ensureFolder(`Areas/${safeAreaFolderName(machine.area)}`);
  }
  try {
    return await withTransaction(executor, async (tx) => {
      for (const machine of machines) {
        const existing = await tx.queryOne('SELECT id FROM machines WHERE lower(code)=lower($1) FOR UPDATE', [machine.code]);
        if (existing) {
          await tx.execute(`UPDATE machines SET code=$1,name_ar=$2,name_en=$3,area=$4,active=1,deleted_at=NULL,
            updated_at=CURRENT_TIMESTAMP WHERE id=$5`, [machine.code, machine.nameAr, machine.nameEn, machine.area, existing.id]);
          updatedMachines.push(machine);
          await recordAuditAsync({ tx, actorId, action: 'import_update', entityType: 'machine', entityId: existing.id,
            newValues: { code: machine.code, name_ar: machine.nameAr, name_en: machine.nameEn, area: machine.area } });
        } else {
          const inserted = await tx.queryOne(`INSERT INTO machines(code,name_ar,name_en,area,active,deleted_at,updated_at)
            VALUES($1,$2,$3,$4,1,NULL,CURRENT_TIMESTAMP) RETURNING id`,
          [machine.code, machine.nameAr, machine.nameEn, machine.area]);
          addedMachines.push(machine);
          await recordAuditAsync({ tx, actorId, action: 'import_create', entityType: 'machine', entityId: inserted.id,
            newValues: { code: machine.code, name_ar: machine.nameAr, name_en: machine.nameEn, area: machine.area } });
        }
      }
      return { added: addedMachines.length, updated: updatedMachines.length, skipped };
    });
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'Machine code already exists.');
    throw error;
  }
}

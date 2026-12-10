import { createHash } from 'node:crypto';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { assertCashAvailableNeon, getCashBalanceCentsNeon, insertTreasuryEntryNeon } from './neon-treasury.js';
import { HttpError, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';

const CATEGORIES = new Set(['finishing', 'transport', 'installation']);
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAYROLL_CATEGORY = /(payroll|salary|wage|advance|settlement|رواتب|مرتبات|أجور|اجور|سلفة)/i;

function categoryValue(value) {
  const category = requireText(value, 'category', { maxLength: 30 });
  if (!CATEGORIES.has(category)) throw new HttpError(400, 'Unsupported workshop service expense category.');
  return category;
}

function operationIdValue(value) {
  const operationId = requireText(value, 'operationId', { maxLength: 36 });
  if (!OPERATION_ID.test(operationId)) throw new HttpError(400, 'operationId must be a UUID v4.');
  return operationId;
}

function digest(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function assertOrder(orderId, tx) {
  const order = await tx.queryOne('SELECT id,order_code,quotation_id FROM workshop_orders WHERE id=$1 AND deleted_at IS NULL', [orderId]);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (!order.quotation_id) throw new HttpError(409, 'Actual service expenses require an approved workshop cost-comparison snapshot.');
  const snapshot = await tx.queryOne(`SELECT payload_json FROM quotation_cut_snapshots
    WHERE quotation_id=$1 AND kind='approval' ORDER BY version_number DESC LIMIT 1`, [order.quotation_id]);
  let algorithmVersion = '';
  try { algorithmVersion = JSON.parse(snapshot?.payload_json ?? '{}').algorithmVersion ?? ''; } catch { /* rejected below */ }
  if (!String(algorithmVersion).startsWith('workshop-cost-compare.')) {
    throw new HttpError(409, 'This workshop order has no approved cost-comparison snapshot for actual-cost closeout.');
  }
  return order;
}

async function parseRequest(input, actorId, operationType, allowedKeys) {
  const body = requireObject(input);
  const unknown = Object.keys(body).find((key) => !allowedKeys.includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  return { body, actorId: positiveId(actorId, 'actorId'), orderId: positiveId(body.orderId, 'orderId'),
    operationId: operationIdValue(body.operationId), operationType };
}

async function replay(tx, request, payloadHash) {
  const prior = await tx.queryOne(`SELECT actor_id,operation_type,workshop_order_id,payload_sha256,response_json
    FROM workshop_service_expense_operations WHERE operation_id=$1 FOR UPDATE`, [request.operationId]);
  if (!prior) return null;
  if (Number(prior.actor_id) !== request.actorId || prior.operation_type !== request.operationType
      || Number(prior.workshop_order_id) !== request.orderId || prior.payload_sha256 !== payloadHash) {
    throw new HttpError(409, 'This operation identifier is already used for a different request.');
  }
  return JSON.parse(prior.response_json);
}

async function saveOperation(tx, request, payloadHash, response) {
  await tx.execute(`INSERT INTO workshop_service_expense_operations
    (operation_id,actor_id,operation_type,workshop_order_id,payload_sha256,response_json)
    VALUES($1,$2,$3,$4,$5,$6)`,
  [request.operationId, request.actorId, request.operationType, request.orderId, payloadHash, JSON.stringify(response)]);
}

async function audit(tx, actorId, action, entityType, entityId, newValues, oldValues = null) {
  await recordAuditAsync({ tx, actorId, action, entityType, entityId, newValues, oldValues });
}

async function ensureNoActiveLink(tx, orderId, category) {
  if (await tx.queryOne(`SELECT 1 FROM workshop_service_expense_links
    WHERE workshop_order_id=$1 AND category=$2 AND reversed_at IS NULL LIMIT 1`, [orderId, category])) {
    throw new HttpError(409, 'An actual expense is already linked to this category; a no-expense confirmation is not valid.');
  }
}

async function revokeNoExpenseIfPresent(tx, orderId, category, actorId, reason) {
  const previous = await tx.queryOne(`SELECT id FROM workshop_service_no_expense_confirmations
    WHERE workshop_order_id=$1 AND category=$2 AND revoked_at IS NULL FOR UPDATE`, [orderId, category]);
  if (!previous) return null;
  await tx.execute(`UPDATE workshop_service_no_expense_confirmations
    SET revoked_at=CURRENT_TIMESTAMP,revoked_by=$1,revocation_reason=$2 WHERE id=$3`, [actorId, reason, previous.id]);
  await audit(tx, actorId, 'revoke', 'workshop_service_no_expense', Number(previous.id),
    { workshop_order_id: orderId, category, reason }, { active: true });
  return Number(previous.id);
}

async function addExpenseLink(tx, { orderId, treasuryEntryId, category, actorId }) {
  const link = await tx.queryOne(`INSERT INTO workshop_service_expense_links
    (workshop_order_id,treasury_entry_id,category,linked_by) VALUES($1,$2,$3,$4) RETURNING id,workshop_order_id,treasury_entry_id,category,linked_by,created_at`,
  [orderId, treasuryEntryId, category, actorId]);
  await revokeNoExpenseIfPresent(tx, orderId, category, actorId, 'Replaced by a recorded actual service expense.');
  await audit(tx, actorId, 'link', 'workshop_service_expense_link', Number(link.id),
    { workshop_order_id: orderId, treasury_entry_id: treasuryEntryId, category });
  const entry = await tx.queryOne('SELECT amount_cents,reference,notes FROM treasury_entries WHERE id=$1', [treasuryEntryId]);
  return { ...link, ...entry, id: Number(link.id), workshop_order_id: Number(link.workshop_order_id),
    treasury_entry_id: Number(link.treasury_entry_id), linked_by: link.linked_by === null ? null : Number(link.linked_by) };
}

async function saveParsedOperation(executor, request, hash, fn) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return withTransaction(executor, async (tx) => {
    await tx.queryOne('SELECT pg_advisory_xact_lock(hashtext($1)) AS locked', [`madar:workshop-service-expense:${request.operationId}`]);
    const result = await replay(tx, request, hash);
    if (result) return result;
    await tx.queryOne('SELECT id FROM workshop_orders WHERE id=$1 FOR UPDATE', [request.orderId]);
    const response = await fn(tx);
    await saveOperation(tx, request, hash, response);
    return response;
  });
}

export async function createWorkshopServiceExpenseNeon(input, actorId, executor = pgExecutor) {
  const request = await parseRequest(input, actorId, 'create_expense', ['operationId','orderId','category','amountCents','reference','notes']);
  const category = categoryValue(request.body.category);
  const amountCents = nonNegativeInteger(request.body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const reference = optionalText(request.body.reference, 'reference', { maxLength: 300 });
  const notes = optionalText(request.body.notes, 'notes', { maxLength: 2000 });
  const hash = digest({ operationType:request.operationType,orderId:request.orderId,category,amountCents,reference,notes });
  return saveParsedOperation(executor, request, hash, async (tx) => {
    await assertOrder(request.orderId, tx);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtext('madar:treasury-cash')) AS locked");
    await assertCashAvailableNeon(amountCents, tx);
    const entryId = await insertTreasuryEntryNeon({ executor:tx,kind:'expense',category:`workshop-service:${category}`,
      amountCents,reference,notes,actorId:request.actorId });
    await audit(tx,request.actorId,'create','treasury_entry',entryId,
      {kind:'expense',category:`workshop-service:${category}`,amount_cents:amountCents,reference,notes,workshop_order_id:request.orderId});
    const link = await addExpenseLink(tx,{orderId:request.orderId,treasuryEntryId:entryId,category,actorId:request.actorId});
    const entry = await tx.queryOne('SELECT * FROM treasury_entries WHERE id=$1',[entryId]);
    return {link,entry,cashBalanceCents:await getCashBalanceCentsNeon(tx)};
  });
}

export async function linkExistingWorkshopServiceExpenseNeon(input,actorId,executor=pgExecutor){
  const request=await parseRequest(input,actorId,'link_existing',['operationId','orderId','category','treasuryEntryId']);
  const category=categoryValue(request.body.category),entryId=positiveId(request.body.treasuryEntryId,'treasuryEntryId');
  const hash=digest({operationType:request.operationType,orderId:request.orderId,category,treasuryEntryId:entryId});
  return saveParsedOperation(executor,request,hash,async(tx)=>{
    await assertOrder(request.orderId,tx);
    const entry=await tx.queryOne(`SELECT id,kind,amount_cents,invoice_id,maintenance_order_id,employee_id,category AS source_category,reference,notes,created_at
      FROM treasury_entries WHERE id=$1 FOR UPDATE`,[entryId]);
    if(!entry)throw new HttpError(404,'Treasury expense was not found.');
    if(entry.kind!=='expense'||entry.invoice_id!==null||entry.maintenance_order_id!==null||entry.employee_id!==null||PAYROLL_CATEGORY.test(entry.source_category)){
      throw new HttpError(409,'Only an unlinked direct cash expense can be attached; invoice payments, maintenance, and payroll are excluded.');
    }
    if(await tx.queryOne('SELECT id FROM workshop_service_expense_links WHERE treasury_entry_id=$1 AND reversed_at IS NULL',[entryId])){
      throw new HttpError(409,'This treasury expense is already linked to a workshop order.');
    }
    const link=await addExpenseLink(tx,{orderId:request.orderId,treasuryEntryId:entryId,category,actorId:request.actorId});
    await audit(tx,request.actorId,'associate','treasury_entry',entryId,{workshop_order_id:request.orderId,category});
    return {link,entry,cashBalanceCents:await getCashBalanceCentsNeon(tx)};
  });
}

export async function confirmNoWorkshopServiceExpenseNeon(input,actorId,executor=pgExecutor){
  const request=await parseRequest(input,actorId,'confirm_no_expense',['operationId','orderId','category']);
  const category=categoryValue(request.body.category),hash=digest({operationType:request.operationType,orderId:request.orderId,category});
  return saveParsedOperation(executor,request,hash,async(tx)=>{
    await assertOrder(request.orderId,tx); await ensureNoActiveLink(tx,request.orderId,category);
    if(await tx.queryOne('SELECT id FROM workshop_service_no_expense_confirmations WHERE workshop_order_id=$1 AND category=$2 AND revoked_at IS NULL',[request.orderId,category])){
      throw new HttpError(409,'No-expense status is already confirmed for this category.');
    }
    const row=await tx.queryOne(`INSERT INTO workshop_service_no_expense_confirmations(workshop_order_id,category,confirmed_by)
      VALUES($1,$2,$3) RETURNING *`,[request.orderId,category,request.actorId]);
    await audit(tx,request.actorId,'confirm','workshop_service_no_expense',Number(row.id),{workshop_order_id:request.orderId,category,amount_cents:0});
    return {confirmation:row};
  });
}

export async function reverseWorkshopServiceExpenseLinkNeon(linkIdValue,input,actorId,executor=pgExecutor){
  const body=requireObject(input),unknown=Object.keys(input).find((key)=>!['operationId','reason'].includes(key));
  if(unknown)throw new HttpError(400,`Unsupported field: ${unknown}.`);
  const linkId=positiveId(linkIdValue,'linkId'),reason=requireText(body.reason,'reason',{maxLength:500});
  const operationId=operationIdValue(body.operationId),requestActor=positiveId(actorId,'actorId');
  if(executor===pgExecutor)await ensureNeonSchema();
  const link=await executor.queryOne('SELECT workshop_order_id FROM workshop_service_expense_links WHERE id=$1',[linkId]);
  if(!link)throw new HttpError(404,'Workshop service expense link was not found.');
  const request={operationId,actorId:requestActor,orderId:Number(link.workshop_order_id),operationType:'reverse_link'};
  const hash=digest({operationType:request.operationType,orderId:request.orderId,linkId,reason});
  return saveParsedOperation(executor,request,hash,async(tx)=>{
    const current=await tx.queryOne('SELECT * FROM workshop_service_expense_links WHERE id=$1 AND reversed_at IS NULL FOR UPDATE',[linkId]);
    if(!current)throw new HttpError(409,'This expense link is already reversed.');
    await tx.execute('UPDATE workshop_service_expense_links SET reversed_at=CURRENT_TIMESTAMP,reversed_by=$1,reversal_reason=$2 WHERE id=$3',[requestActor,reason,linkId]);
    await audit(tx,requestActor,'reverse','workshop_service_expense_link',linkId,{reason},{workshop_order_id:Number(current.workshop_order_id),treasury_entry_id:Number(current.treasury_entry_id),category:current.category});
    return {reversed:true,linkId,orderId:request.orderId};
  });
}

export async function revokeNoWorkshopServiceExpenseConfirmationNeon(idValue,input,actorId,executor=pgExecutor){
  const body=requireObject(input),unknown=Object.keys(input).find((key)=>!['operationId','reason'].includes(key));
  if(unknown)throw new HttpError(400,`Unsupported field: ${unknown}.`);
  const id=positiveId(idValue,'confirmationId'),reason=requireText(body.reason,'reason',{maxLength:500});
  const operationId=operationIdValue(body.operationId),requestActor=positiveId(actorId,'actorId');
  if(executor===pgExecutor)await ensureNeonSchema();
  const confirmation=await executor.queryOne('SELECT workshop_order_id FROM workshop_service_no_expense_confirmations WHERE id=$1',[id]);
  if(!confirmation)throw new HttpError(404,'No-expense confirmation was not found.');
  const request={operationId,actorId:requestActor,orderId:Number(confirmation.workshop_order_id),operationType:'revoke_no_expense'};
  const hash=digest({operationType:request.operationType,orderId:request.orderId,confirmationId:id,reason});
  return saveParsedOperation(executor,request,hash,async(tx)=>{
    const current=await tx.queryOne('SELECT * FROM workshop_service_no_expense_confirmations WHERE id=$1 AND revoked_at IS NULL FOR UPDATE',[id]);
    if(!current)throw new HttpError(409,'This no-expense confirmation is already revoked.');
    await tx.execute('UPDATE workshop_service_no_expense_confirmations SET revoked_at=CURRENT_TIMESTAMP,revoked_by=$1,revocation_reason=$2 WHERE id=$3',[requestActor,reason,id]);
    await audit(tx,requestActor,'revoke','workshop_service_no_expense',id,{reason},{workshop_order_id:request.orderId,category:current.category,active:true});
    return {revoked:true,confirmationId:id,orderId:request.orderId};
  });
}

export async function listUnlinkedWorkshopServiceExpensesNeon(orderIdValue,executor=pgExecutor){
  if(executor===pgExecutor)await ensureNeonSchema();
  const orderId=positiveId(orderIdValue,'orderId');await assertOrder(orderId,executor);
  return executor.query(`SELECT entry.id,entry.category,entry.amount_cents,entry.reference,entry.notes,entry.created_at,creator.full_name AS created_by_name
    FROM treasury_entries entry LEFT JOIN users creator ON creator.id=entry.created_by
    WHERE entry.kind='expense' AND entry.invoice_id IS NULL AND entry.maintenance_order_id IS NULL AND entry.employee_id IS NULL
      AND entry.category !~* '(payroll|salary|wage|advance|settlement|رواتب|مرتبات|أجور|اجور|سلفة)'
      AND NOT EXISTS(SELECT 1 FROM workshop_service_expense_links link WHERE link.treasury_entry_id=entry.id AND link.reversed_at IS NULL)
    ORDER BY entry.created_at DESC,entry.id DESC LIMIT 100`);
}

export async function getWorkshopServiceExpenseOperationNeon(operationIdInput,actorIdValue,executor=pgExecutor){
  if(executor===pgExecutor)await ensureNeonSchema();
  const operationId=operationIdValue(operationIdInput),actorId=positiveId(actorIdValue,'actorId');
  const row=await executor.queryOne(`SELECT operation_type,workshop_order_id,response_json,created_at
    FROM workshop_service_expense_operations WHERE operation_id=$1 AND actor_id=$2`,[operationId,actorId]);
  if(!row)throw new HttpError(404,'Workshop service expense operation was not found for this user.');
  return {operationId,...row,response:JSON.parse(row.response_json)};
}

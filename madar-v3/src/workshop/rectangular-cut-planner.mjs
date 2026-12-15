import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PARTS = 2_000;
const MAX_SHEETS = 200;

function invalid(field, message = 'بيانات رص الألواح مش صالحة.') {
  return new DomainError('CUT_PLAN_INPUT_INVALID', 400, message, { fieldNames: [field] });
}

function dimension(value, field, { allowZero = false, maximum = 1_000_000 } = {}) {
  if (!Number.isSafeInteger(value) || value > maximum || (allowZero ? value < 0 : value <= 0)) throw invalid(field);
  return value;
}

function materialId(value, field) {
  if (!UUID_RE.test(value ?? '')) throw invalid(field);
  return value;
}

function normalizePart(part, index) {
  if (!part || typeof part !== 'object' || Array.isArray(part)
      || Object.keys(part).some((key) => !['partId', 'materialId', 'widthMm', 'lengthMm', 'quantity', 'allowRotation', 'thicknessMm'].includes(key))) throw invalid(`parts.${index}`);
  if (typeof part.partId !== 'string' || !part.partId.trim() || part.partId.length > 120 || /[\u0000-\u001f\u007f]/.test(part.partId)) throw invalid(`parts.${index}.partId`);
  if (!Number.isSafeInteger(part.quantity) || part.quantity < 1 || part.quantity > MAX_PARTS) throw invalid(`parts.${index}.quantity`);
  if (part.allowRotation !== undefined && typeof part.allowRotation !== 'boolean') throw invalid(`parts.${index}.allowRotation`);
  return Object.freeze({
    partId: part.partId.trim(), materialId: materialId(part.materialId, `parts.${index}.materialId`),
    widthMm: dimension(part.widthMm, `parts.${index}.widthMm`), lengthMm: dimension(part.lengthMm, `parts.${index}.lengthMm`),
    quantity: part.quantity, allowRotation: part.allowRotation === true,
    thicknessMm: part.thicknessMm === undefined || part.thicknessMm === null ? null : dimension(part.thicknessMm, `parts.${index}.thicknessMm`)
  });
}

function normalizeSources(input) {
  if (!Array.isArray(input.sheets) || !Array.isArray(input.offcuts) || input.sheets.length > MAX_SHEETS || input.offcuts.length > MAX_SHEETS) throw invalid('sources');
  const sources = [];
  for (const [index, sheet] of input.sheets.entries()) {
    if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)
        || Object.keys(sheet).some((key) => !['materialId', 'widthMm', 'lengthMm', 'quantity', 'thicknessMm'].includes(key))) throw invalid(`sheets.${index}`);
    if (!Number.isSafeInteger(sheet.quantity) || sheet.quantity < 1 || sheet.quantity > MAX_SHEETS) throw invalid(`sheets.${index}.quantity`);
    const normalized = {
      sourceType: 'sheet', sourceId: null, materialId: materialId(sheet.materialId, `sheets.${index}.materialId`),
      widthMm: dimension(sheet.widthMm, `sheets.${index}.widthMm`), lengthMm: dimension(sheet.lengthMm, `sheets.${index}.lengthMm`),
      thicknessMm: sheet.thicknessMm === undefined || sheet.thicknessMm === null ? null : dimension(sheet.thicknessMm, `sheets.${index}.thicknessMm`),
      stockLine: index
    };
    if (sources.length + sheet.quantity > MAX_SHEETS) throw invalid('sheets', `عدد مصادر الألواح أكبر من الحد ${MAX_SHEETS}.`);
    for (let copy = 0; copy < sheet.quantity; copy += 1) sources.push({ ...normalized, sourceIndex: copy });
  }
  const seenOffcutIds = new Set();
  for (const [index, offcut] of input.offcuts.entries()) {
    if (!offcut || typeof offcut !== 'object' || Array.isArray(offcut)
        || Object.keys(offcut).some((key) => !['id', 'materialId', 'widthMm', 'lengthMm', 'status', 'thicknessMm'].includes(key))) throw invalid(`offcuts.${index}`);
    if (!UUID_RE.test(offcut.id ?? '') || offcut.status !== 'available') throw invalid(`offcuts.${index}`, 'التخطيط يقبل باقيًا متاحًا فقط، ولا يحجزه.');
    if (seenOffcutIds.has(offcut.id)) throw invalid(`offcuts.${index}.id`, 'ما ينفعش تستخدم نفس الباقي أكتر من مرة في الاقتراح.');
    seenOffcutIds.add(offcut.id);
    if (sources.length + 1 > MAX_SHEETS) throw invalid('offcuts', `عدد مصادر الألواح أكبر من الحد ${MAX_SHEETS}.`);
    sources.push({
      sourceType: 'offcut', sourceId: offcut.id, materialId: materialId(offcut.materialId, `offcuts.${index}.materialId`),
      widthMm: dimension(offcut.widthMm, `offcuts.${index}.widthMm`), lengthMm: dimension(offcut.lengthMm, `offcuts.${index}.lengthMm`),
      thicknessMm: offcut.thicknessMm === undefined || offcut.thicknessMm === null ? null : dimension(offcut.thicknessMm, `offcuts.${index}.thicknessMm`),
      stockLine: index, sourceIndex: 0
    });
  }
  return sources;
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.length && a.y + a.length > b.y;
}

function contains(outer, inner) {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.length <= outer.y + outer.length;
}

function pruneFreeRects(rectangles) {
  const result = [];
  for (let i = 0; i < rectangles.length; i += 1) {
    const candidate = rectangles[i];
    if (candidate.width <= 0 || candidate.length <= 0) continue;
    let contained = false;
    for (let j = 0; j < rectangles.length; j += 1) {
      if (i !== j && contains(rectangles[j], candidate)
          && (rectangles[j].width > candidate.width || rectangles[j].length > candidate.length || j < i)) {
        contained = true; break;
      }
    }
    if (!contained) result.push(candidate);
  }
  return result;
}

function splitFreeRects(freeRects, used) {
  const next = [];
  for (const free of freeRects) {
    if (!overlaps(free, used)) { next.push(free); continue; }
    if (used.x > free.x) next.push({ x: free.x, y: free.y, width: used.x - free.x, length: free.length });
    if (used.x + used.width < free.x + free.width) next.push({ x: used.x + used.width, y: free.y, width: free.x + free.width - (used.x + used.width), length: free.length });
    if (used.y > free.y) next.push({ x: free.x, y: free.y, width: free.width, length: used.y - free.y });
    if (used.y + used.length < free.y + free.length) next.push({ x: free.x, y: used.y + used.length, width: free.width, length: free.y + free.length - (used.y + used.length) });
  }
  return pruneFreeRects(next);
}

function findPlacement(sources, part, marginMm, kerfMm, gapMm) {
  const candidates = [];
  const orientations = part.allowRotation
    ? [{ width: part.widthMm, length: part.lengthMm, rotationDegrees: 0 }, { width: part.lengthMm, length: part.widthMm, rotationDegrees: 90 }]
    : [{ width: part.widthMm, length: part.lengthMm, rotationDegrees: 0 }];
  for (const source of sources) {
    if (source.materialId !== part.materialId || source.thicknessMm !== part.thicknessMm || source.exhausted) continue;
    for (const free of source.freeRects) {
      for (const orientation of orientations) {
        const occupiedWidth = orientation.width + kerfMm + gapMm;
        const occupiedLength = orientation.length + kerfMm + gapMm;
        if (occupiedWidth > free.width || occupiedLength > free.length) continue;
        const leftoverWidth = free.width - occupiedWidth;
        const leftoverLength = free.length - occupiedLength;
        candidates.push({
          source, free, orientation, occupiedWidth, occupiedLength,
          score: [source.sourceType === 'offcut' ? 0 : 1, Math.min(leftoverWidth, leftoverLength), Math.max(leftoverWidth, leftoverLength), free.width * free.length - occupiedWidth * occupiedLength]
        });
      }
    }
  }
  candidates.sort((a, b) => {
    for (let index = 0; index < a.score.length; index += 1) if (a.score[index] !== b.score[index]) return a.score[index] - b.score[index];
    return a.source.sourceType.localeCompare(b.source.sourceType)
      || String(a.source.sourceId ?? `${a.source.stockLine}:${a.source.sourceIndex}`).localeCompare(String(b.source.sourceId ?? `${b.source.stockLine}:${b.source.sourceIndex}`));
  });
  return candidates[0] ?? null;
}

function prepareSource(source, marginMm) {
  const width = source.widthMm - 2 * marginMm;
  const length = source.lengthMm - 2 * marginMm;
  if (width <= 0 || length <= 0) return { ...source, freeRects: [], placements: [], exhausted: true };
  return { ...source, freeRects: [{ x: marginMm, y: marginMm, width, length }], placements: [], exhausted: false };
}

export function proposeRectangularCutPlan(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['sheets', 'offcuts', 'parts', 'marginMm', 'kerfMm', 'gapMm'].includes(key))) throw invalid('request');
  if (!Array.isArray(input.parts) || input.parts.length < 1 || input.parts.length > MAX_PARTS) throw invalid('parts');
  const marginMm = dimension(input.marginMm ?? 0, 'marginMm', { allowZero: true });
  const kerfMm = dimension(input.kerfMm ?? 0, 'kerfMm', { allowZero: true, maximum: 100 });
  const gapMm = dimension(input.gapMm ?? 0, 'gapMm', { allowZero: true, maximum: 100_000 });
  const parts = input.parts.map(normalizePart);
  const expandedCount = parts.reduce((total, part) => total + part.quantity, 0);
  if (expandedCount > MAX_PARTS) throw invalid('parts', `عدد القطع أكبر من الحد ${MAX_PARTS}.`);
  let sources = normalizeSources(input).map((source) => prepareSource(source, marginMm));
  const units = parts.flatMap((part) => Array.from({ length: part.quantity }, (_, copyIndex) => ({ ...part, copyIndex: copyIndex + 1 })))
    .sort((a, b) => Math.max(b.widthMm, b.lengthMm) - Math.max(a.widthMm, a.lengthMm)
      || (b.widthMm * b.lengthMm) - (a.widthMm * a.lengthMm)
      || a.partId.localeCompare(b.partId) || a.copyIndex - b.copyIndex);
  const unplaced = [];
  for (const part of units) {
    const placement = findPlacement(sources, part, marginMm, kerfMm, gapMm);
    if (!placement) {
      unplaced.push(Object.freeze({ partId: part.partId, copyIndex: part.copyIndex, materialId: part.materialId,
        widthMm: part.widthMm, lengthMm: part.lengthMm, reason: 'available_sources_do_not_fit' }));
      continue;
    }
    const x = placement.free.x;
    const y = placement.free.y;
    const used = { x, y, width: placement.occupiedWidth, length: placement.occupiedLength };
    placement.source.placements.push(Object.freeze({
      partId: part.partId, copyIndex: part.copyIndex, materialId: part.materialId,
      xMm: x, yMm: y,
      widthMm: placement.orientation.width, lengthMm: placement.orientation.length,
      occupiedWidthMm: placement.occupiedWidth, occupiedLengthMm: placement.occupiedLength,
      rotationDegrees: placement.orientation.rotationDegrees, kerfMm, gapMm
    }));
    placement.source.freeRects = splitFreeRects(placement.source.freeRects, used);
  }
  const usedSources = sources.filter((source) => source.placements.length > 0).sort((a, b) => a.sourceType.localeCompare(b.sourceType)
    || String(a.sourceId ?? `${a.stockLine}:${a.sourceIndex}`).localeCompare(String(b.sourceId ?? `${b.stockLine}:${b.sourceIndex}`)));
  const sheets = usedSources.map((source, sheetIndex) => Object.freeze({
    sheetIndex, sourceType: source.sourceType, sourceId: source.sourceId,
    stockLine: source.sourceType === 'sheet' ? source.stockLine : null,
    stockIndex: source.sourceType === 'sheet' ? source.sourceIndex : null,
    materialId: source.materialId, widthMm: source.widthMm, lengthMm: source.lengthMm, thicknessMm: source.thicknessMm,
    placements: Object.freeze(source.placements.slice()),
    usedAreaMm2: source.placements.reduce((sum, part) => sum + part.widthMm * part.lengthMm, 0),
    remainingAreaMm2: source.widthMm * source.lengthMm - source.placements.reduce((sum, part) => sum + part.widthMm * part.lengthMm, 0)
  }));
  return Object.freeze({
    algorithmVersion: 'madar-v3-rect-maxrects-1',
    geometryScope: 'rectangles-only; 90-degree rotation only; no source drawing is modified',
    status: unplaced.length ? 'partial' : 'complete',
    unit: 'mm', marginMm, kerfMm, gapMm,
    sourceCount: sheets.length,
    placedCount: sheets.reduce((sum, sheet) => sum + sheet.placements.length, 0),
    unplaced: Object.freeze(unplaced),
    reservationCreated: false,
    operatorReviewRequired: true,
    machineExportReady: false,
    sheets: Object.freeze(sheets)
  });
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

export function renderRectangularCutPreviewSvg(plan, sheetIndex) {
  if (!plan || plan.algorithmVersion !== 'madar-v3-rect-maxrects-1' || !Array.isArray(plan.sheets)
      || !Number.isSafeInteger(sheetIndex) || sheetIndex < 0) throw invalid('plan');
  const sheet = plan.sheets[sheetIndex];
  if (!sheet) throw invalid('sheetIndex');
  const shapes = sheet.placements.map((part, index) => `\n  <g id="part-${index + 1}"><rect x="${part.xMm}" y="${part.yMm}" width="${part.widthMm}" height="${part.lengthMm}" fill="#b9dfd0" stroke="#173d35" stroke-width="1"/><text x="${part.xMm + 4}" y="${part.yMm + 16}" font-size="14">${escapeXml(part.partId)}-${part.copyIndex} (${part.widthMm}×${part.lengthMm} mm)</text></g>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${sheet.widthMm}mm" height="${sheet.lengthMm}mm" viewBox="0 0 ${sheet.widthMm} ${sheet.lengthMm}" role="img" aria-label="معاينة رص مستطيلات غير جاهزة للتشغيل">\n<title>معاينة مستطيلات V3 — راجعها مع المشغل ولا تعتمدها للتشغيل</title>\n<rect x="0" y="0" width="${sheet.widthMm}" height="${sheet.lengthMm}" fill="#fff" stroke="#223"/>${shapes}\n</svg>`;
}

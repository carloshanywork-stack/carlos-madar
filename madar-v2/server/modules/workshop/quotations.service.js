import { createHash } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { WORKSHOP_PRODUCTION_GATE_VERSION } from './service.js';
import { ALGORITHM_VERSION, calculateCutPlanning } from './cut-planning.service.js';
import { calculateWorkshopCostComparison } from './cost-comparison.service.js';
import { calculatePieceCostEstimate } from './piece-costing.service.js';
import { createSalesInvoiceForQuotationOrder } from '../finance/invoices.service.js';
import {
  allowOnlyKeys,
  HttpError,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';

const PRODUCT_TYPES = ['channel_letters', 'banner_flex', 'cladding_facade', 'custom_signage', 'dimension_pricing', 'piece_calculator'];
const PRICING_MODES = ['cost_only', 'markup', 'margin', 'manual'];
const QUOTATION_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'converted_to_order'];
const QUOTATION_ISSUE_SETTING = 'quotation_issue_documents';
const MAX_SALES_TAX_RATE_BPS = 10000;

function salesTaxRateBps(value) {
  const rate = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isSafeInteger(rate) || rate < 0 || rate > MAX_SALES_TAX_RATE_BPS) {
    throw new HttpError(400, `salesTaxRateBps must be an integer between 0 and ${MAX_SALES_TAX_RATE_BPS}.`);
  }
  return rate;
}

function taxForNet(netCents, rateBps) {
  const net = nonNegativeInteger(netCents, 'netCents');
  // Uniform half-up rounding to the smallest currency unit.
  return Math.floor((net * rateBps + 5000) / 10000);
}

function issueDocumentsEnabled(database) {
  try {
    return database.prepare('SELECT value FROM settings WHERE key = ?').get(QUOTATION_ISSUE_SETTING)?.value === '1';
  } catch {
    return false;
  }
}

function readQuotationDocuments(quotationId, database) {
  const order = database.prepare(`SELECT id, order_code, status, billing_mode, inventory_mode, sale_price_cents, sales_invoice_id
    FROM workshop_orders WHERE quotation_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`).get(quotationId);
  if (!order) return null;
  const invoice = order.sales_invoice_id === null
    ? database.prepare(`SELECT * FROM invoices
        WHERE workshop_order_id = ? AND kind = 'sales' AND deleted_at IS NULL LIMIT 1`).get(order.id)
    : database.prepare('SELECT * FROM invoices WHERE id = ?').get(order.sales_invoice_id);
  const salesLines = invoice ? database.prepare(`
    SELECT id, line_number, description, quantity, unit, unit_price_cents, line_total_cents
    FROM sales_invoice_lines WHERE invoice_id = ? ORDER BY line_number
  `).all(invoice.id) : [];
  return { order, invoice: invoice ? { ...invoice, salesLines } : null };
}

function nextQuotationCode(database) {
  const codes = database.prepare("SELECT quotation_code FROM product_quotations WHERE quotation_code GLOB 'QUO-[0-9]*'").all();
  const largest = codes.reduce((maximum, row) => {
    const match = /^QUO-(\d+)$/.exec(row.quotation_code);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 1000);
  return `QUO-${String(largest + 1).padStart(4, '0')}`;
}

function normalizeMaterialUnitKind(unit) {
  const normalized = String(unit ?? '').trim().toLowerCase();
  if (['m2', 'sqm', 'م2', 'م²', 'متر مربع'].includes(normalized)) return 'area';
  if (['m', 'linear_m', 'lm', 'م', 'متر', 'متر طولي'].includes(normalized)) return 'linear';
  if (['sheet', 'sheets', 'لوح', 'ألواح', 'الواح'].includes(normalized)) return 'sheet';
  return 'piece';
}

export const cutPlanMaterialSql = `SELECT id, code, stock, COALESCE(reserved_stock, 0) AS reserved_stock,
      COALESCE(weighted_average_cost_cents, unit_cost_cents) AS cost_cents,
      width_mm, height_mm, thickness_mm, thickness_microns, family, type, color, finish
    FROM materials WHERE active = 1 AND deleted_at IS NULL`;
export const cutPlanOffcutSql = `SELECT offcut.id, offcut.quantity, offcut.unit_cost_cents, offcut.status,
            offcut.is_scrap, offcut.dimensions, offcut.origin_workshop_order_id,
            offcut.material_kind, offcut.length_mm, offcut.width_mm, offcut.section_width_mm,
            offcut.section_height_mm, offcut.thickness_microns AS offcut_thickness_microns,
            offcut.color AS offcut_color, offcut.finish AS offcut_finish, offcut.tag_code,
            offcut.valuation_status, offcut.valuation_reason, offcut.is_customer_owned, offcut.client_id,
            COALESCE((SELECT SUM(reservation.reserved_quantity) FROM inventory_reservations reservation
              WHERE reservation.offcut_id = offcut.id AND reservation.status = 'active'), 0) AS reserved_quantity,
            origin.order_code AS origin_workshop_order_code, material.code AS material_code,
            material.thickness_microns, material.color
          FROM secondary_warehouse_offcuts offcut
          LEFT JOIN materials material ON material.id = offcut.material_id
          LEFT JOIN workshop_orders origin ON origin.id = offcut.origin_workshop_order_id
          WHERE offcut.id = ?`;

export function hydrateCutPlanInputs(input, materials, readOffcut, clientId = null) {
  const cutPlan = requireObject(input, 'cutPlan');
  if (!cutPlan?.comparison) return cutPlan;
  const byCode = new Map(materials.map((material) => [material.code, material]));
  const catalogSnapshot = { ...(cutPlan.catalogSnapshot ?? {}) };
  const catalogMaterials = Array.isArray(catalogSnapshot.materials) ? catalogSnapshot.materials : [];
  catalogSnapshot.materials = catalogMaterials.map((entry) => {
    const live = byCode.get(entry.code);
    if (!live) return entry;
    return {
      ...entry,
      weightedAverageCostCents: entry.weightedAverageCostCents ?? entry.unitCostCents ?? live.cost_cents,
      stock: entry.stock ?? Math.max(0, Number(live.stock) - Number(live.reserved_stock)),
      dimensions: entry.dimensions ?? (live.width_mm && live.height_mm
        ? { widthMm: Number(live.width_mm), heightMm: Number(live.height_mm) }
        : undefined),
      family: entry.family ?? live.family,
      materialType: entry.materialType ?? live.type,
      color: entry.color ?? live.color,
      finish: entry.finish ?? live.finish,
      thicknessMicrons: entry.thicknessMicrons ?? live.thickness_microns
        ?? (live.thickness_mm == null ? undefined : Math.round(Number(live.thickness_mm) * 1000)),
    };
  });

  const stockSnapshot = { ...(cutPlan.stockSnapshot ?? {}) };
  const sourceCollections = ['sources', 'sheets', 'remnants', 'profiles'];
  for (const key of sourceCollections) {
    if (!Array.isArray(stockSnapshot[key])) continue;
    stockSnapshot[key] = stockSnapshot[key].map((source) => {
      const isOffcut = source.kind === 'remnant' || source.sourceType === 'remnant';
      if (isOffcut) {
        const offcutId = Number(source.sourceId ?? source.id ?? /^OFFCUT-(\d+)$/.exec(String(source.barcode ?? ''))?.[1]);
        if (!Number.isSafeInteger(offcutId) || offcutId <= 0) return { ...source, _liveStatus: 'missing-identity' };
        const liveOffcut = readOffcut(offcutId);
        const ownerMatches = liveOffcut?.is_customer_owned !== 1
          || (clientId && Number(liveOffcut.client_id ?? 0) === Number(clientId));
        if (!liveOffcut || liveOffcut.status !== 'available' || liveOffcut.is_scrap === 1
          || liveOffcut.material_kind === 'unknown' || liveOffcut.valuation_status !== 'documented' || !ownerMatches
          || liveOffcut.material_code !== source.code) {
          return { ...source, availableQuantity: 0, _liveStatus: liveOffcut?.valuation_status === 'review_required'
            ? 'review-required' : liveOffcut?.status ?? 'missing' };
        }
        const sourceDimensions = source.dimensions;
        const structuredMatches = liveOffcut.material_kind === 'profile'
          ? Number(source.lengthMm ?? source.profile?.lengthMm) === Number(liveOffcut.length_mm)
            && Number(source.profile?.sectionWidthMm ?? source.sectionWidthMm) === Number(liveOffcut.section_width_mm)
            && Number(source.profile?.sectionHeightMm ?? source.sectionHeightMm) === Number(liveOffcut.section_height_mm)
          : sourceDimensions && Number(sourceDimensions.widthMm) === Number(liveOffcut.width_mm)
            && Number(sourceDimensions.heightMm) === Number(liveOffcut.length_mm);
        if (!structuredMatches) return { ...source, availableQuantity: 0, _liveStatus: 'geometry-changed' };
        return {
          ...source,
          sourceId: offcutId,
          unitValueCents: source.unitValueCents ?? liveOffcut.unit_cost_cents,
          availableQuantity: Math.min(Number(source.availableQuantity ?? liveOffcut.quantity),
            Math.max(0, Number(liveOffcut.quantity) - Number(liveOffcut.reserved_quantity))),
          snapshotDimensions: source.snapshotDimensions ?? liveOffcut.dimensions,
          tagCode: source.tagCode ?? liveOffcut.tag_code,
          sourceWorkshopOrderId: source.sourceWorkshopOrderId ?? liveOffcut.origin_workshop_order_id ?? null,
          sourceWorkshopOrderCode: source.sourceWorkshopOrderCode ?? liveOffcut.origin_workshop_order_code ?? null,
          thicknessMicrons: source.thicknessMicrons ?? liveOffcut.offcut_thickness_microns ?? liveOffcut.thickness_microns ?? undefined,
          color: source.color ?? liveOffcut.offcut_color ?? liveOffcut.color ?? undefined,
          finish: source.finish ?? liveOffcut.offcut_finish ?? undefined,
          materialKind: source.materialKind ?? liveOffcut.material_kind,
          valuationStatus: liveOffcut.valuation_status,
          valuationReason: source.valuationReason ?? liveOffcut.valuation_reason,
          isCustomerOwned: liveOffcut.is_customer_owned === 1,
          clientId: liveOffcut.client_id,
          _liveStatus: 'available',
        };
      }
      const live = byCode.get(source.code);
      if (!live) return source;
      return {
        ...source,
        unitValueCents: source.unitValueCents ?? live.cost_cents,
        availableQuantity: source.availableQuantity ?? Math.max(0, Number(live.stock) - Number(live.reserved_stock)),
        dimensions: source.dimensions ?? (live.width_mm && live.height_mm
          ? { widthMm: Number(live.width_mm), heightMm: Number(live.height_mm) }
          : source.dimensions),
      };
    });
  }
  return { ...cutPlan, catalogSnapshot, stockSnapshot };
}

function completeCutPlanInputs(input, database = db, clientId = null) {
  const cutPlan = requireObject(input, 'cutPlan');
  if (!cutPlan.comparison) return cutPlan;
  const materials = database.prepare(cutPlanMaterialSql).all();
  const offcut = database.prepare(cutPlanOffcutSql);
  return hydrateCutPlanInputs(cutPlan, materials, (id) => offcut.get(id), clientId);
}

export function calculateSignageJobEstimate(productType, specs = {}, targetMargin = 0.25, options = {}) {
  if (!PRODUCT_TYPES.includes(productType)) {
    throw new HttpError(400, `productType must be one of: ${PRODUCT_TYPES.join(', ')}.`);
  }
  const pricingMode = options.pricingMode ?? specs.pricingMode ?? 'margin';
  if (!PRICING_MODES.includes(pricingMode)) {
    throw new HttpError(400, `pricingMode must be one of: ${PRICING_MODES.join(', ')}.`);
  }
  const margin = Number(targetMargin ?? 0);
  if (!Number.isFinite(margin) || margin < 0) {
    throw new HttpError(400, 'targetMargin must be a number between 0 and 0.99. النسبة يجب أن تكون رقمًا أكبر من أو يساوي صفر.');
  }
  if (pricingMode === 'margin' && margin >= 1.0) {
    throw new HttpError(400, 'targetMargin must be a number between 0 and 0.99. هامش الربح من البيع يجب أن يكون أقل من 100%.');
  }
  const database = options.database ?? db;

  if (productType === 'piece_calculator') {
    const estimate = calculatePieceCostEstimate(options.calculator ?? specs, {
      ...options.pieceData,
      database,
      inventoryMode: 'catalog_only',
      pricingMode,
      targetMargin: margin,
      manualNetSalePriceCents: options.manualNetSalePriceCents,
      salesTaxRateBps: options.salesTaxRateBps,
      clientId: options.clientId,
    });
    if (options.requireCostReady && !estimate.ready) {
      throw new HttpError(409, 'لا يمكن حفظ عرض السعر قبل استكمال معدلات التكلفة والأسعار المطلوبة.', {
        apiCode: 'QUOTATION_COST_INPUTS_INCOMPLETE',
        details: estimate.blockers,
      });
    }
    return estimate;
  }

  if (productType === 'dimension_pricing' && options.cutPlan?.comparison) {
    const completeCutPlan = options.hydratedCutPlan ?? completeCutPlanInputs(options.cutPlan, database, options.clientId);
    const compareInput = {
      ...completeCutPlan,
      comparison: {
        ...completeCutPlan.comparison,
        pricingMode,
        marginBps: completeCutPlan.comparison.marginBps ?? Math.round(margin * 10000),
        salesTaxRateBps: options.salesTaxRateBps ?? completeCutPlan.comparison.salesTaxRateBps ?? 0,
        manualNetSalePriceCents: options.manualNetSalePriceCents ?? completeCutPlan.comparison.manualNetSalePriceCents,
      },
    };
    const comparison = calculateWorkshopCostComparison(compareInput);
    if (options.requireCostReady && !comparison.ready) {
      throw new HttpError(409, 'لا يمكن حفظ عرض السعر قبل استكمال معدلات التكلفة والقيم الدفترية الناقصة.', {
        apiCode: 'QUOTATION_COST_INPUTS_INCOMPLETE',
        details: comparison.blockers,
      });
    }
    const totalCostCents = comparison.actual.costCents;
    const netSalePriceCents = comparison.pricing.referenceSalePriceCents;
    const salesTaxCents = comparison.pricing.salesTaxCents;
    const grossTotalCents = comparison.pricing.grossTotalCents;
    const expectedProfitCents = comparison.pricing.expectedProfitCents;
    const actualBreakdown = comparison.breakdown.actual ?? {};
    const actualServices = actualBreakdown.services ?? [];
    const serviceAmount = (code) => actualServices.find((service) => service.code === code)?.amountCents ?? 0;
    const materialCostCents = totalCostCents === null ? null
      : Number(actualBreakdown.materialNetCents ?? 0) + Number(actualBreakdown.shortagesCents ?? 0)
        + Number(actualBreakdown.purchaseTaxCents ?? 0) + Number(comparison.actual.profilePlan.purchaseCostCents ?? 0);
    const machineCostCents = Number(actualBreakdown.equipmentCents ?? 0) + Number(actualBreakdown.powerCents ?? 0)
      + serviceAmount('machine-operation');
    const finishingCostCents = serviceAmount('finishing');
    const transportCostCents = serviceAmount('transport');
    const installCostCents = serviceAmount('installation');
    const outsourcedCostCents = actualServices
      .filter((service) => !['finishing', 'transport', 'installation', 'other-order-cost'].includes(service.code))
      .reduce((total, service) => total + Number(service.amountCents ?? 0), 0);
    const overheadCostCents = Number(actualBreakdown.overheadCents ?? 0);
    const actualMargin = netSalePriceCents > 0 ? expectedProfitCents / netSalePriceCents : 0;
    return {
      productType,
      pricingMode,
      targetMargin: margin,
      materialCostCents,
      finishingCostCents,
      machineCostCents,
      laborCostCents: 0,
      outsourcedCostCents,
      transportCostCents,
      installCostCents,
      overheadCostCents,
      totalCostCents,
      netSalePriceCents,
      salesTaxRateBps: comparison.pricing.salesTaxRateBps,
      salesTaxCents,
      grossTotalCents,
      expectedProfitCents,
      marginPercent: netSalePriceCents > 0 ? Math.round(actualMargin * 1000) / 10 : 0,
      markupPercent: totalCostCents > 0 ? Math.round((expectedProfitCents / totalCostCents) * 1000) / 10 : 0,
      needsApproval: actualMargin < 0.20,
      ready: comparison.ready,
      comparison,
      breakdown: {
        materials: [{
          name: 'خامات القص والقطاعات',
          quantity: comparison.actual.purchaseUnits,
          unit: 'وحدة توريد',
          costCents: materialCostCents,
        }],
        laborHours: comparison.laborHours,
        finishingCostCents,
        comparison,
      },
    };
  }

  let materialCostCents = 0;
  let finishingCostCents = 0;
  let machineCostCents = 0;
  let laborCostCents = 0;
  let outsourcedCostCents = 0;
  let transportCostCents = 0;
  let installCostCents = 0;
  let overheadCostCents = 0;

  const breakdown = {
    materials: [],
    machineHours: 0,
    laborHours: 0,
    finishingCostCents: 0,
    notes: [],
  };

  if (productType === 'channel_letters') {
    const letterHeightCm = Number(specs.letterHeightCm ?? 40);
    const letterCount = Number(specs.letterCount ?? 1);
    const depthCm = Number(specs.depthCm ?? 8);
    const acrylicUnitCostCents = Number(specs.acrylicSheetCostCents ?? 125000); // e.g. 1,250 EGP per 3mm sheet
    const forexSheetCostCents = Number(specs.forexSheetCostCents ?? 45000); // 450 EGP per forex sheet
    const ledModuleCostCents = Number(specs.ledModuleCostCents ?? 1200); // 12 EGP per module
    const powerSupplyCostCents = Number(specs.powerSupplyCostCents ?? 40000); // 400 EGP per 12V 300W IP67 unit
    const returnStripCostPerMeterCents = Number(specs.returnStripCostPerMeterCents ?? 3500); // 35 EGP per meter of profile

    // Approximate calculations
    const perimeterPerLetterM = (3.5 * letterHeightCm) / 100;
    const totalPerimeterM = Math.round(perimeterPerLetterM * letterCount * 100) / 100;
    const faceAreaPerLetterM2 = 0.65 * Math.pow(letterHeightCm / 100, 2);
    const totalFaceAreaM2 = Math.round(faceAreaPerLetterM2 * letterCount * 100) / 100;

    // Standard sheet 1.22 x 2.44 = 2.977 m2, 70% nesting packing fraction
    const sheetUsableAreaM2 = 2.977 * 0.70;
    const acrylicSheetsRequired = Math.max(1, Math.ceil(totalFaceAreaM2 / sheetUsableAreaM2));
    const forexSheetsRequired = Math.max(1, Math.ceil(totalFaceAreaM2 / sheetUsableAreaM2));

    // LED modules: 1 module every 6 cm of stroke
    const totalModules = Math.max(letterCount * 8, Math.ceil((totalPerimeterM * 100) / 6));
    const totalWatts = Math.round(totalModules * 1.2 * 1.25);
    const powerSuppliesCount = Math.max(1, Math.ceil(totalWatts / 300));

    const returnsCostCents = Math.round(totalPerimeterM * returnStripCostPerMeterCents);
    const adhesivesAndFastenersCents = Number(specs.adhesivesCostCents ?? (letterCount * 1500)); // 15 EGP per letter misc

    const acrylicTotalCents = acrylicSheetsRequired * acrylicUnitCostCents;
    const forexTotalCents = forexSheetsRequired * forexSheetCostCents;
    const ledTotalCents = totalModules * ledModuleCostCents;
    const powerTotalCents = powerSuppliesCount * powerSupplyCostCents;

    materialCostCents = acrylicTotalCents + forexTotalCents + ledTotalCents + powerTotalCents + returnsCostCents + adhesivesAndFastenersCents;

    breakdown.materials.push(
      { name: 'Acrylic Face Sheets', quantity: acrylicSheetsRequired, unit: 'sheet', costCents: acrylicTotalCents },
      { name: 'Forex Backing Sheets', quantity: forexSheetsRequired, unit: 'sheet', costCents: forexTotalCents },
      { name: 'LED Injection Modules 1.2W', quantity: totalModules, unit: 'piece', costCents: ledTotalCents },
      { name: 'IP67 12V Power Supplies', quantity: powerSuppliesCount, unit: 'unit', costCents: powerTotalCents },
      { name: 'Letter Returns / Profiles', quantity: totalPerimeterM, unit: 'linear_m', costCents: returnsCostCents },
      { name: 'Adhesives, Fasteners & Wiring', quantity: letterCount, unit: 'set', costCents: adhesivesAndFastenersCents },
    );

    // Machine & Labor times
    const cncHours = Math.max(1, Math.round(((totalPerimeterM * 0.08) + 0.5) * 10) / 10);
    const cncRateCents = Number(specs.cncHourlyRateCents ?? 20000); // 200 EGP / hr
    machineCostCents = Math.round(cncHours * cncRateCents);
    breakdown.machineHours = cncHours;

    const fabHours = Math.max(2, Math.round(((letterCount * 1.5) + (totalModules * 0.02)) * 10) / 10);
    const laborRateCents = Number(specs.laborHourlyRateCents ?? 10000); // 100 EGP / hr
    laborCostCents = Math.round(fabHours * laborRateCents);
    breakdown.laborHours = fabHours;

    outsourcedCostCents = Number(specs.outsourcedCostCents ?? 0);
    transportCostCents = Number(specs.transportCostCents ?? 40000); // 400 EGP delivery
    installCostCents = Number(specs.installCostCents ?? (letterCount * 5000)); // 50 EGP per letter installation
    overheadCostCents = Number(specs.overheadCostCents ?? Math.round((cncHours + fabHours) * 3000)); // 30 EGP / prod hr
  } else if (productType === 'banner_flex') {
    const widthM = Number(specs.widthM ?? 3);
    const heightM = Number(specs.heightM ?? 1.5);
    const quantity = Number(specs.quantity ?? 1);
    const areaM2 = Math.round(widthM * heightM * quantity * 100) / 100;
    const bannerPerimeterM = 2 * (widthM + heightM) * quantity;

    const bannerMaterialCostCents = Math.round(areaM2 * Number(specs.bannerCostPerM2Cents ?? 15000)); // 150 EGP/m2
    const frameCostCents = Math.round(bannerPerimeterM * Number(specs.frameCostPerMeterCents ?? 8000)); // 80 EGP/m iron tube
    const grommetsCostCents = Math.round((bannerPerimeterM / 0.3) * Number(specs.grommetCostCents ?? 200)); // 2 EGP/grommet

    materialCostCents = bannerMaterialCostCents + frameCostCents + grommetsCostCents;
    breakdown.materials.push(
      { name: 'Flex Banner 510g Print', quantity: areaM2, unit: 'm2', costCents: bannerMaterialCostCents },
      { name: 'Iron Tube Structure', quantity: bannerPerimeterM, unit: 'm', costCents: frameCostCents },
      { name: 'Reinforced Eyelets/Grommets', quantity: Math.round(bannerPerimeterM / 0.3), unit: 'piece', costCents: grommetsCostCents },
    );

    const printHours = Math.max(0.5, Math.round((areaM2 / 10) * 10) / 10);
    machineCostCents = Math.round(printHours * Number(specs.printerHourlyRateCents ?? 25000));
    breakdown.machineHours = printHours;

    const weldLaborHours = Math.max(1, Math.round((bannerPerimeterM * 0.2) * 10) / 10);
    laborCostCents = Math.round(weldLaborHours * Number(specs.laborHourlyRateCents ?? 10000));
    breakdown.laborHours = weldLaborHours;

    transportCostCents = Number(specs.transportCostCents ?? 30000);
    installCostCents = Number(specs.installCostCents ?? 50000);
    overheadCostCents = Number(specs.overheadCostCents ?? 20000);
  } else if (productType === 'cladding_facade') {
    const widthM = Number(specs.widthM ?? 6);
    const heightM = Number(specs.heightM ?? 3);
    const areaM2 = Math.round(widthM * heightM * 100) / 100;

    const panelCostCents = Math.round(areaM2 * 1.15 * Number(specs.claddingCostPerM2Cents ?? 85000)); // 850 EGP/m2
    const steelStructureCents = Math.round(areaM2 * Number(specs.steelStructureCostPerM2Cents ?? 35000));
    const sealantAndAccessoriesCents = Math.round(areaM2 * 10000);

    materialCostCents = panelCostCents + steelStructureCents + sealantAndAccessoriesCents;
    breakdown.materials.push(
      { name: 'Aluminum Composite Cladding Panels', quantity: areaM2 * 1.15, unit: 'm2', costCents: panelCostCents },
      { name: 'Steel Grid Substructure', quantity: areaM2, unit: 'm2', costCents: steelStructureCents },
      { name: 'Fasteners, PU Sealant & Rivets', quantity: areaM2, unit: 'm2_set', costCents: sealantAndAccessoriesCents },
    );

    const cncHours = Math.max(2, Math.round((areaM2 / 4) * 10) / 10);
    machineCostCents = Math.round(cncHours * Number(specs.cncHourlyRateCents ?? 20000));
    breakdown.machineHours = cncHours;

    const installHours = Math.max(8, Math.round((areaM2 * 1.2) * 10) / 10);
    laborCostCents = Math.round(installHours * Number(specs.laborHourlyRateCents ?? 12000));
    breakdown.laborHours = installHours;

    transportCostCents = Number(specs.transportCostCents ?? 60000);
    installCostCents = Number(specs.installCostCents ?? 120000);
    overheadCostCents = Number(specs.overheadCostCents ?? 50000);
  } else if (productType === 'dimension_pricing') {
    const widthMm = specs.widthMm !== undefined && specs.widthMm !== '' && specs.widthMm !== null ? Number(specs.widthMm) : 0;
    const heightMm = specs.heightMm !== undefined && specs.heightMm !== '' && specs.heightMm !== null ? Number(specs.heightMm) : 0;
    const pieceCount = specs.pieceCount !== undefined && specs.pieceCount !== '' && specs.pieceCount !== null
      ? Math.max(1, Number(specs.pieceCount))
      : 1;
    if (!Number.isFinite(widthMm) || widthMm < 0 || !Number.isFinite(heightMm) || heightMm < 0 || !Number.isFinite(pieceCount) || pieceCount <= 0) {
      throw new HttpError(400, 'أبعاد المقاس وعدد القطع يجب أن تكون أرقامًا صالحة.');
    }

    const activeCutPlan = options.cutPlan ?? specs.cutPlan ?? null;
    const cutPlanMaterialId = activeCutPlan?.materialId ? Number(activeCutPlan.materialId) : null;
    const seenMaterialIds = new Set();

    if (activeCutPlan && cutPlanMaterialId) {
      const cutCostCents = nonNegativeInteger(
        Math.round(Number(activeCutPlan.totalMaterialCostCents ?? activeCutPlan.materialCostCents ?? 0)),
        'cutPlan.materialCostCents',
      );
      const cutSheets = Number(activeCutPlan.sheetsRequired ?? activeCutPlan.totalSheets ?? 1);
      const cutMat = options.materialsById
        ? options.materialsById.get(cutPlanMaterialId)
        : database.prepare('SELECT id, code, name, unit, unit_cost_cents FROM materials WHERE id = ?').get(cutPlanMaterialId);
      materialCostCents += cutCostCents;
      seenMaterialIds.add(cutPlanMaterialId);
      breakdown.materials.push({
        materialId: cutPlanMaterialId,
        code: cutMat?.code ?? null,
        name: cutMat?.name ?? activeCutPlan.materialName ?? 'خامة ألواح (معاينة القص)',
        quantity: cutSheets,
        unit: cutMat?.unit ?? 'لوح',
        unitCostCents: cutSheets > 0 ? Math.round(cutCostCents / cutSheets) : cutCostCents,
        costCents: cutCostCents,
        fromCutPlan: true,
      });
    }

    const rawMaterials = Array.isArray(specs.materials) ? specs.materials : [];
    for (const item of rawMaterials) {
      const matId = Number(item?.materialId ?? item?.id);
      if (!Number.isSafeInteger(matId) || matId <= 0) continue;
      if (seenMaterialIds.has(matId)) continue; // Prevent double-counting the same material or cut-plan material
      seenMaterialIds.add(matId);

      const mat = options.materialsById ? options.materialsById.get(matId) : database.prepare(`
        SELECT * FROM materials WHERE id = ? AND deleted_at IS NULL
      `).get(matId);
      if (!mat) throw new HttpError(404, `الخامة رقم ${matId} غير موجودة في كتالوج المخزن.`);

      let sheetWidthMm = Number(mat.width_mm ?? 0);
      let sheetHeightMm = Number(mat.height_mm ?? 0);
      if ((!sheetWidthMm || !sheetHeightMm) && mat.dimensions_json) {
        try {
          const dims = JSON.parse(mat.dimensions_json);
          sheetWidthMm = Number(dims?.widthMm ?? 0);
          sheetHeightMm = Number(dims?.heightMm ?? 0);
        } catch { /* ignore invalid dimensions_json */ }
      }

      const unitKind = normalizeMaterialUnitKind(mat.unit);
      const explicitQty = item?.quantityOverride !== undefined && item?.quantityOverride !== '' && item?.quantityOverride !== null
        ? Number(item.quantityOverride)
        : null;
      if (explicitQty !== null && (!Number.isFinite(explicitQty) || explicitQty < 0)) {
        throw new HttpError(400, `الكمية الصريحة للخامة ${mat.name} غير صالحة.`);
      }

      let quantity = 0;
      if (explicitQty !== null) {
        quantity = Math.round(explicitQty * 1000) / 1000;
      } else if (unitKind === 'area') {
        quantity = Math.round(((widthMm / 1000) * (heightMm / 1000) * pieceCount) * 1000) / 1000;
      } else if (unitKind === 'linear') {
        quantity = Math.round(((widthMm / 1000) * pieceCount) * 1000) / 1000;
      } else if (unitKind === 'sheet') {
        if (sheetWidthMm > 0 && sheetHeightMm > 0 && widthMm > 0 && heightMm > 0) {
          quantity = Math.max(1, Math.ceil((widthMm * heightMm * pieceCount) / (sheetWidthMm * sheetHeightMm)));
        } else {
          quantity = pieceCount;
        }
      } else {
        quantity = pieceCount;
      }

      const unitCostCents = Number(mat.unit_cost_cents ?? 0);
      const lineCostCents = Math.round(quantity * unitCostCents);
      materialCostCents += lineCostCents;
      breakdown.materials.push({
        materialId: Number(mat.id),
        code: mat.code,
        name: mat.name,
        quantity,
        unit: mat.unit,
        unitCostCents,
        costCents: lineCostCents,
      });
    }

    finishingCostCents = Math.max(0, Math.round(Number(specs.finishingCostCents ?? 0)));
    const laborHours = Math.max(0, Number(specs.laborHours ?? 0));
    const laborHourlyRateCents = Math.max(0, Math.round(Number(specs.laborHourlyRateCents ?? 10000)));
    laborCostCents = Math.round(laborHours * laborHourlyRateCents);
    breakdown.laborHours = laborHours;
    breakdown.finishingCostCents = finishingCostCents;

    machineCostCents = Math.max(0, Math.round(Number(specs.machineCostCents ?? 0)));
    outsourcedCostCents = Math.max(0, Math.round(Number(specs.outsourcedCostCents ?? 0)));
    transportCostCents = Math.max(0, Math.round(Number(specs.transportCostCents ?? 0)));
    installCostCents = Math.max(0, Math.round(Number(specs.installCostCents ?? 0)));
    overheadCostCents = Math.max(0, Math.round(Number(specs.overheadCostCents ?? 0)));
  } else {
    // custom_signage: direct inputs
    materialCostCents = Number(specs.materialCostCents ?? 0);
    finishingCostCents = Number(specs.finishingCostCents ?? 0);
    machineCostCents = Number(specs.machineCostCents ?? 0);
    laborCostCents = Number(specs.laborCostCents ?? 0);
    outsourcedCostCents = Number(specs.outsourcedCostCents ?? 0);
    transportCostCents = Number(specs.transportCostCents ?? 0);
    installCostCents = Number(specs.installCostCents ?? 0);
    overheadCostCents = Number(specs.overheadCostCents ?? 0);
  }

  const totalCostCents = materialCostCents + finishingCostCents + machineCostCents + laborCostCents
    + outsourcedCostCents + transportCostCents + installCostCents + overheadCostCents;

  let netSalePriceCents = totalCostCents;
  if (pricingMode === 'cost_only') {
    netSalePriceCents = totalCostCents;
  } else if (pricingMode === 'markup') {
    netSalePriceCents = Math.round(totalCostCents * (1 + margin));
  } else if (pricingMode === 'manual') {
    const manualCents = options.manualNetSalePriceCents ?? specs.manualNetSalePriceCents;
    netSalePriceCents = manualCents !== undefined && manualCents !== null
      ? nonNegativeInteger(manualCents, 'manualNetSalePriceCents')
      : totalCostCents;
  } else {
    netSalePriceCents = totalCostCents > 0 ? Math.round(totalCostCents / (1 - margin)) : 0;
  }

  const rateBps = salesTaxRateBps(options.salesTaxRateBps ?? 0);
  const salesTaxCents = taxForNet(netSalePriceCents, rateBps);
  const grossTotalCents = netSalePriceCents + salesTaxCents;

  const expectedProfitCents = netSalePriceCents - totalCostCents;
  const actualMargin = netSalePriceCents > 0 ? (expectedProfitCents / netSalePriceCents) : 0;
  const marginPercent = netSalePriceCents > 0
    ? Math.round((expectedProfitCents / netSalePriceCents) * 1000) / 10
    : 0;
  const markupPercent = totalCostCents > 0
    ? Math.round((expectedProfitCents / totalCostCents) * 1000) / 10
    : 0;

  return {
    productType,
    pricingMode,
    targetMargin: margin,
    materialCostCents,
    finishingCostCents,
    machineCostCents,
    laborCostCents,
    outsourcedCostCents,
    transportCostCents,
    installCostCents,
    overheadCostCents,
    totalCostCents,
    netSalePriceCents,
    salesTaxRateBps: rateBps,
    salesTaxCents,
    grossTotalCents,
    expectedProfitCents,
    marginPercent,
    markupPercent,
    needsApproval: actualMargin < 0.20,
    breakdown,
  };
}

const CUT_INPUT_KEYS = [
  'catalogSnapshot', 'rateSnapshot', 'taxPolicySnapshot', 'stockSnapshot',
  'itemLines', 'plannedOperations', 'extraCosts', 'profileLines', 'comparison',
  'templateSnapshot', 'operationalReferences',
];

export function pickCutInputs(value) {
  const body = requireObject(value, 'cutPlan');
  const unknown = Object.keys(body).find((key) => !CUT_INPUT_KEYS.includes(key));
  if (unknown) throw new HttpError(400, `Unsupported cut-plan field: ${unknown}.`);
  return Object.fromEntries(CUT_INPUT_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function fingerprint(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

export function collectSourceEntries(stockSnapshot) {
  if (Array.isArray(stockSnapshot)) return stockSnapshot;
  const entries = [];
  for (const key of ['sources', 'sheets', 'remnants', 'profiles']) {
    if (Array.isArray(stockSnapshot?.[key])) entries.push(...stockSnapshot[key]);
  }
  return entries;
}

// What the preview saw: the price and availability of every code it consumed.
export function cutExpectations(inputs) {
  const prices = {};
  const availability = {};
  for (const material of Array.isArray(inputs.catalogSnapshot?.materials) ? inputs.catalogSnapshot.materials : []) {
    if (!material?.code) continue;
    prices[material.code] = Number(material.weightedAverageCostCents ?? material.unitCostCents ?? 0);
  }
  for (const entry of collectSourceEntries(inputs.stockSnapshot)) {
    const code = entry?.code ?? entry?.sku ?? entry?.barcode;
    if (!code) continue;
    const isOffcut = entry.kind === 'remnant' || entry.sourceType === 'remnant';
    if (!isOffcut && entry.unitValueCents !== undefined) prices[code] = Number(entry.unitValueCents);
    const available = entry.availableQuantity ?? entry.quantity ?? entry.stock;
    if (!isOffcut && available !== undefined) availability[code] = Number(available);
  }
  for (const material of Array.isArray(inputs.catalogSnapshot?.materials) ? inputs.catalogSnapshot.materials : []) {
    if (material?.code && availability[material.code] === undefined && material.stock !== undefined) {
      availability[material.code] = Number(material.stock);
    }
  }
  return { prices, availability };
}

function liveMaterialState(database, codes) {
  const state = {};
  const statement = database.prepare(`SELECT code, COALESCE(weighted_average_cost_cents, unit_cost_cents, 0) AS cost_cents,
      stock, COALESCE(reserved_stock, 0) AS reserved_stock
    FROM materials WHERE code = ? AND active = 1 AND deleted_at IS NULL`);
  for (const code of codes) {
    const row = statement.get(code);
    state[code] = row
      ? { priceCents: Number(row.cost_cents), availableQuantity: Number(row.stock) - Number(row.reserved_stock) }
      : null;
  }
  return state;
}

function compareEstimateWithLive(database, payload) {
  const expected = payload.expectations ?? { prices: {}, availability: {} };
  const codes = [...new Set([...Object.keys(expected.prices ?? {}), ...Object.keys(expected.availability ?? {})])].sort();
  const live = liveMaterialState(database, codes);
  return compareCutPlanExpectations(expected, live);
}

export function compareCutPlanExpectations(expected, live) {
  const codes = [...new Set([...Object.keys(expected.prices ?? {}), ...Object.keys(expected.availability ?? {})])].sort();
  const changedPrices = [];
  const changedAvailability = [];
  const missing = [];
  for (const code of codes) {
    const current = live[code];
    if (!current) { missing.push(code); continue; }
    if (expected.prices?.[code] !== undefined && Number(expected.prices[code]) !== current.priceCents) {
      changedPrices.push({ code, expectedCents: Number(expected.prices[code]), actualCents: current.priceCents });
    }
    if (expected.availability?.[code] !== undefined && Number(expected.availability[code]) !== current.availableQuantity) {
      changedAvailability.push({
        code, expectedQuantity: Number(expected.availability[code]), actualQuantity: current.availableQuantity,
      });
    }
  }
  const details = { changedPrices, changedAvailability, missing };
  return { stale: changedPrices.length + changedAvailability.length + missing.length > 0, details };
}

function nextCutSnapshotVersion(database, quotationId) {
  return Number(database.prepare('SELECT COALESCE(MAX(version_number), 0) + 1 AS next FROM quotation_cut_snapshots WHERE quotation_id = ?')
    .get(quotationId).next);
}

/**
 * Freeze the exact preview inputs + resulting plan. When the live catalog or
 * availability no longer matches what the user saw, the caller must refresh or
 * record an explicit override reason; the snapshot still stores both views so a
 * stale estimate remains explainable after the catalog changes.
 */
function saveCutSnapshot(database, { quotationId, kind, inputs, overrideReason = null, actorId, databaseRef = null }) {
  const quotationClientId = database.prepare('SELECT client_id FROM product_quotations WHERE id = ?').get(quotationId)?.client_id ?? null;
  const frozenInputs = completeCutPlanInputs(inputs, database, quotationClientId);
  const plan = frozenInputs.comparison
    ? { ...calculateWorkshopCostComparison(frozenInputs), inputFingerprint: fingerprint(frozenInputs) }
    : calculateCutPlanning(frozenInputs);
  const expectations = cutExpectations(frozenInputs);
  const priceFingerprint = fingerprint(expectations.prices);
  const stockFingerprint = fingerprint(expectations.availability);
  const comparison = compareEstimateWithLive(database, { expectations });
  if (comparison.stale && !overrideReason) {
    throw new HttpError(409, 'The displayed cut estimate no longer matches the live price or availability; refresh the preview.', {
      apiCode: 'QUOTATION_ESTIMATE_STALE',
      details: comparison.details,
    });
  }
  const payload = {
    savedAt: new Date().toISOString(),
    algorithmVersion: plan.algorithmVersion ?? ALGORITHM_VERSION,
    inputFingerprint: plan.inputFingerprint,
    inputs: frozenInputs,
    expectations,
    plan,
  };
  const version = nextCutSnapshotVersion(database, quotationId);
  const inserted = database.prepare(`
    INSERT INTO quotation_cut_snapshots
      (quotation_id, version_number, kind, algorithm_version, input_fingerprint,
       price_fingerprint, stock_fingerprint, stale, stale_details_json, override_reason, payload_json, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    quotationId, version, kind, payload.algorithmVersion, payload.inputFingerprint,
    priceFingerprint, stockFingerprint, comparison.stale ? 1 : 0,
    comparison.stale ? JSON.stringify(comparison.details) : null,
    overrideReason ?? null, JSON.stringify(payload), actorId,
  );
  if (comparison.stale && overrideReason) {
    recordAudit({
      database, actorId, action: 'override_stale_quotation_estimate',
      entityType: 'product_quotation', entityId: quotationId,
      oldValues: { price_fingerprint: priceFingerprint, stock_fingerprint: stockFingerprint },
      newValues: { reason: overrideReason, details: comparison.details },
    });
  }
  return { id: Number(inserted.lastInsertRowid), version, stale: comparison.stale, details: comparison.details, payload };
}

function assertStoredEstimateFresh(database, snapshot, overrideReason) {
  const payload = snapshot.payload ?? JSON.parse(snapshot.payload_json ?? '{}');
  const comparison = compareEstimateWithLive(database, payload);
  if (comparison.stale && !overrideReason) {
    throw new HttpError(409, 'The approved estimate is stale: the catalog price or availability changed after the preview.', {
      apiCode: 'QUOTATION_ESTIMATE_STALE',
      details: comparison.details,
    });
  }
  return comparison;
}

function readCutSnapshots(quotationId, database) {
  return database.prepare(`SELECT id, quotation_id, version_number, kind, algorithm_version,
      input_fingerprint, price_fingerprint, stock_fingerprint, stale, stale_details_json,
      override_reason, payload_json, created_by, created_at
    FROM quotation_cut_snapshots WHERE quotation_id = ? ORDER BY version_number DESC`).all(quotationId).map((row) => ({
    id: row.id,
    quotationId: row.quotation_id,
    versionNumber: row.version_number,
    kind: row.kind,
    algorithmVersion: row.algorithm_version,
    inputFingerprint: row.input_fingerprint,
    priceFingerprint: row.price_fingerprint,
    stockFingerprint: row.stock_fingerprint,
    stale: row.stale === 1,
    staleDetails: row.stale_details_json ? JSON.parse(row.stale_details_json) : null,
    overrideReason: row.override_reason,
    createdAt: row.created_at,
    payload: JSON.parse(row.payload_json),
  }));
}

export function listQuotations(database = db, filters = {}) {
  const conditions = ['q.deleted_at IS NULL'];
  const params = [];
  if (filters.clientId) {
    conditions.push('q.client_id = ?');
    params.push(positiveId(filters.clientId, 'clientId'));
  }
  if (filters.status && QUOTATION_STATUSES.includes(filters.status)) {
    conditions.push('q.status = ?');
    params.push(filters.status);
  }
  return database.prepare(`
    SELECT q.*, c.name AS client_name, c.code AS client_code
    FROM product_quotations q
    JOIN clients c ON c.id = q.client_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY q.created_at DESC, q.id DESC
  `).all(...params).map((row) => ({
    ...row,
    specifications: JSON.parse(row.specifications_json || '{}'),
  }));
}

export function getQuotation(quotationId, database = db) {
  const id = positiveId(quotationId, 'quotationId');
  const quote = database.prepare(`
    SELECT q.*, c.name AS client_name, c.code AS client_code
    FROM product_quotations q
    JOIN clients c ON c.id = q.client_id
    WHERE q.id = ? AND q.deleted_at IS NULL
  `).get(id);
  if (!quote) throw new HttpError(404, 'Product quotation was not found.');

  const snapshots = database.prepare(`
    SELECT id, quotation_id, version_number, snapshot_hash, created_at
    FROM quotation_snapshots WHERE quotation_id = ? ORDER BY version_number DESC
  `).all(id);

  return {
    ...quote,
    specifications: JSON.parse(quote.specifications_json || '{}'),
    snapshots,
    cutSnapshots: readCutSnapshots(id, database),
    documents: readQuotationDocuments(id, database),
  };
}

export function createQuotation(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['clientId', 'title', 'productType', 'specifications', 'targetMargin', 'pricingMode', 'manualNetSalePriceCents', 'salesTaxRateBps', 'cutPlan', 'calculator', 'cutPlanOverrideReason', 'preparationDurationSeconds']);
  const clientId = positiveId(body.clientId, 'clientId');
  const title = requireText(body.title, 'title', { maxLength: 300 });
  const productType = body.productType ?? 'channel_letters';
  const specifications = body.specifications ? requireObject(body.specifications, 'specifications') : {};
  const targetMargin = body.targetMargin !== undefined ? Number(body.targetMargin) : 0.25;
  const pricingMode = body.pricingMode ?? (body.manualNetSalePriceCents !== undefined ? 'manual' : 'margin');
  const preparationDurationSeconds = body.preparationDurationSeconds === undefined
    ? null : nonNegativeInteger(body.preparationDurationSeconds, 'preparationDurationSeconds');
  const cutPlanInputs = body.cutPlan === undefined ? undefined : completeCutPlanInputs(body.cutPlan, database, clientId);

  const estimate = calculateSignageJobEstimate(productType, specifications, targetMargin, {
    database,
    clientId,
    cutPlan: cutPlanInputs,
    calculator: body.calculator,
    pricingMode,
    manualNetSalePriceCents: body.manualNetSalePriceCents,
    salesTaxRateBps: body.salesTaxRateBps,
    requireCostReady: true,
  });
  const hasManualPriceInput = pricingMode === 'manual'
    && body.manualNetSalePriceCents !== undefined
    && body.manualNetSalePriceCents !== null
    && body.manualNetSalePriceCents !== '';
  const netSalePriceCents = hasManualPriceInput
    ? nonNegativeInteger(body.manualNetSalePriceCents, 'manualNetSalePriceCents')
    : estimate.netSalePriceCents;

  const taxRateBps = salesTaxRateBps(body.salesTaxRateBps ?? estimate.salesTaxRateBps);
  const salesTaxCents = taxForNet(netSalePriceCents, taxRateBps);
  const grossTotalCents = netSalePriceCents + salesTaxCents;
  const actualProfitCents = netSalePriceCents - estimate.totalCostCents;
  const actualMargin = netSalePriceCents > 0 ? (actualProfitCents / netSalePriceCents) : 0;
  // If margin < 0.20, quote enters pending_approval gate
  const initialStatus = actualMargin < 0.20 ? 'pending_approval' : 'draft';

  const dbProductType = (productType === 'dimension_pricing' || productType === 'piece_calculator') ? 'custom_signage' : productType;
  const dbTargetMargin = Math.min(0.99, Math.max(0, Number.isFinite(targetMargin) ? targetMargin : 0));
  const resolvedCutPlanInputs = cutPlanInputs ?? (estimate.cutPlan ? completeCutPlanInputs(estimate.cutPlan, database, clientId) : undefined);

  const frozenSpecifications = {
    ...specifications,
    __estimateSnapshot: {
      productType,
      inventoryMode: productType === 'piece_calculator' ? 'catalog_only' : 'tracked',
      productCount: estimate.productCount ?? 1,
      recipe: estimate.recipe ?? null,
      pricingMode: estimate.pricingMode,
      targetMargin: estimate.targetMargin,
      materialCostCents: estimate.materialCostCents,
      referenceMaterialCostCents: estimate.referenceMaterialCostCents ?? estimate.materialCostCents,
      consumablesCostCents: estimate.consumablesCostCents ?? 0,
      finishingCostCents: estimate.finishingCostCents,
      machineCostCents: estimate.machineCostCents,
      powerCostCents: estimate.powerCostCents ?? 0,
      laborCostCents: estimate.laborCostCents,
      laborHours: estimate.laborHours ?? 0,
      outsourcedCostCents: estimate.outsourcedCostCents,
      transportCostCents: estimate.transportCostCents,
      installCostCents: estimate.installCostCents,
      overheadCostCents: estimate.overheadCostCents,
      referenceTotalCostCents: estimate.referenceTotalCostCents ?? estimate.totalCostCents,
      actualTotalCostCents: estimate.actualTotalCostCents ?? estimate.totalCostCents,
      totalCostCents: estimate.totalCostCents,
      offcutSavingsCents: estimate.offcutSavingsCents ?? 0,
      netSalePriceCents,
      salesTaxRateBps: taxRateBps,
      salesTaxCents,
      grossTotalCents,
      expectedProfitCents: actualProfitCents,
      perProduct: estimate.perProduct ?? null,
      lineSources: estimate.lineSources ?? null,
      ratesSnapshot: estimate.ratesSnapshot ?? null,
      breakdown: estimate.breakdown,
    },
  };

  return database.transaction(() => {
    if (!database.prepare('SELECT 1 FROM clients WHERE id = ? AND deleted_at IS NULL').get(clientId)) {
      throw new HttpError(404, 'Active client was not found.');
    }
    const quotationCode = nextQuotationCode(database);
    const result = database.prepare(`
      INSERT INTO product_quotations
        (quotation_code, client_id, title, product_type, specifications_json, target_margin,
         estimated_cost_cents, net_sale_price_cents, tax_cents, sales_tax_rate_bps,
         gross_total_cents, status, created_by, estimate_started_at, inventory_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', ?) END, ?)
    `).run(
      quotationCode,
      clientId,
      title,
      dbProductType,
      JSON.stringify(frozenSpecifications),
      dbTargetMargin,
      estimate.totalCostCents,
      netSalePriceCents,
      salesTaxCents,
      taxRateBps,
      grossTotalCents,
      initialStatus,
      actorId,
      preparationDurationSeconds,
      preparationDurationSeconds === null ? null : `-${preparationDurationSeconds} seconds`,
      productType === 'piece_calculator' ? 'catalog_only' : 'tracked',
    );
    const quotationId = Number(result.lastInsertRowid);
    const hasRecipeCols = database.prepare('PRAGMA table_info(product_quotations)').all().some((col) => col.name === 'recipe_code');
    if (hasRecipeCols && estimate.recipe?.code) {
      database.prepare('UPDATE product_quotations SET recipe_code = ?, recipe_version = ? WHERE id = ?')
        .run(estimate.recipe.code, estimate.recipe.version ?? null, quotationId);
    }
    if (resolvedCutPlanInputs !== undefined) {
      saveCutSnapshot(database, {
        quotationId,
        kind: 'estimate',
        inputs: pickCutInputs(resolvedCutPlanInputs),
        overrideReason: optionalText(body.cutPlanOverrideReason, 'cutPlanOverrideReason', { maxLength: 1000 }),
        actorId,
      });
    }
    recordAudit({
      database,
      actorId,
      action: 'create_quotation',
      entityType: 'product_quotation',
      entityId: quotationId,
      newValues: {
        quotation_code: quotationCode,
        client_id: clientId,
        title,
        product_type: productType,
        estimated_cost_cents: estimate.totalCostCents,
        net_sale_price_cents: netSalePriceCents,
        tax_cents: salesTaxCents,
        sales_tax_rate_bps: taxRateBps,
        gross_total_cents: grossTotalCents,
        status: initialStatus,
      },
    });
    return getQuotation(quotationId, database);
  }).immediate();
}

function nextWorkshopOrderCode(database) {
  const orderCodes = database.prepare("SELECT order_code FROM workshop_orders WHERE order_code GLOB 'MFG-[0-9]*'").all();
  const largest = orderCodes.reduce((maximum, row) => {
    const match = /^MFG-(\d+)$/.exec(row.order_code);
    return match ? Math.max(maximum, Number(match[1])) : maximum;
  }, 1000);
  return `MFG-${String(largest + 1).padStart(4, '0')}`;
}

/**
 * Issue the workshop order and the sales invoice for an approved quotation in
 * the caller's transaction. Retries return the same documents: the unique
 * quotation/order and order/invoice indexes backstop the lookup.
 */
function issueQuotationDocuments(database, quote, { actorId, taxRateBps, machineType, targetDeliveryDate, technicianIds, description }) {
  const existing = readQuotationDocuments(quote.id, database);
  if (existing?.order) return existing;

  const rate = salesTaxRateBps(taxRateBps ?? quote.sales_tax_rate_bps ?? 0);
  const subtotalCents = nonNegativeInteger(quote.net_sale_price_cents, 'net_sale_price_cents');
  const taxCents = taxForNet(subtotalCents, rate);
  const totalCents = subtotalCents + taxCents;
  const orderCode = nextWorkshopOrderCode(database);
  const machine = machineType ?? (quote.product_type === 'channel_letters' ? 'both' : 'cnc_router');
  const deliveryDate = targetDeliveryDate ?? new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  const orderResult = database.prepare(`
    INSERT INTO workshop_orders
      (order_code, client_id, quotation_id, product_name, description, machine_type,
       target_delivery_date, sale_price_cents, status, created_by, production_gate_version,
       production_started_at, billing_mode, inventory_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_production', ?, ?, NULL, 'approval_issue', ?)
  `).run(
    orderCode,
    quote.client_id,
    quote.id,
    quote.title,
    description || `Generated from quotation ${quote.quotation_code}`,
    machine,
    deliveryDate,
    totalCents,
    actorId,
    WORKSHOP_PRODUCTION_GATE_VERSION,
    quote.inventory_mode ?? 'tracked',
  );
  const orderId = Number(orderResult.lastInsertRowid);

  const technicianList = Array.isArray(technicianIds) ? technicianIds : [];
  for (const technicianId of technicianList) {
    // A bad technician id must roll back the order and the invoice together.
    database.prepare('INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES (?, ?)')
      .run(orderId, positiveId(technicianId, 'technicianIds[]'));
  }

  database.prepare(`UPDATE product_quotations
    SET status = 'converted_to_order', sales_tax_rate_bps = ?, tax_cents = ?, gross_total_cents = ?,
      approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, CURRENT_TIMESTAMP),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?`).run(rate, taxCents, totalCents, actorId, quote.id);

  const invoice = createSalesInvoiceForQuotationOrder({
    workshopOrderId: orderId,
    quotationId: quote.id,
    subtotalCents,
    taxCents,
    notes: `Automated invoice for quotation ${quote.quotation_code}`,
    actorId,
  }, database);

  recordAudit({
    database,
    actorId,
    action: 'issue_quotation_documents',
    entityType: 'product_quotation',
    entityId: quote.id,
    newValues: {
      order_id: orderId,
      order_code: orderCode,
      invoice_id: invoice.id,
      invoice_code: invoice.code,
      subtotal_cents: subtotalCents,
      tax_cents: taxCents,
      total_cents: totalCents,
      billing_mode: 'approval_issue',
    },
  });

  return readQuotationDocuments(quote.id, database);
}

function normalizeApprovalArguments(actorIdOrOptions, maybeDatabase) {
  // Existing callers pass (id, actorId) or (id, actorId, database). The R4 cut
  // plan gate needs extra options, so an object is accepted in the same slot.
  if (actorIdOrOptions && typeof actorIdOrOptions === 'object') {
    const options = actorIdOrOptions;
    return {
      actorId: options.actorId ?? null,
      database: options.database ?? maybeDatabase ?? db,
      cutPlan: options.cutPlan,
      overrideReason: options.overrideReason,
      issueDocuments: options.issueDocuments,
      taxRateBps: options.taxRateBps,
      machineType: options.machineType,
      targetDeliveryDate: options.targetDeliveryDate,
      technicianIds: options.technicianIds,
      description: options.description,
    };
  }
  return {
    actorId: actorIdOrOptions ?? null,
    database: maybeDatabase ?? db,
    cutPlan: undefined,
    overrideReason: undefined,
    issueDocuments: undefined,
    taxRateBps: undefined,
    machineType: undefined,
    targetDeliveryDate: undefined,
    technicianIds: undefined,
    description: undefined,
  };
}

export function approveQuotation(quotationId, actorIdOrOptions = null, maybeDatabase = db) {
  const id = positiveId(quotationId, 'quotationId');
  const options = normalizeApprovalArguments(actorIdOrOptions, maybeDatabase);
  const { actorId, database, cutPlan, overrideReason } = options;
  const overrideText = optionalText(overrideReason, 'overrideReason', { maxLength: 1000 });
  const issueMode = options.issueDocuments !== undefined
    ? Boolean(options.issueDocuments)
    : issueDocumentsEnabled(database);
  if (cutPlan !== undefined && (!cutPlan || typeof cutPlan !== 'object' || Array.isArray(cutPlan))) {
    throw new HttpError(400, 'cutPlan must be an object.');
  }

  return database.transaction(() => {
    const quote = getQuotation(id, database);
    if (quote.status === 'converted_to_order') {
      return quote;
    }
    if (quote.status === 'approved') {
      if (!issueMode) return quote;
      // Approved earlier by an older journey: issue the linked documents now.
      if (cutPlan !== undefined) {
        saveCutSnapshot(database, {
          quotationId: id,
          kind: 'approval',
          inputs: pickCutInputs(cutPlan),
          overrideReason: overrideText,
          actorId,
        });
      }
      const documents = issueQuotationDocuments(database, quote, { ...options, actorId });
      return { ...getQuotation(id, database), documents };
    }
    if (quote.status === 'rejected') {
      throw new HttpError(409, 'Cannot approve a rejected quotation.');
    }

    // Freeze/refresh the cut estimate before approval. A supplied plan is saved
    // as the approval snapshot; otherwise the newest stored estimate is re-checked
    // against live price and availability so approval cannot silently use a plan
    // the catalog has already invalidated.
    if (cutPlan !== undefined) {
      saveCutSnapshot(database, {
        quotationId: id,
        kind: 'approval',
        inputs: pickCutInputs(cutPlan),
        overrideReason: overrideText,
        actorId,
      });
    } else {
      const storedEstimate = quote.cutSnapshots?.find((snapshot) => snapshot.kind === 'estimate')
        ?? quote.cutSnapshots?.[0];
      if (storedEstimate) {
        const comparison = assertStoredEstimateFresh(database, storedEstimate, overrideText);
        // An allowed override is frozen as its own approval snapshot, so the
        // reason and the exact stale values survive next to the estimate.
        if (comparison.stale) {
          saveCutSnapshot(database, {
            quotationId: id,
            kind: 'approval',
            inputs: pickCutInputs(storedEstimate.payload.inputs),
            overrideReason: overrideText,
            actorId,
          });
        }
      }
    }

    const payload = JSON.stringify({
      quotationId: quote.id,
      code: quote.quotation_code,
      clientId: quote.client_id,
      title: quote.title,
      productType: quote.product_type,
      specifications: quote.specifications,
      targetMargin: quote.target_margin,
      estimatedCostCents: quote.estimated_cost_cents,
      netSalePriceCents: quote.net_sale_price_cents,
      approvedAt: new Date().toISOString(),
      approvedBy: actorId,
      cutPlanVersion: quote.cutSnapshots?.[0]?.versionNumber ?? null,
    });
    const hash = createHash('sha256').update(payload).digest('hex');

    const nextVersion = (quote.snapshots?.length ?? 0) + 1;
    database.prepare(`
      INSERT INTO quotation_snapshots (quotation_id, version_number, snapshot_payload_json, snapshot_hash)
      VALUES (?, ?, ?, ?)
    `).run(id, nextVersion, payload, hash);

    if (!issueMode) {
      database.prepare(`
        UPDATE product_quotations
        SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(actorId, id);

      recordAudit({
        database,
        actorId,
        action: 'approve_quotation',
        entityType: 'product_quotation',
        entityId: id,
        newValues: { status: 'approved', version: nextVersion, snapshot_hash: hash, stale_override: Boolean(overrideText) },
      });
      return getQuotation(id, database);
    }

    database.prepare(`
      UPDATE product_quotations
      SET approved_by = ?, approved_at = COALESCE(approved_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(actorId, id);
    const documents = issueQuotationDocuments(database, quote, { ...options, actorId });
    recordAudit({
      database,
      actorId,
      action: 'approve_quotation',
      entityType: 'product_quotation',
      entityId: id,
      newValues: {
        status: 'converted_to_order',
        version: nextVersion,
        snapshot_hash: hash,
        stale_override: Boolean(overrideText),
        order_id: documents?.order?.id ?? null,
        invoice_id: documents?.invoice?.id ?? null,
      },
    });
    return { ...getQuotation(id, database), documents };
  }).immediate();
}

export function rejectQuotation(quotationId, { reason = null, actorId = null, database = db } = {}) {
  const id = positiveId(quotationId, 'quotationId');
  const note = optionalText(reason, 'reason', { maxLength: 1000 });
  return database.transaction(() => {
    const quote = getQuotation(id, database);
    if (quote.status === 'rejected') return quote;
    if (quote.status === 'approved' || quote.status === 'converted_to_order') {
      throw new HttpError(409, 'An approved or converted quotation cannot be rejected.');
    }
    database.prepare(`UPDATE product_quotations
      SET status = 'rejected', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(id);
    recordAudit({
      database,
      actorId,
      action: 'reject_quotation',
      entityType: 'product_quotation',
      entityId: id,
      oldValues: { status: quote.status },
      newValues: { status: 'rejected', reason: note },
    });
    return getQuotation(id, database);
  }).immediate();
}

export function convertQuotationToWorkshopOrder(quotationId, input = {}, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, [
    'targetDeliveryDate', 'technicianIds', 'machineType', 'description', 'quotationId', 'quotation_id', 'taxRateBps',
  ]);
  const id = positiveId(quotationId ?? body.quotationId ?? body.quotation_id, 'quotationId');

  // New journey: conversion produces the same order+invoice pair as approval.
  if (issueDocumentsEnabled(database)) {
    const existing = readQuotationDocuments(id, database);
    if (existing?.order) {
      return {
        success: true,
        orderId: existing.order.id,
        id: existing.order.id,
        orderCode: existing.order.order_code,
        invoice: existing.invoice,
        documents: existing,
        alreadyConverted: true,
      };
    }
    const quote = getQuotation(id, database);
    if (quote.status !== 'approved') {
      throw new HttpError(409, 'Only approved quotations can be converted into workshop production orders.');
    }
    const approved = approveQuotation(id, {
      actorId,
      database,
      issueDocuments: true,
      taxRateBps: body.taxRateBps,
      machineType: body.machineType,
      targetDeliveryDate: body.targetDeliveryDate,
      technicianIds: body.technicianIds,
      description: body.description,
    });
    return {
      success: true,
      orderId: approved.documents.order.id,
      id: approved.documents.order.id,
      orderCode: approved.documents.order.order_code,
      quotationCode: approved.quotation_code,
      invoice: approved.documents.invoice,
      documents: approved.documents,
    };
  }

  return database.transaction(() => {
    // Check existing order for idempotency first
    const existing = database.prepare('SELECT id, order_code FROM workshop_orders WHERE quotation_id = ? AND deleted_at IS NULL').get(id);
    if (existing) {
      return { success: true, orderId: existing.id, id: existing.id, orderCode: existing.order_code, alreadyConverted: true };
    }

    const quote = getQuotation(id, database);
    if (quote.status !== 'approved') {
      throw new HttpError(409, 'Only approved quotations can be converted into workshop production orders.');
    }

    // Compute next order code MFG-XXXX
    const orderCodes = database.prepare("SELECT order_code FROM workshop_orders WHERE order_code GLOB 'MFG-[0-9]*'").all();
    const largest = orderCodes.reduce((maximum, row) => {
      const match = /^MFG-(\d+)$/.exec(row.order_code);
      return match ? Math.max(maximum, Number(match[1])) : maximum;
    }, 1000);
    const orderCode = `MFG-${String(largest + 1).padStart(4, '0')}`;

    const machineType = body.machineType ?? (quote.product_type === 'channel_letters' ? 'both' : 'cnc_router');
    const targetDeliveryDate = body.targetDeliveryDate ?? new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const technicianIds = Array.isArray(body.technicianIds) ? body.technicianIds : [];

    const result = database.prepare(`
      INSERT INTO workshop_orders
        (order_code, client_id, quotation_id, product_name, description, machine_type,
         target_delivery_date, sale_price_cents, status, created_by, production_gate_version, production_started_at,
         inventory_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'in_production', ?, ?, NULL, ?)
    `).run(
      orderCode,
      quote.client_id,
      quote.id,
      quote.title,
      body.description || `Generated from quotation ${quote.quotation_code}`,
      machineType,
      targetDeliveryDate,
      quote.net_sale_price_cents,
      actorId,
      WORKSHOP_PRODUCTION_GATE_VERSION,
      quote.inventory_mode ?? 'tracked',
    );
    const orderId = Number(result.lastInsertRowid);

    // Assign technicians
    if (technicianIds.length > 0) {
      const assign = database.prepare('INSERT INTO workshop_order_technicians (order_id, employee_id) VALUES (?, ?)');
      for (const techId of technicianIds) assign.run(orderId, techId);
    }

    // Mark quotation converted
    database.prepare("UPDATE product_quotations SET status = 'converted_to_order', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);

    recordAudit({
      database,
      actorId,
      action: 'convert_quotation_to_order',
      entityType: 'workshop_order',
      entityId: orderId,
      newValues: { order_code: orderCode, quotation_id: id, sale_price_cents: quote.net_sale_price_cents },
    });

    return {
      success: true,
      orderId,
      id: orderId,
      orderCode,
      quotationCode: quote.quotation_code,
    };
  }).immediate();
}

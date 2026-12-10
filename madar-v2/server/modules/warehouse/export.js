import * as XLSX from 'xlsx';
import { listMaterials, listOffcuts } from './service.js';

export function buildWarehouseWorkbook(database, preloaded = null) {
  const workbook = XLSX.utils.book_new();
  const sourceMaterials = preloaded?.materials ?? listMaterials(database);
  const materials = sourceMaterials.map((item) => ({
    'كود الصنف': item.code,
    'المجموعة': item.catalog_name ?? item.name,
    'الفئة': item.catalog_category ?? item.family ?? '',
    'الدرجة': item.grade_label ?? '',
    'المواصفات': item.specification ?? '',
    'وحدة المخزون': item.unit,
    'وحدة الأبعاد': item.dimension_unit ?? '',
    'الطول (مم)': item.dimensions?.heightMm ?? '',
    'العرض (مم)': item.dimensions?.widthMm ?? '',
    'السمك (ميكرون)': item.dimensions?.thicknessMicrons ?? '',
    'اللون': item.color ?? '',
    'التشطيب': item.finish ?? '',
    'خصائص الفئة': (item.custom_field_definitions ?? [])
      .filter((field) => Object.hasOwn(item.custom_attributes ?? {}, field.key))
      .map((field) => `${field.label}: ${item.custom_attributes[field.key]}${field.unit ? ` ${field.unit}` : ''}`)
      .join(' | '),
    'الرصيد الرئيسي': item.stock,
    'حد إعادة الطلب': item.min_stock,
    'تكلفة الوحدة (قرش)': item.unit_cost_cents,
    'أسعار مرجعية': (item.catalog_reference_prices ?? []).map((price) =>
      `${price.grade_label} · ${price.list_key}: ${price.price_cents} قرش/${price.price_unit} · ${price.effective_date}`
    ).join(' | '),
    'نشط': item.active ? 'نعم' : 'لا',
  }));
  const offcuts = listOffcuts('all', database).map((item) => ({
    'كود الصنف': item.material_code ?? '',
    'اسم الباقي': item.name,
    'الأبعاد': item.dimensions,
    'الكمية': item.quantity,
    'الوحدة': item.unit,
    'تكلفة الوحدة (قرش)': item.unit_cost_cents,
    'الحالة': item.status,
    'أمر التصنيع': item.origin_workshop_order_code ?? '',
    'ملاحظات': item.notes ?? '',
  }));
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(materials), 'المخزون الرئيسي');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(offcuts), 'البواقي');
  return XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
}

import { DomainError } from '../core/api-errors.mjs';
import { calculateWorkshopPrice } from './pricing-calculator.mjs';
import { estimatePackagingCost } from './packaging-calculator.mjs';
import { previewQuoteReferenceChanges, saveWorkshopQuotePricing } from './quote-pricing-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_APPS = new Set(['web', 'windows', 'admin-android']);

export function calculateWorkshopPriceForAdmin(principal, input) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('finance.manage')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'حاسبة تسعير الورشة متاحة للأدمن المعتمد فقط.');
  }
  return calculateWorkshopPrice(input);
}

export function estimatePackagingForAdmin(principal, input) {
  if (!principal || principal.role !== 'admin' || !ADMIN_APPS.has(principal.appCode)
      || (principal.appCode === 'admin-android' && principal.online !== true)
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('finance.manage')
      || !UUID_RE.test(principal.userId ?? '') || !UUID_RE.test(principal.deviceId ?? '')) {
    throw new DomainError('FORBIDDEN', 403, 'حاسبة التغليف متاحة للأدمن المعتمد فقط.');
  }
  return estimatePackagingCost(input);
}

export function saveWorkshopQuotePricingForAdmin(db, principal, input) {
  return saveWorkshopQuotePricing(db, principal, input);
}

export function previewQuoteReferenceChangesForAdmin(db, principal, quotationId) {
  return previewQuoteReferenceChanges(db, principal, quotationId);
}

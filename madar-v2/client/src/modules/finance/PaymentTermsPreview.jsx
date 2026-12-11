import { useState } from 'react';
import { formatMoney } from '../../lib/format.js';

// Adapted from Webkul's PaymentDueTerm::getDueDate and PaymentDueTermSeeder,
// Aureus ERP 37f02b974eda9033d02eda6c63ccb1a96f147caf. See public/licenses/aureus-payment-terms.txt.
const terms = [
  ...[0, 15, 21, 30, 45].map(days => ({
    label: days ? `بعد ${days} يومًا` : 'فوري', lines: [{ days, percent: 100 }],
  })),
  { label: 'نهاية الشهر التالي', lines: [{ nextMonthEnd: true, days: 0, percent: 100 }] },
  { label: 'بعد نهاية الشهر التالي بعشرة أيام', lines: [{ nextMonthEnd: true, days: 10, percent: 100 }] },
  { label: '٣٠٪ الآن والباقي بعد ٦٠ يومًا', lines: [{ days: 0, percent: 30 }, { days: 60, percent: 70 }] },
];

function dueDate(date, line) {
  const result = new Date(date + 'T00:00:00Z');
  if (line.nextMonthEnd) result.setUTCMonth(result.getUTCMonth() + 2, 0);
  result.setUTCDate(result.getUTCDate() + line.days);
  return result.toLocaleDateString('ar-EG-u-nu-latn', { timeZone: 'UTC' });
}

export default function PaymentTermsPreview({ invoice }) {
  const [index, setIndex] = useState(0);
  const date = String(invoice.created_at || '').slice(0, 10);
  const total = Number(invoice.total_cents);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || !Number.isSafeInteger(total) || total < 0) return null;
  const lines = terms[index].lines;
  const first = Math.round(total * lines[0].percent / 100);
  return <details>
    <summary>معاينة شروط السداد على إجمالي الفاتورة</summary>
    <label>الشرط المقترح <select value={index} onChange={event => setIndex(Number(event.target.value))}>
      {terms.map((term, i) => <option key={term.label} value={i}>{term.label}</option>)}
    </select></label>
    <ul>{lines.map((line, i) => <li key={line.days}>{dueDate(date, line)} — {formatMoney(i === 0 ? first : total - first)}</li>)}</ul>
  </details>;
}

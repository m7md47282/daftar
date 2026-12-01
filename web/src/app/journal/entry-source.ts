import { DOC_KIND } from '../purchasing/common';
import { docUrl } from '../core/urls';

// What the journal screen says about an entry's source (review 2026-10-22 R06): the operation that owns it, read by the
// server from its document (never assumed to be an invoice), a link to it, and how it is corrected there. A posted
// entry is never reversed on its own when a sub-ledger, quantity or allocation depends on it.
export type SourceView = { label: string; url: string | null; party: string | null; shipment: { label: string; url: string } | null; fix: string; fixUrl: string | null };

export const SALES_KIND: Record<string, string> = {
  invoice: 'فاتورة مبيعات', sale: 'فاتورة مبيعات', credit_note: 'إشعار دائن لعميل', debit_note: 'إشعار مدين لعميل', dispatch: 'صرف بضاعة لعميل',
  dispatch_return: 'إرجاع صرف غير مسلّم', delivery: 'تسليم', allocation: 'تخصيص حق عميل', refund: 'رد مبلغ لعميل', receipt_reversal: 'عكس قبض',
  return: 'مرتجع مبيعات', commission: 'استحقاق عمولة', commission_payment: 'صرف عمولة', sample: 'عينة أو هدية', ecl: 'مخصص خسائر ائتمانية',
  writeoff: 'شطب دين', writeoff_recovery: 'استرداد دين مشطوب', advance: 'دفعة مقدمة من عميل', apply: 'تطبيق مقدم عميل', collection: 'قبض من عميل',
  confirm: 'تأكيد دفع إلكتروني', settlement: 'تسوية مزود دفع', card_settlement: 'تسوية تحصيل مزود الدفع', custody_deposit: 'إيداع عهدة مندوب',
  custody_transfer: 'نقل عهدة بين مندوبين',
};
const OLD_KIND: Record<string, string> = { sale: 'فاتورة مبيعات', sale_return: 'مرتجع مبيعات', purchase: 'فاتورة مشتريات', purchase_return: 'مرتجع مشتريات', receipt: 'سند قبض', payment: 'سند صرف' };

export function sourceView(src: any): SourceView | null {
  if (!src) return null;
  if (src.family === 'purchasing') {
    const doc = `/purchases/invoices/${src.id}`;
    const ship = src.shipment_id ? (tab: string) => `/purchases/shipments/${src.shipment_id}?tab=${tab}` : null;
    const vouchers = src.party_id ? `/purchases/vouchers?party=${src.party_id}` : '/purchases/vouchers';
    const name = `${DOC_KIND[src.kind] ?? src.kind} ${src.number}`;
    const label = src.role === 'late' ? `تكلفة لاحقة من ${name}` : src.role === 'note' ? `أثر تكلفة ${name}` : name;
    const fixes: Record<string, [string, string | null]> = {
      invoice: ['يُصحّح من الفاتورة: عكسها قبل أي سداد أو استلام، وبعدهما بإشعار مورد أو مرتجع عليها', doc],
      payment: ['سداد: يُصحّح من سندات الموردين بمستند مقابل؛ لا يُعكس القيد منفردًا', vouchers],
      advance: ['مقدم مورد: يُصحّح من مستنده — استرداد أو تخصيص من سندات الموردين؛ ليس بمرتجع بضاعة', vouchers],
      supplier_advance: ['مقدم مورد: يُصحّح من مستنده — استرداد أو تخصيص من سندات الموردين؛ ليس بمرتجع بضاعة', vouchers],
      advance_cancel: ['استرداد مقدم: يُصحّح من سندات الموردين بمستند مؤيد؛ لا يُعكس القيد منفردًا', vouchers],
      apply_advance: ['تخصيص مالي: يُعكس من مستند التخصيص فيعيد المقدم والذمة فقط، دون نقد أو كمية أو ضريبة', doc],
      offset: ['مقاصة: تُعكس من مستندها فتعيد الحق والذمة فقط', doc],
      receipt: ['استلام: يُصحّح بمساره المادي من الشحنة — نقص أو تعديل كمية أو مرتجع مورد', ship?.('variances') ?? doc],
      grni_receipt: ['استلام قبل الفاتورة: يُصحّح بمطابقته مع الفاتورة أو بمساره المادي من الشحنة', ship?.('receipts') ?? doc],
      cash_cost: ['تكلفة شحنة مدفوعة: تُصحّح من مصدر التكلفة على الشحنة بمستند مقابل', ship?.('documents') ?? doc],
      customs: ['بيان جمركي: يُصحّح من مستند البيان على الشحنة', ship?.('documents') ?? doc],
      supplier_credit_note: ['إشعار: يُصحّح بإشعار مقابل على الفاتورة نفسها', doc],
      supplier_debit_note: ['إشعار: يُصحّح بإشعار مقابل على الفاتورة نفسها', doc],
      supplier_return: ['مرتجع: يُصحّح بمستند مقابل من مرتجعات المشتريات', doc],
      reallocation: ['فرق إعادة توزيع: يُصحّح باعتماد توزيع جديد للشحنة', ship?.('allocation') ?? doc],
      reversal: ['قيد عكس: لا يُعكس مرة ثانية؛ أعد إنشاء المستند الأصلي إن لزم', doc],
    };
    const [fix, fixUrl] = fixes[src.kind] ?? ['يُصحّح من مستنده؛ لا يُعكس القيد منفردًا', doc];
    return { label, url: doc, party: src.party_name, shipment: ship ? { label: `الشحنة ${src.shipment_number}`, url: ship('main') } : null,
      fix: src.reversed ? 'المستند معكوس؛ راجع قيد العكس' : fix, fixUrl };
  }
  if (src.family === 'sales') {
    // every sales document opens by its own id (B17): an invoice on its card, any other on the document view
    const url = ['invoice', 'sale'].includes(src.kind) ? `/sales/invoices/${src.id}` : `/sales/docs/${src.id}`;
    const fix = ['invoice', 'sale'].includes(src.kind) ? 'يُصحّح بإشعار أو مرتجع على الفاتورة'
      : src.kind === 'collection' ? 'قبض: يُصحّح بعكس القبض من سندات العملاء' : 'يُصحّح من مستنده في المبيعات؛ لا يُعكس القيد منفردًا';
    return { label: `${SALES_KIND[src.kind] ?? src.kind} ${src.number}`, url, party: src.party_name, shipment: null, fix,
      fixUrl: url };
  }
  const url = docUrl(src.kind, src.number);
  if (src.family === 'voucher') return { label: `${OLD_KIND[src.kind] ?? src.kind} ${src.number}`, url, party: null, shipment: null,
    fix: src.reversed ? 'السند ملغى' : 'يُصحّح بإلغاء السند', fixUrl: url };
  return { label: `${OLD_KIND[src.kind] ?? src.kind} ${src.number}`, url, party: src.party_name, shipment: null,
    fix: src.kind === 'sale' || src.kind === 'purchase' ? 'يُصحّح بمرتجع على الفاتورة' : 'يُصحّح من مستنده', fixUrl: url };
}

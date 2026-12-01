import { FEATURES } from '../core/features';
import { BILL, DISPATCH, EXEC, ORDER_STATE, PATH, QUOTE_STATE, RES_STATE, type Col, type Filter } from './common';
import { INVOICE_ACTIONS, invoiceQuick, invoiceRowUrl } from './invoices';
import { QUOTE_ACTIONS } from './quote-card';
import { fmt } from './common';

// The list screens of sales (handoff 2026-10-21): each is the shared <sales-list> with its own server filters, columns and
// links. A row opens its document by identity, never the first loaded row.
const text = (key: string, label: string): Filter => ({ key, label, type: 'text' });
const customer: Filter = { key: 'party_id', label: 'العميل', type: 'customer' };
const from: Filter = { key: 'from', label: 'من', type: 'date' };
const to: Filter = { key: 'to', label: 'إلى', type: 'date' };
const opts = (m: Record<string, string>) => Object.entries(m) as [string, string][];

export const CUSTOMERS = {
  title: 'العملاء', url: '/sales/customers', intro: 'بطاقة واحدة للعميل في المنشأة؛ الرصيد من المستندات لا من البطاقة. حفظ البطاقة لا يرحل شيئًا.',
  actions: [{ label: 'إنشاء بطاقة عميل', url: '/sales/customers/new' }],
  filters: [text('q', 'الرمز أو الاسم أو الهوية أو الجوال'), { key: 'status', label: 'الحالة', type: 'select', options: [['active', 'نشط'], ['stopped', 'موقوف']] },
    { key: 'ready', label: 'جاهزية الفوترة', type: 'select', options: [['1', 'جاهز'], ['0', 'ناقص']] }, text('category', 'التصنيف')] as Filter[],
  cols: [{ key: 'reference', label: 'الرمز', link: (r: any) => `/sales/customers/${r.id}` }, { key: 'name', label: 'الاسم', link: (r: any) => `/sales/customers/${r.id}` },
    { key: 'entity', label: 'الصفة' }, { key: 'phone', label: 'الجوال' }, { key: 'branches', label: 'الفروع' }, { key: 'currency', label: 'العملة' },
    { key: 'terms_days', label: 'أيام السداد' }, { key: 'credit_limit', label: 'حد الائتمان', kind: 'money' }, { key: 'balance', label: 'الرصيد', kind: 'money' },
    { key: 'readiness', label: 'جاهزية الفوترة', kind: 'chip', map: { ready: 'جاهز', gaps: 'ناقص' }, ok: ['ready'], bad: ['gaps'] },
    { key: 'status', label: 'الحالة', kind: 'chip', map: { active: 'نشط', stopped: 'موقوف' }, ok: ['active'], bad: ['stopped'] }] as Col[],
};

export const PRICE_LISTS = {
  title: 'قوائم الأسعار والخصومات', url: '/sales/price-lists', intro: 'القائمة بإصدار وسريان ونطاق؛ تعديل المعتمد بإصدار جديد. الاقتراح لا يغير سعر بطاقة أو مستند سابق.',
  actions: [{ label: 'إنشاء قائمة أسعار', url: '/sales/price-lists/new' }],
  filters: [text('q', 'الرمز أو الاسم'), { key: 'status', label: 'الحالة', type: 'select', options: [['draft', 'مسودة'], ['approved', 'معتمد'], ['stopped', 'موقوف'], ['superseded', 'إصدار سابق']] },
    { key: 'scope', label: 'النطاق', type: 'select', options: [['general', 'عام'], ['group', 'مجموعة'], ['customer', 'عميل']] }] as Filter[],
  cols: [{ key: 'code', label: 'الرمز', link: (r: any) => `/sales/price-lists/${r.id}` }, { key: 'name', label: 'الاسم' }, { key: 'version', label: 'الإصدار' },
    { key: 'status', label: 'الحالة', kind: 'chip', map: { draft: 'مسودة', approved: 'معتمد', stopped: 'موقوف', superseded: 'إصدار سابق' }, ok: ['approved'] },
    { key: 'scope', label: 'النطاق', kind: 'chip', map: { general: 'عام', group: 'مجموعة', customer: 'عميل' } }, { key: 'party_name', label: 'العميل' }, { key: 'currency', label: 'العملة' },
    { key: 'valid_from', label: 'من', kind: 'date' }, { key: 'valid_to', label: 'إلى', kind: 'date' }, { key: 'lines', label: 'البنود' }] as Col[],
};

export const QUOTES = {
  title: 'عروض الأسعار', url: '/sales/quotes', intro: 'عرض السعر ليس فاتورة ضريبية ولا ينشئ قيدًا أو ذمة أو حجزًا.',
  actions: [{ label: 'إنشاء عرض سعر', url: '/sales/quotes/new' }],
  filters: [text('q', 'الرقم أو العميل'), customer, { key: 'status', label: 'الحالة', type: 'select', options: opts(QUOTE_STATE) }, from, to] as Filter[],
  cols: [{ key: 'reference', label: 'العرض', link: (r: any) => `/sales/quotes/${r.id}` }, { key: 'version', label: 'الإصدار' }, { key: 'date', label: 'التاريخ', kind: 'date' },
    { key: 'valid_until', label: 'صالح حتى', kind: 'date' }, { key: 'party_name', label: 'العميل' }, { key: 'rep_name', label: 'المندوب' },
    { key: 'state', label: 'الحالة', kind: 'chip', map: QUOTE_STATE, ok: ['accepted'], bad: ['rejected', 'expired'], info: ['submitted'] }, { key: 'total', label: 'الإجمالي', kind: 'money' }, { key: 'currency', label: 'العملة' },
    { key: 'invoice_numbers', label: 'فواتير المبيعات', link: (r: any) => (r.invoices?.length ? `/sales/invoices/${r.invoices[r.invoices.length - 1].id}` : null) }] as Col[],
  rowActions: QUOTE_ACTIONS, quickAction: (r: any) => (['saved', 'submitted', 'accepted'].includes(r.state) && r.party_id ? 'invoice' : 'view'), exportName: 'عروض-الأسعار',
};

export const ORDERS = {
  title: 'طلبات وأوامر البيع', url: '/sales/orders', intro: 'حالات الاعتماد والائتمان والتنفيذ والفوترة منفصلة؛ حفظ الأمر واعتماده لا يرحلان قيدًا.',
  actions: [{ label: 'إنشاء أمر بيع', url: '/sales/orders/new' }, { label: 'الاعتمادات والاستثناءات', url: '/sales/approvals', icon: 'clipboard-check' }],
  filters: [text('q', 'الرقم أو العميل'), customer, { key: 'status', label: 'الاعتماد', type: 'select', options: opts(ORDER_STATE) },
    { key: 'execution', label: 'التنفيذ', type: 'select', options: [['none', 'غير منفذ'], ['reserved', 'محجوز'], ['partial', 'جزئي'], ['done', 'منفذ']] },
    { key: 'billing', label: 'الفوترة', type: 'select', options: opts(BILL) }, from, to] as Filter[],
  cols: [{ key: 'reference', label: 'الأمر', link: (r: any) => `/sales/orders/${r.id}` }, { key: 'revision', label: 'الإصدار' }, { key: 'date', label: 'التاريخ', kind: 'date' },
    { key: 'party_name', label: 'العميل' }, { key: 'status', label: 'الاعتماد', kind: 'chip', map: ORDER_STATE, ok: ['approved'], bad: ['rejected'] },
    { key: 'credit_status', label: 'الائتمان', kind: 'chip', map: { accepted: 'مقبول', warning: 'تحذير', blocked: 'موقوف', override: 'تجاوز مخول' }, bad: ['blocked'] },
    { key: 'execution', label: 'التنفيذ', kind: 'chip', map: EXEC }, { key: 'billing', label: 'الفوترة', kind: 'chip', map: BILL, ok: ['billed'] }, { key: 'total', label: 'الإجمالي', kind: 'money' }] as Col[],
};

export const RESERVATIONS = {
  title: 'حجز وتجهيز اللفات', url: '/sales/reservations', intro: 'الحجز ينقص الحر للغير فقط؛ لا قيد ولا حركة كمية. الصرف من الحجز يحوله إلى مستخدم.',
  actions: [{ label: 'إنشاء حجز لفات', url: '/sales/reservations/new' }],
  filters: [text('q', 'رقم/عميل/أمر/صنف/باركود'), customer, { key: 'status', label: 'الحالة', type: 'select', options: opts(RES_STATE) }] as Filter[],
  cols: [{ key: 'reference', label: 'الحجز', link: (r: any) => `/sales/reservations/${r.id}` }, { key: 'date', label: 'التاريخ', kind: 'date' }, { key: 'party_name', label: 'العميل' },
    { key: 'order_reference', label: 'الأمر', link: (r: any) => (r.order_id ? `/sales/orders/${r.order_id}` : null) }, { key: 'item_code', label: 'الصنف' }, { key: 'warehouse_name', label: 'المستودع' },
    { key: 'metres', label: 'الأصل م', kind: 'qty' }, { key: 'used', label: 'المستخدم', kind: 'qty' }, { key: 'released', label: 'المحرر', kind: 'qty' }, { key: 'remaining', label: 'المتبقي', kind: 'qty' },
    { key: 'expires', label: 'الانتهاء', kind: 'date' }, { key: 'status', label: 'الحالة', kind: 'chip', map: RES_STATE, ok: ['active'], bad: ['expired'] }] as Col[],
};

export const DISPATCHES = {
  title: 'صرف وإرسال البضاعة', url: '/sales/dispatches', intro: 'الصرف إلى ناقل يبقي البضاعة مملوكة للمنشأة في موقع «بالطريق»؛ لا مبيعات أو تكلفة مباع منه.',
  actions: [{ label: 'إنشاء سند صرف من الأمر', url: '/sales-orders' }],
  filters: [text('q', 'رقم/عميل/أمر/إرسالية/ناقل'), customer, { key: 'status', label: 'الحالة', type: 'select', options: [['in_transit', 'بالطريق'], ['partial', 'تسليم جزئي'], ['closed', 'مغلق']] }, from, to] as Filter[],
  cols: [{ key: 'reference', label: 'السند', link: (r: any) => `/sales/dispatch/${r.id}` }, { key: 'date', label: 'التاريخ', kind: 'date' }, { key: 'party_name', label: 'العميل' },
    { key: 'order_reference', label: 'الأمر' }, { key: 'invoice_number', label: 'الفاتورة' }, { key: 'carrier', label: 'الناقل' }, { key: 'waybill', label: 'الإرسالية' },
    { key: 'sent', label: 'المرسل', kind: 'qty' }, { key: 'delivered', label: 'المسلم', kind: 'qty' }, { key: 'returned', label: 'المعاد', kind: 'qty' }, { key: 'open', label: 'المفتوح', kind: 'qty' },
    { key: 'status', label: 'الحالة', kind: 'chip', map: DISPATCH, ok: ['closed'] }] as Col[],
};

export const DELIVERIES = {
  title: 'التسليم وإثبات الاستلام', url: '/sales/deliveries', intro: (FEATURES.control ? 'كل دفعة تسليم بهويتها ودليل السيطرة وتاريخها؛ تخرج من المخزون المملوك مرة واحدة وتفوتر مرة واحدة.' : 'كل دفعة تسليم بهويتها وإثبات استلامها وتاريخها؛ تخرج من المخزون مرة واحدة وتفوتر مرة واحدة.'),
  actions: [{ label: 'إنشاء دفعة تسليم من سند صرف', url: '/sales-dispatch' }],
  filters: [text('q', 'رقم الدفعة/السند/العميل/المرجع'), customer, { key: 'billing', label: 'الفوترة', type: 'select', options: [['unbilled', 'غير مفوترة'], ['billed', 'مفوترة']] }] as Filter[],
  cols: [{ key: 'reference', label: 'الدفعة', link: (r: any) => `/sales/deliveries/${r.id}` }, { key: 'date', label: FEATURES.control ? 'تاريخ السيطرة' : 'تاريخ التسليم', kind: 'date' }, { key: 'party_name', label: 'العميل' },
    { key: 'dispatch_reference', label: 'السند', link: (r: any) => `/sales/dispatch/${r.dispatch_id}` }, { key: 'evidence_ref', label: 'الإثبات' }, { key: 'metres', label: 'الأمتار', kind: 'qty' },
    { key: 'gross', label: 'المقابل', kind: 'money' }, { key: 'invoice_number', label: 'الفاتورة', link: (r: any) => (r.invoice_document_id ? `/sales/invoices/${r.invoice_document_id}` : null) },
    { key: 'billing', label: 'الفوترة', kind: 'chip', map: { unbilled: 'غير مفوترة', billed: 'مفوترة' }, ok: ['billed'] }] as Col[],
};

// the payment state, said plainly, with what was paid or when it fell due under it
const PAY: Record<string, string> = { open: 'غير مدفوعة', partial: 'مدفوعة جزئيًا', overdue: 'متأخرة السداد', paid: 'مدفوعة', cancelled: 'محذوفة' };
const PAY_ICON: Record<string, string> = { open: 'circle-dashed', partial: 'clock', overdue: 'alert', paid: 'circle-check', cancelled: 'ban' };
const paySub = (r: any) =>
  r.status === 'partial' ? `دُفع ${fmt(r.paid_amount)} من ${fmt(r.gross)}`
  : r.status === 'overdue' ? `استحقت ${r.due_date}${Number(r.paid_amount) > 0 ? ` · دُفع ${fmt(r.paid_amount)}` : ''}`
  : r.status === 'open' && r.due_date ? `تستحق ${r.due_date}`
  : r.status === 'cancelled' && r.cancel_reason ? r.cancel_reason
  : null;
const TAX: Record<string, string> = { internal: 'لم ترسل بعد', not_submitted: 'لم ترسل', pending_clearance: 'بانتظار التخليص', cleared: 'مخلصة', reported: 'مبلغ عنها',
  rejected: 'مرفوضة', unknown: 'غير محسومة', cancelled: 'ملغاة' };

export const INVOICES = {
  title: 'فواتير المبيعات', url: '/sales/invoices', intro: 'مسار الفاتورة: مع التسليم أو قبله أو عن تسليم سابق. حالة السداد مستقلة عن حالة الإرسال للهيئة. القائمة ⋯ في كل صف: سداد، عرض، PDF، طباعة، تصدير، نسخ، حذف.',
  actions: [{ label: 'إنشاء فاتورة مبيعات', url: '/sales/invoices/new' }, { label: 'شاشة الفواتير السابقة', url: '/sales/invoice', icon: 'file-text' }],
  filters: [text('q', 'الرقم أو العميل أو مرجعه'), customer, { key: 'path', label: 'المسار', type: 'select', options: opts(PATH) },
    { key: 'status', label: 'الحالة', type: 'select', options: [['open', 'كل غير المدفوعة'], ['overdue', 'متأخرة'], ['partial', 'مدفوعة جزئيًا'], ['paid', 'مدفوعة'], ['cancelled', 'محذوفة']] }, from, to] as Filter[],
  rowActions: INVOICE_ACTIONS, quickAction: invoiceQuick, rowMuted: (r: any) => r.status === 'cancelled', exportName: 'فواتير-المبيعات',
  cols: [{ key: 'number', label: 'الرقم', link: invoiceRowUrl }, { key: 'date', label: 'التاريخ', kind: 'date' }, { key: 'party_name', label: 'العميل' },
    { key: 'status', label: 'الحالة', kind: 'chip', map: PAY, icon: PAY_ICON, ok: ['paid'], warn: ['partial'], bad: ['overdue'], info: ['open'], muted: ['cancelled'], sub: paySub },
    { key: 'path', label: 'المسار', kind: 'chip', map: { ...PATH, before: 'قبل التسليم', after: 'عن تسليم سابق' } }, { key: 'invoice_type', label: 'النوع', kind: 'chip', map: { standard: 'عادية', simplified: 'مبسطة' } },
    { key: 'net', label: 'الصافي', kind: 'money' }, { key: 'vat', label: 'الضريبة', kind: 'money' }, { key: 'gross', label: 'الإجمالي', kind: 'money' }, { key: 'remaining', label: 'المتبقي', kind: 'money' },
    { key: 'due_date', label: 'الاستحقاق', kind: 'date' },
    { key: 'tax_status', label: 'الهيئة (زاتكا)', kind: 'chip', map: TAX, ok: ['cleared', 'reported'], bad: ['rejected'], warn: ['pending_clearance', 'unknown'], muted: ['cancelled'] }, { key: 'source', label: 'المصدر', kind: 'chip', map: { engine: 'المحرك', legacy: 'سابقة' } }] as Col[],
};

export const RETURNS = {
  title: 'مرتجعات المبيعات', url: '/sales/returns', intro: 'استلام المرتجع يعيد الطول بتكلفة أصله؛ لا يعدل المبلغ المستحق حتى إصدار الإشعار المالي.',
  actions: [{ label: 'إنشاء مرتجع', url: '/sales/returns/new' }, { label: 'المرتجعات السابقة', url: '/sales/return', icon: 'undo' }],
  filters: [text('q', 'الرقم أو العميل'), customer] as Filter[],
  cols: [{ key: 'reference', label: 'المرتجع', link: (r: any) => `/sales/returns/${r.id}` }, { key: 'date', label: 'التاريخ', kind: 'date' }, { key: 'party_name', label: 'العميل' },
    { key: 'invoice_number', label: 'الفاتورة' }, { key: 'metres', label: 'الأمتار', kind: 'qty' }, { key: 'conditions', label: 'الحالة' }, { key: 'reason', label: 'السبب' },
    { key: 'open', label: 'مقابل غير مسوى', kind: 'money' }, { key: 'financial', label: 'التسوية', kind: 'chip', map: { pending_settlement: 'بانتظار تسوية', settled: 'مسوى' }, ok: ['settled'] }] as Col[],
};

export const NOTES = {
  title: 'إشعارات العملاء الدائنة والمدينة', url: '/sales/notes', intro: 'إشعار القيمة يصحح المقابل والضريبة من أصله ولا يعيد الأمتار؛ يُنشأ من الفاتورة أو المرتجع.',
  actions: [{ label: 'فواتير المبيعات', url: '/sales-invoices', icon: 'file-text' }, { label: 'المرتجعات', url: '/sales-returns', icon: 'undo' }],
  filters: [customer, { key: 'kind', label: 'النوع', type: 'select', options: [['credit_note', 'دائن'], ['debit_note', 'مدين']] }] as Filter[],
  cols: [{ key: 'number', label: 'الرقم', link: (r: any) => `/sales/notes/${r.id}` }, { key: 'kind', label: 'النوع', kind: 'chip', map: { credit_note: 'دائن', debit_note: 'مدين' } },
    { key: 'date', label: 'التاريخ', kind: 'date' }, { key: 'party_name', label: 'العميل' }, { key: 'invoice_number', label: 'الفاتورة' }, { key: 'reason', label: 'السبب' },
    { key: 'gross', label: 'الإجمالي', kind: 'money' }, { key: 'credit_open', label: 'حق متاح', kind: 'money' }] as Col[],
};

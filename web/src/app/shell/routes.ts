import { TransferCard } from '../files/transfers';
import { CountCard } from '../files/stock-counts';
import { SalesDocView } from '../sales/doc-view';
import { SupplierMoney } from '../purchasing/supplier-money';
import { CargoPage } from '../docs/cargo';
import { PurchaseOrderCard } from '../purchasing/orders';
import { PurchaseInvoiceCard, PurchaseDocView } from '../purchasing/invoices';
import { ShipmentCard, ShipmentNew } from '../purchasing/shipments';
import { ContextJournal } from '../journal/context-journal';
import { InvoiceForm } from '../docs/invoice-form';
import { VoucherForm } from '../docs/voucher-form';
import { JournalForm } from '../journal/journal-form';
import { LedgerView, PartyStatement } from '../books/books';
import { DOC_PATH, type DocKind } from '../core/urls';
import { CurrencyCard } from '../settings/currencies';
import { SupplierCard } from '../files/suppliers';
import { TaxCard } from '../settings/vat';
import { UnitCard } from '../files/units';
import { CategoryCard } from '../files/categories';
import { ProductCard } from '../files/products';
import { CustomerCard } from '../sales/customers';
import { PriceListCard } from '../sales/pricelists';
import { OrderCard } from '../sales/documents';
import { QuoteCard } from '../sales/quote-card';
import { DeliveryCard, DispatchCard, ReservationCard, ReturnCard } from '../sales/fulfil';
import { SalesInvoiceCard } from '../sales/invoices';
import { SalesAdvances, SalesAllocation, SalesNoteCard, SalesReceiptCard, SalesSettlements } from '../sales/money';
import { RepCard } from '../sales/reps';
import { OpeningForm } from '../setup/opening-balances';
import { LINKS, type NavLink } from './menus';
import type { Resolved } from './tabs';

const DOC_TITLE: Record<DocKind, string> = {
  sale: 'فاتورة مبيعات', sale_return: 'مرتجع مبيعات', purchase: 'فاتورة مشتريات', purchase_return: 'مرتجع مشتريات', receipt: 'سند قبض', payment: 'سند صرف',
};
const VOUCHERS = new Set<DocKind>(['receipt', 'payment']);
const DIRECTION: Record<string, 'sale' | 'purchase'> = { sales: 'sale', purchases: 'purchase' };

type Match = { link?: NavLink; screen: Resolved };

// Turns an address back into the screen it shows. Menu screens match their path exactly;
// the rest are documents and drill-downs opened from inside other screens (see core/urls.ts).
export function resolve(url: string): Match | null {
  const u = new URL(url, 'http://x');
  const path = u.pathname.replace(/^\/+|\/+$/g, '');
  const q = u.searchParams;
  const link = LINKS.get(path);
  // The chart opens on an account named in the address (?account=<internal id>), with its parents expanded.
  const account = path === 'accounting/accounts' && /^\d+$/.test(q.get('account') ?? '') ? { accountId: +q.get('account')! } : {};
  // The items list opens filtered by a category named in the address (?category=<internal id>).
  const category = (path === 'products/items' || path === 'products/items/legacy') && /^\d+$/.test(q.get('category') ?? '') ? { category: +q.get('category')! } : {};
  // a new card opens on the type named in the address (?kind=service)
  const cardKind: { kind?: string } = path === 'products/items/new' && q.get('kind') === 'service' ? { kind: 'service' } : {};
  // the journal screen with a context: a supplier payment, a customer receipt or a shipment cost paid directly
  const jkind = q.get('kind');
  if (path === 'accounting/journal' && jkind && ['supplierPayment', 'customerReceipt', 'shipmentCost'].includes(jkind)) {
    const titles: Record<string, string> = { supplierPayment: 'قيد دفع لمورد', customerReceipt: 'قيد قبض من عميل', shipmentCost: 'قيد تكلفة شحنة مدفوعة' };
    const ship = /^\d+$/.test(q.get('shipment') ?? '') ? +q.get('shipment')! : null;
    return { link, screen: { title: titles[jkind], component: ContextJournal, inputs: { kindIn: jkind, shipment: ship } } };
  }
  // Qoyod's opening-balance forms: /accounting/opening-balances/<accounts|products|fixed-assets|customers|vendors>
  const ob = /^accounting\/opening-balances\/(accounts|products|fixed-assets|customers|vendors)$/.exec(path);
  if (ob) {
    const t: Record<string, string> = { accounts: 'الحسابات', products: 'المنتجات والتكاليف', 'fixed-assets': 'الأصول الثابتة', customers: 'العملاء', vendors: 'الموردين' };
    return { link: LINKS.get('accounting/opening-balances'), screen: { title: `أرصدة إفتتاحية — ${t[ob[1]]}`, component: OpeningForm, inputs: { kindIn: ob[1] } } };
  }
  const num = (k: string) => (/^\d+$/.test(q.get(k) ?? '') ? +q.get(k)! : null);
  for (const [base, kind, one] of [['products/counts', 'count', 'جرد مخزون'], ['products/disposals', 'disposal', 'إتلاف مخزون']] as const) {
    if (path === `${base}/new`) return { link: LINKS.get(base), screen: { title: `${one} جديد`, component: CountCard, inputs: { kindIn: kind } } };
    if (path.startsWith(`${base}/`) && /^\d+$/.test(path.split('/').pop() ?? '')) { const cid = +path.split('/').pop()!; return { link: LINKS.get(base), screen: { title: `${one} ${cid}`, component: CountCard, inputs: { id: cid, kindIn: kind } } }; }
  }
  if (path === 'products/transfers/new') return { link: LINKS.get('products/transfers'), screen: { title: 'تحويل مخزني جديد', component: TransferCard, inputs: {} } };
  if (path.startsWith('products/transfers/') && /^\d+$/.test(path.split('/').pop() ?? '')) { const tid = +path.split('/').pop()!; return { link: LINKS.get('products/transfers'), screen: { title: `تحويل ${tid}`, component: TransferCard, inputs: { id: tid } } }; }
  if (path === 'purchases/orders/new') return { link: LINKS.get('purchases/orders'), screen: { title: 'أمر شراء جديد', component: PurchaseOrderCard, inputs: {} } };
  if (path === 'purchases/invoices/new') {
    return { link: LINKS.get('purchases/invoices'), screen: { title: num('draft') ? `مسودة فاتورة ${num('draft')}` : 'فاتورة مشتريات جديدة', component: PurchaseInvoiceCard,
      inputs: { order: num('order'), shipment: num('shipment'), draft: num('draft') } } };
  }
  if (path === 'purchases/shipments/new') return { link: LINKS.get('purchases/shipments'), screen: { title: 'فتح شحنة', component: ShipmentNew, inputs: { orderId: num('order') } } };
  // sales documents (handoff 2026-10-21): /sales/<kind>/<id> opens one, /sales/<kind>/new a new one with its source in the address
  const SALES: Record<string, { component: any; list: string; title: string; params: string[] }> = {
    'sales/customers': { component: CustomerCard, list: 'sales/customers', title: 'عميل', params: [] },
    'sales/price-lists': { component: PriceListCard, list: 'sales-pricelists', title: 'قائمة أسعار', params: [] },
    'sales/quotes': { component: QuoteCard, list: 'sales-quotes', title: 'عرض سعر', params: ['party', 'draft'] },
    'sales/orders': { component: OrderCard, list: 'sales-orders', title: 'أمر بيع', params: ['party', 'draft'] },
    'sales/reservations': { component: ReservationCard, list: 'sales-reservations', title: 'حجز', params: ['order'] },
    'sales/dispatch': { component: DispatchCard, list: 'sales-dispatch', title: 'سند صرف', params: ['order', 'reservation', 'invoice'] },
    'sales/deliveries': { component: DeliveryCard, list: 'sales-deliveries', title: 'دفعة تسليم', params: ['dispatch'] },
    'sales/invoices': { component: SalesInvoiceCard, list: 'sales-invoices', title: 'فاتورة مبيعات', params: ['party', 'order', 'part', 'copy', 'quote'] },
    'sales/returns': { component: ReturnCard, list: 'sales-returns', title: 'مرتجع مبيعات', params: ['invoice', 'part', 'party'] },
    'sales/notes': { component: SalesNoteCard, list: 'sales-notes', title: 'إشعار عميل', params: ['invoice', 'return'] },
    'sales/receipts': { component: SalesReceiptCard, list: 'sales-vouchers', title: 'سند قبض', params: ['party', 'invoice', 'edit'] },
    'sales/reps': { component: RepCard, list: 'sales-representatives', title: 'مندوب', params: [] },
  };
  const INPUT: Record<string, string> = { party: 'party', draft: 'draftId', order: 'orderId', reservation: 'reservationId', invoice: 'invoiceId', part: 'partId', copy: 'copyId', quote: 'quoteId', edit: 'editId', dispatch: 'dispatchId', return: 'returnId' };
  const salesParent = path.split('/').slice(0, -1).join('/');
  const salesLast = path.split('/').pop() ?? '';
  // the cost-sources report opens on a shipment named in the address (?shipment=<id>), e.g. from the shipments list (B18)
  if (path === 'reports-shipment-cost-sources' && /^\d+$/.test(q.get('shipment') ?? '') && link?.screen) {
    return { link, screen: { title: link.screen.title, component: link.screen.component, inputs: { shipmentIn: +q.get('shipment')! } } };
  }
  // a saved receipt opens as its document, never as a new blank receipt (B17)
  if (salesParent === 'sales/receipts' && /^\d+$/.test(salesLast)) return { link: LINKS.get('sales-vouchers'), screen: { title: `سند قبض ${salesLast}`, component: SalesDocView, inputs: { id: +salesLast } } };
  if (SALES[salesParent] && (salesLast === 'new' || /^\d+$/.test(salesLast))) {
    const def = SALES[salesParent];
    const inputs: Record<string, unknown> = { mode: q.get('mode') ?? '' };
    if (salesParent === 'sales/notes') inputs['kind'] = q.get('kind') === 'debit' ? 'debit' : 'credit';
    if (salesLast !== 'new') inputs['id'] = +salesLast;
    for (const k of def.params) if (/^\d+$/.test(q.get(k) ?? '')) inputs[INPUT[k]] = +q.get(k)!;
    if (salesParent === 'sales/quotes' || salesParent === 'sales/orders' || salesParent === 'sales/invoices') { /* mode used for print */ }
    else delete inputs['mode'];
    if (salesParent !== 'sales/notes') delete inputs['kind'];
    return { link: LINKS.get(def.list), screen: { title: salesLast === 'new' ? `${def.title} جديد` : `${def.title} ${salesLast}`, component: def.component, inputs } };
  }
  // the sales money screens open on a customer, invoice or advance named in the address
  const salesComp = link?.screen?.component;
  if (link?.screen && (salesComp === SalesAdvances || salesComp === SalesAllocation || salesComp === SalesSettlements)) {
    const inputs: Record<string, unknown> = { ...(link.screen.inputs ?? {}) };
    if (/^\d+$/.test(q.get('party') ?? '')) inputs['party'] = +q.get('party')!;
    if (salesComp === SalesAllocation) {
      if (/^\d+$/.test(q.get('invoice') ?? '')) inputs['invoice'] = +q.get('invoice')!;
      if (/^\d+$/.test(q.get('advance') ?? '')) inputs['advance'] = +q.get('advance')!;
    }
    return { link, screen: { title: link.screen.title, component: link.screen.component, inputs } };
  }
  // the supplier money screens open on a supplier named in the address (?party=<id>), e.g. from a purchase document
  const party = link?.screen?.component === SupplierMoney && /^\d+$/.test(q.get('party') ?? '') ? { partyIn: +q.get('party')! } : {};
  // and a supplier note on the invoice named in the address (?source=<document id>), e.g. a payment discount from a voucher
  if (link?.screen?.component === SupplierMoney && /^\d+$/.test(q.get('source') ?? '')) Object.assign(party, { sourceIn: +q.get('source')! });
  if (link?.screen?.component === SupplierMoney && /^\d+$/.test(q.get('pay') ?? '')) Object.assign(party, { payIn: +q.get('pay')! });
  if (link?.screen) return { link, screen: { title: cardKind.kind ? 'إضافة خدمة' : link.screen.title, component: link.screen.component, inputs: { ...(link.screen.inputs ?? {}), ...account, ...category, ...cardKind, ...party } } };

  const seg = path.split('/');
  const last = seg[seg.length - 1];
  const id = /^\d+$/.test(last) ? +last : null;
  const parent = seg.slice(0, -1).join('/');

  const kind = (Object.keys(DOC_PATH) as DocKind[]).find((k) => DOC_PATH[k] === parent);
  if (kind && id) {
    return { link: LINKS.get(parent), screen: { title: `${DOC_TITLE[kind]} ${id}`, component: VOUCHERS.has(kind) ? VoucherForm : InvoiceForm, inputs: { kind, number: id } } };
  }
  if (parent === 'accounting/journal' && id) return { link: LINKS.get(parent), screen: { title: `قيد ${id}`, component: JournalForm, inputs: { number: id } } };
  if (parent === 'accounting/drafts' && id) return { link: LINKS.get(parent), screen: { title: `مسودة ${id}`, component: JournalForm, inputs: { draftId: id } } };
  if (parent === 'accounting/ledger' && id) {
    const branch = q.get('branch');
    return { link: LINKS.get(parent), screen: { title: 'دفتر الأستاذ', component: LedgerView, inputs: {
      accountId: id, rangeFrom: q.get('from') ?? '', rangeTo: q.get('to') ?? '', rangeMode: q.get('mode') ?? '',
      rangeCycle: q.get('cycle') ? +q.get('cycle')! : null, rangeBranch: branch === 'company' ? 'company' : branch ? +branch : null,
    } } };
  }
  if (seg.length === 4 && seg[1] === 'reports' && seg[2] === 'statement' && DIRECTION[seg[0]] && id) {
    const partyKind = seg[0] === 'sales' ? 'customer' : 'supplier';
    const name = q.get('name') ?? '';
    return { link: LINKS.get(parent), screen: { title: `كشف حساب ${name}`.trim(), component: PartyStatement, inputs: { kind: partyKind, partyId: id, partyName: name } } };
  }
  // one sales money document by its own id (receipt, refund, advance, settlement…), read only
  if (parent === 'sales/docs' && id) return { link: LINKS.get('sales-vouchers'), screen: { title: `مستند مبيعات ${id}`, component: SalesDocView, inputs: { id } } };
  // purchase orders, invoices and shipments on the purchasing engine
  if (parent === 'purchases/orders' && id) return { link: LINKS.get(parent), screen: { title: `أمر شراء ${id}`, component: PurchaseOrderCard, inputs: { id, mode: q.get('mode') ?? '' } } };
  if (parent === 'purchases/invoices' && id) return { link: LINKS.get(parent), screen: { title: `مستند مشتريات ${id}`, component: PurchaseDocView, inputs: { id } } };
  if (parent === 'purchases/shipments' && id) return { link: LINKS.get(parent), screen: { title: `شحنة ${id}`, component: ShipmentCard, inputs: { id, startTab: q.get('tab') ?? 'main' } } };
  if (seg.length === 3 && seg[1] === 'shipments' && seg[0] === 'sales' && (id || last === 'new')) {
    const direction = DIRECTION[seg[0]];
    const sale = direction === 'sale';
    return { link: LINKS.get(parent), screen: id
      ? { title: `شحنة ${q.get('no') ?? ''}`.trim(), component: CargoPage, inputs: { direction, focusId: id } }
      : { title: sale ? 'شحنة مبيعات جديدة' : 'شحنة مشتريات جديدة', component: CargoPage, inputs: { direction, create: true } } };
  }
  // One product card: /products/items/7, ?mode=view for read only
  if (parent === 'products/items' && id) return { link: LINKS.get(parent), screen: { title: `صنف ${id}`, component: ProductCard, inputs: { id, mode: q.get('mode') ?? '' } } };
  // One category: /products/categories/4
  if (parent === 'products/categories' && id) return { link: LINKS.get(parent), screen: { title: `تصنيف ${id}`, component: CategoryCard, inputs: { id } } };
  // One unit: /products/units/2
  if (parent === 'products/units' && id) return { link: LINKS.get(parent), screen: { title: `وحدة ${id}`, component: UnitCard, inputs: { id } } };
  // One tax definition: /settings/tax/3, with ?mode=version or ?mode=history
  if (parent === 'settings/tax' && id) return { link: LINKS.get(parent), screen: { title: `ضريبة ${id}`, component: TaxCard, inputs: { id, mode: q.get('mode') ?? '' } } };
  // One supplier's card: /purchases/suppliers/12
  if (parent === 'purchases/suppliers' && id) return { link: LINKS.get(parent), screen: { title: `مورد ${id}`, component: SupplierCard, inputs: { id } } };
  // One currency's card: /settings/currencies/USD
  if (parent === 'settings/currencies' && /^[A-Za-z]{3}$/.test(last)) {
    const code = last.toUpperCase();
    return { link: LINKS.get(parent), screen: { title: code, component: CurrencyCard, inputs: { code } } };
  }
  return null;
}

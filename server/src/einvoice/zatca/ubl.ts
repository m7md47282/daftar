import type { Address, Document, Line, Seller, TaxCategory } from '../types.ts';
import { fail } from '../../core/errors.ts';
import { buyerIdNumber, buyerScheme } from '../../core/id-schemes.ts';

// A Document as the authority's UBL 2.1 invoice (KSA profile). The XML is written already in canonical form
// (C14N 1.1: namespaces then attributes in order, no whitespace between elements, explicit end tags), so the
// invoice hash is the sha256 of the text itself with the signature block, the cac:Signature and the QR reference
// left out; no XML library or canonicalizer is involved.

export type Chain = { uuid: string; icv: number; previous_hash: string };

const NS = 'xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"'
  + ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');
// an element; attributes are given in canonical order (all unqualified here, so by name)
export const el = (tag: string, body: string | null | undefined, attrs: Record<string, string> = {}) => {
  const keys = Object.keys(attrs), xmlns = keys.filter((k) => k.startsWith('xmlns')).sort(), plain = keys.filter((k) => !k.startsWith('xmlns')).sort();
  const a = [...xmlns, ...plain].map((k) => ` ${k}="${escAttr(attrs[k])}"`).join('');
  return `<${tag}${a}>${body ?? ''}</${tag}>`;
};
const text = (tag: string, v: string | null | undefined, attrs?: Record<string, string>) => (v == null || v === '' ? '' : el(tag, esc(String(v)), attrs));

// ---------------------------------------------------------------- exact decimals (no floats)
// a decimal text as an integer at `places`, half away from zero
export function scaled(v: string, places: number): bigint {
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) fail(`قيمة رقمية غير صالحة للفاتورة الإلكترونية: ${s}`, 400);
  const neg = s.startsWith('-');
  const [w, f = ''] = s.replace('-', '').split('.');
  const digits = BigInt(w + f.padEnd(places + 1, '0').slice(0, places + 1));
  const r = (digits + 5n) / 10n;
  return neg ? -r : r;
}
export const fmt = (n: bigint, places: number) => {
  const neg = n < 0n, a = neg ? -n : n, d = 10n ** BigInt(places);
  const f = places ? `.${(a % d).toString().padStart(places, '0')}` : '';
  return `${neg ? '-' : ''}${a / d}${f}`;
};
const div = (a: bigint, b: bigint) => { // rounded half up, b > 0
  const q = a / b, r = a % b;
  return 2n * (r < 0n ? -r : r) >= b ? q + (a < 0n ? -1n : 1n) : q;
};
const money = (h: bigint) => fmt(h, 2);

// ---------------------------------------------------------------- totals, exactly as they will be written
export type Totals = {
  lines: { line: Line; qty: bigint; price: bigint; net: bigint; vat: bigint; rate: bigint }[]; // qty 1e8, price 1e8, net/vat halalas, rate in 1e2 percent
  groups: { category: TaxCategory; rate: bigint; taxable: bigint; vat: bigint; code: string | null; reason: string | null }[];
  net: bigint; vat: bigint; gross: bigint;
};
export function totals(doc: Document): Totals {
  if (!doc.lines.length) fail('المستند بلا بنود؛ لا يُرسل للهيئة', 400);
  const lines = doc.lines.map((l) => {
    const qty = scaled(l.quantity, 8), rate = scaled(l.rate, 2);
    if (qty <= 0n) fail(`الكمية في البند «${l.name}» يجب أن تكون أكبر من صفر`, 400);
    // the booked net and VAT are the truth; the unit price is net ÷ quantity, to 8 places
    const net = l.net != null ? scaled(l.net, 2) : div(scaled(l.price, 8) * qty, 100_000_000_000_000n) - scaled(l.discount, 2);
    const vat = l.vat != null ? scaled(l.vat, 2) : div(net * rate, 10_000n);
    const price = div(net * 1_000_000n * 100_000_000n, qty); // 1e8 per unit
    return { line: l, qty, price, net, vat, rate };
  });
  const groups = new Map<string, Totals['groups'][number]>();
  for (const x of lines) {
    const code = x.line.category === 'S' ? null : x.line.exemption_code ?? null;
    if (x.line.category !== 'S' && !code) fail(`البند «${x.line.name}» بتصنيف ${x.line.category} يحتاج رمز سبب الإعفاء (VATEX-SA-…) في سبب المعالجة الضريبية`, 400, { code: 'exemption_code' });
    const k = `${x.line.category}|${x.rate}|${code ?? ''}`;
    const g = groups.get(k) ?? { category: x.line.category, rate: x.rate, taxable: 0n, vat: 0n, code, reason: x.line.exemption_text ?? null };
    g.taxable += x.net; g.vat += x.vat;
    groups.set(k, g);
  }
  const net = lines.reduce((s, x) => s + x.net, 0n), vat = [...groups.values()].reduce((s, g) => s + g.vat, 0n);
  return { lines, groups: [...groups.values()], net, vat, gross: net + vat };
}

// ---------------------------------------------------------------- parties
const SCHEME_SELLER = new Set(['CRN', 'MOM', 'MLS', '700', 'SAG', 'OTH']);
function address(a: Address) {
  return el('cac:PostalAddress', text('cbc:StreetName', a.street) + text('cbc:AdditionalStreetName', a.additional_street) + text('cbc:BuildingNumber', a.building)
    + text('cbc:PlotIdentification', a.plot) + text('cbc:CitySubdivisionName', a.district) + text('cbc:CityName', a.city) + text('cbc:PostalZone', a.postal_code)
    + text('cbc:CountrySubentity', a.region) + el('cac:Country', text('cbc:IdentificationCode', a.country || 'SA')));
}
const vatScheme = el('cac:TaxScheme', text('cbc:ID', 'VAT'));
function seller(s: Seller) {
  const id = s.id_number && SCHEME_SELLER.has(s.id_scheme) ? el('cac:PartyIdentification', text('cbc:ID', s.id_number, { schemeID: s.id_scheme })) : '';
  return el('cac:AccountingSupplierParty', el('cac:Party', id + address(s.address)
    + el('cac:PartyTaxScheme', text('cbc:CompanyID', s.vat_number) + vatScheme) + el('cac:PartyLegalEntity', text('cbc:RegistrationName', s.name))));
}
function buyer(doc: Document) {
  const b = doc.buyer;
  if (doc.type === 'standard') {
    if (!b?.name) fail('الفاتورة الضريبية تحتاج اسم المشتري', 400, { code: 'buyer' });
    if (!b.vat_number && !b.id_number) fail('الفاتورة الضريبية تحتاج الرقم الضريبي للمشتري أو رقم تعريف آخر', 400, { code: 'buyer' });
    if (!b.address?.street || !b.address.city) fail('الفاتورة الضريبية تحتاج العنوان الوطني للمشتري (الشارع والمدينة على الأقل)', 400, { code: 'buyer' });
  }
  if (!b) return el('cac:AccountingCustomerParty', el('cac:Party', ''));
  // BR-KSA-14: only the authority's schemes, letters and digits only. A simplified invoice may leave a bad identifier
  // out (it is optional there); a tax invoice to a buyer without a VAT number cannot, so it is stopped before sending.
  let id = '';
  if (!b.vat_number && (b.id_number || b.id_scheme)) {
    const scheme = buyerScheme(b.id_scheme), number = buyerIdNumber(b.id_number);
    if (scheme && number) id = el('cac:PartyIdentification', text('cbc:ID', number, { schemeID: scheme }));
    else if (doc.type === 'standard') fail(`نوع أو رقم معرّف المشتري «${b.name ?? ''}» غير صالح (${b.id_scheme ?? '—'} / ${b.id_number ?? '—'}). صحّحه في بطاقة العميل: اختر النوع (هوية وطنية، إقامة، سجل تجاري…) واكتب الرقم بحروف وأرقام فقط`, 400, { code: 'buyer_id' });
  }
  return el('cac:AccountingCustomerParty', el('cac:Party', id + (b.address ? address(b.address) : '')
    + (b.vat_number ? el('cac:PartyTaxScheme', text('cbc:CompanyID', b.vat_number) + vatScheme) : '')
    + (b.name ? el('cac:PartyLegalEntity', text('cbc:RegistrationName', b.name)) : '')));
}

// ---------------------------------------------------------------- the invoice
const TYPE_CODE = { invoice: '388', credit_note: '381', debit_note: '383' } as const;
const PAYMENT = { cash: '10', credit: '30', bank: '42', card: '48' } as const;
const RIYADH = 3 * 3600_000;

// local date and time in Riyadh from an ISO instant (a bare local time is taken as already local)
export function riyadh(iso: string) {
  const local = /[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? new Date(new Date(iso).getTime() + RIYADH).toISOString() : `${iso.slice(0, 19)}.000Z`;
  return { date: local.slice(0, 10), time: local.slice(11, 19) };
}

const category = (tag: string, g: { category: TaxCategory; rate: bigint; code?: string | null; reason?: string | null }) => el(tag,
  text('cbc:ID', g.category, tag === 'cac:TaxCategory' ? { schemeAgencyID: '6', schemeID: 'UN/ECE 5305' } : undefined) + text('cbc:Percent', fmt(g.rate, 2))
  + (tag === 'cac:TaxCategory' ? text('cbc:TaxExemptionReasonCode', g.code) + text('cbc:TaxExemptionReason', g.reason ?? (g.code ? g.code : null)) : '')
  + el('cac:TaxScheme', text('cbc:ID', 'VAT', tag === 'cac:TaxCategory' ? { schemeAgencyID: '6', schemeID: 'UN/ECE 5153' } : undefined)));

export type Parts = { head: string; refs: string; tail: string; totals: Totals; issue: { date: string; time: string } };

// Everything except the signature block and the QR. `refs` are the ICV and PIH references; the QR goes after them.
export function parts(doc: Document, s: Seller, chain: Chain): Parts {
  const t = totals(doc);
  const issue = riyadh(doc.issued_at);
  const cur = doc.currency || 'SAR';
  const amt = (tag: string, h: bigint, c = cur) => text(tag, money(h), { currencyID: c });
  if (doc.kind !== 'invoice' && !doc.reference?.number) fail('الإشعار يحتاج رقم الفاتورة الأصلية', 400, { code: 'reference' });
  const typeName = `0${doc.type === 'standard' ? 1 : 2}00000`;
  const head = text('cbc:ProfileID', 'reporting:1.0') + text('cbc:ID', doc.number) + text('cbc:UUID', chain.uuid)
    + text('cbc:IssueDate', issue.date) + text('cbc:IssueTime', issue.time) + text('cbc:InvoiceTypeCode', TYPE_CODE[doc.kind], { name: typeName })
    + text('cbc:Note', doc.notes ? doc.notes.slice(0, 1000) : null, { languageID: 'ar' })
    + text('cbc:DocumentCurrencyCode', cur) + text('cbc:TaxCurrencyCode', 'SAR')
    + (doc.reference ? el('cac:BillingReference', el('cac:InvoiceDocumentReference', text('cbc:ID', doc.reference.number))) : '');
  const refs = el('cac:AdditionalDocumentReference', text('cbc:ID', 'ICV') + text('cbc:UUID', String(chain.icv)))
    + el('cac:AdditionalDocumentReference', text('cbc:ID', 'PIH') + el('cac:Attachment', text('cbc:EmbeddedDocumentBinaryObject', chain.previous_hash, { mimeCode: 'text/plain' })));
  // tax in SAR for another currency
  let vatSar = t.vat;
  if (cur !== 'SAR') {
    if (!doc.rate) fail('سعر الصرف إلى الريال مطلوب لفاتورة بعملة أخرى', 400, { code: 'rate' });
    vatSar = div(t.vat * scaled(doc.rate, 8), 100_000_000n);
  }
  const delivery = doc.type === 'standard' || doc.supply_date ? el('cac:Delivery', text('cbc:ActualDeliveryDate', doc.supply_date ?? issue.date)) : '';
  const payment = el('cac:PaymentMeans', text('cbc:PaymentMeansCode', doc.payment ? PAYMENT[doc.payment] : '1')
    + text('cbc:InstructionNote', doc.kind !== 'invoice' ? (doc.reference?.reason || 'تصحيح') : null));
  const taxTotals = el('cac:TaxTotal', amt('cbc:TaxAmount', vatSar, 'SAR'))
    + el('cac:TaxTotal', amt('cbc:TaxAmount', t.vat) + t.groups.map((g) => el('cac:TaxSubtotal', amt('cbc:TaxableAmount', g.taxable) + amt('cbc:TaxAmount', g.vat)
      + category('cac:TaxCategory', g))).join(''));
  const legal = el('cac:LegalMonetaryTotal', amt('cbc:LineExtensionAmount', t.net) + amt('cbc:TaxExclusiveAmount', t.net) + amt('cbc:TaxInclusiveAmount', t.gross)
    + amt('cbc:AllowanceTotalAmount', 0n) + amt('cbc:PrepaidAmount', 0n) + amt('cbc:PayableAmount', t.gross));
  const lines = t.lines.map((x, i) => el('cac:InvoiceLine', text('cbc:ID', String(i + 1)) + text('cbc:InvoicedQuantity', fmt(x.qty, 8), { unitCode: 'PCE' })
    + amt('cbc:LineExtensionAmount', x.net) + el('cac:TaxTotal', amt('cbc:TaxAmount', x.vat) + amt('cbc:RoundingAmount', x.net + x.vat))
    + el('cac:Item', text('cbc:Name', x.line.name.slice(0, 1000)) + category('cac:ClassifiedTaxCategory', { category: x.line.category, rate: x.rate }))
    + el('cac:Price', text('cbc:PriceAmount', fmt(x.price, 8), { currencyID: cur })))).join('');
  const tail = seller(s) + buyer(doc) + delivery + payment + taxTotals + legal + lines;
  return { head, refs, tail, totals: t, issue };
}

export const SIGNATURE_REF = el('cac:Signature', text('cbc:ID', 'urn:oasis:names:specification:ubl:signature:Invoice')
  + text('cbc:SignatureMethod', 'urn:oasis:names:specification:ubl:dsig:enveloped:xades'));
export const qrRef = (qr: string) => el('cac:AdditionalDocumentReference', text('cbc:ID', 'QR') + el('cac:Attachment', text('cbc:EmbeddedDocumentBinaryObject', qr, { mimeCode: 'text/plain' })));

// what the hash covers: the canonical invoice without the extensions, the signature reference and the QR
export const hashed = (p: Parts) => `<Invoice ${NS}>${p.head}${p.refs}${p.tail}</Invoice>`;
export const whole = (p: Parts, extensions: string, qr: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Invoice ${NS}>${extensions}${p.head}${p.refs}${qrRef(qr)}${SIGNATURE_REF}${p.tail}</Invoice>`;

import { randomUUID, createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx, InvoiceKind } from '../core/types.ts';
import { INVOICE_LABEL, requireOp } from '../core/types.ts';
import { fail, DomainError } from '../core/errors.ts';
import { audit, today, isDate } from '../core/audit.ts';
import { toMilli, mulDiv, sar, qty, strictHalala, strictMilli as qtyMilli, numberHalalasToStr, toStr } from '../core/money.ts';
import { postOwnedEntry, getEntry } from '../core/journal.ts';
import { lockCompanyWrite } from '../core/write-lock.ts';
import { commandObject, optionalId, optionalText } from '../core/command-validation.ts';
import { tlvQr, invoiceHash } from '../core/zatca.ts';
import { entryControl, partyControl } from './control.ts';
import { assertUsable } from './products.ts';
import { legacyStock, roleAccount, type LegacyMove } from './purchasing.ts';
import { QTY } from './purchase-math.ts';
import { duplicatePayment, paymentIdentity, priorPayment } from './payment-identity.ts';
import { cap } from '../core/paging.ts';

const isSaleSide = (k: InvoiceKind) => k === 'sale' || k === 'sale_return';
const stockOut = (k: InvoiceKind) => k === 'sale' || k === 'purchase_return';

// The channel replay contract hashes submitted financial intent, not mutable
// prices resolved later. A retry retrieves the first saved document; a different
// command or a legacy unproved hash never creates another effect.
export function channelRequestKey(value: unknown): string | null {
  optionalText(value, 200, 'رقم الطلب');
  if (value === undefined || value === null) return null;
  if (!(value as string).trim()) fail('رقم الطلب لا يكون فارغًا');
  return value as string;
}
export const channelRequestHash = (value: unknown) => `s3b:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
export function conflictingDocument(type: 'invoice' | 'voucher', doc: { id: number; kind: string; number: number }): never {
  const label = type === 'invoice' ? 'الفاتورة' : 'السند';
  throw Object.assign(new DomainError(`رقم الطلب مستخدم لمحتوى مختلف أو بعقد سابق غير قابل للإثبات — ${label} ${doc.kind} رقم ${doc.number} (المعرف ${doc.id}) محفوظة؛ استرجعها قبل إعادة الإرسال`, 409), {
    details: { existing_document: { type, id: doc.id, kind: doc.kind, number: doc.number, url: `/api/${type === 'invoice' ? 'invoices' : 'vouchers'}/id/${doc.id}` }, request_contract: 's3b' },
  });
}
const INVOICE_FIELDS = ['kind', 'branch_id', 'date', 'party_id', 'party_name', 'party_phone', 'party_vat', 'party_address', 'sales_rep_id', 'cost_center_id',
  'payment_method', 'paid', 'ref', 'notes', 'original_invoice_number', 'discount_pct', 'lines', 'request_id'];
const INVOICE_LINE_FIELDS = ['item_id', 'item_code', 'barcode', 'unit_id', 'unit_name', 'warehouse_id', 'qty', 'free_qty', 'price', 'discount_pct'];
const bp = (value: unknown, field: string) => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 100) fail(`${field}: نسبة بين 0 و100`);
  return Math.round(n * 100);
};
function submittedInvoice(input: any, branchId: number, date: string) {
  commandObject(input, INVOICE_FIELDS, 'الفاتورة');
  for (const key of ['party_id', 'branch_id', 'sales_rep_id', 'cost_center_id', 'original_invoice_number']) optionalId(input[key], key);
  for (const key of ['party_name', 'party_phone', 'party_vat', 'party_address', 'ref', 'notes']) optionalText(input[key], key === 'notes' ? 5000 : 500, key);
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 200) fail('أدخل من سطر واحد إلى 200 سطر للفاتورة');
  return { kind: input.kind, branch_id: branchId, date, party_id: input.party_id ?? null,
    party_name: input.party_name ?? null, party_phone: input.party_phone ?? null, party_vat: input.party_vat ?? null, party_address: input.party_address ?? null,
    sales_rep_id: input.sales_rep_id ?? null, cost_center_id: input.cost_center_id ?? null, payment_method: input.payment_method,
    paid: input.paid === undefined || input.paid === null || input.paid === '' ? null : numberHalalasToStr(strictHalala(input.paid, 'المدفوع')),
    ref: input.ref ?? null, notes: input.notes ?? null, original_invoice_number: input.original_invoice_number ?? null, discount_bp: bp(input.discount_pct, 'خصم الفاتورة'),
    lines: input.lines.map((l: any, i: number) => {
      commandObject(l, INVOICE_LINE_FIELDS, `سطر الفاتورة ${i + 1}`);
      for (const key of ['item_id', 'unit_id', 'warehouse_id']) optionalId(l[key], key);
      for (const key of ['item_code', 'barcode', 'unit_name']) optionalText(l[key], 200, key);
      return { item_id: l.item_id ?? null, item_code: l.item_code ?? null, barcode: l.barcode ?? null, unit_id: l.unit_id ?? null, unit_name: l.unit_name ?? null,
        warehouse_id: l.warehouse_id ?? null, qty_milli: qtyMilli(l.qty, `السطر ${i + 1}`), free_qty_milli: qtyMilli(l.free_qty ?? 0, `السطر ${i + 1}`),
        price: l.price === undefined || l.price === null || l.price === '' ? null : numberHalalasToStr(strictHalala(l.price, `السطر ${i + 1} السعر`)),
        discount_bp: bp(l.discount_pct, `خصم السطر ${i + 1}`) };
    }) };
}


export async function resolveBranch(tx: Tx, c: Ctx, requested?: number | null): Promise<number> {
  if (c.role === 'employee' && c.branchId) {
    if (requested && requested !== c.branchId) fail('لا تملك صلاحية على هذا الفرع', 403);
    return c.branchId;
  }
  if (requested) {
    const { rows } = await tx.query('select id from branches where id = $1 and company_id = $2 and active', [requested, c.companyId]);
    if (!rows.length) fail('الفرع غير موجود');
    return requested;
  }
  const { rows } = await tx.query('select id from branches where company_id = $1 and active order by id limit 2', [c.companyId]);
  if (rows.length === 1) return rows[0].id;
  return fail('حدد الفرع');
}

export async function packAccounts(tx: Tx, c: Ctx) {
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const p = co.pack_accounts ?? {};
  for (const k of ['sales', 'sales_returns', 'cogs', 'inventory', 'input_vat', 'output_vat', 'customers', 'suppliers', 'cash'])
    if (!p[k]) fail('إعداد حسابات الفواتير غير مكتمل — أسس الدليل من قالب الأقمشة أو اربط الحسابات');
  return p as Record<string, number>;
}

export async function branchCash(tx: Tx, c: Ctx, branchId: number) {
  const { rows: [b] } = await tx.query('select cash_account_id from branches where id = $1 and company_id = $2', [branchId, c.companyId]);
  if (b?.cash_account_id) return b.cash_account_id as number;
  return (await packAccounts(tx, c)).cash;
}

async function findItem(tx: Tx, c: Ctx, l: any) {
  let r;
  if (l.item_id) r = await tx.query('select * from items where id = $1 and company_id = $2', [l.item_id, c.companyId]);
  else if (l.item_code) r = await tx.query('select * from items where code = $1 and company_id = $2', [l.item_code, c.companyId]);
  else if (l.barcode) r = await tx.query('select i.* from items i join item_units u on u.item_id = i.id where u.barcode = $1 and i.company_id = $2', [l.barcode, c.companyId]);
  else return fail('حدد الصنف (رقم الصنف أو الباركود)');
  const item = r.rows[0];
  if (!item) return fail(`الصنف ${l.item_code ?? l.barcode ?? l.item_id} غير موجود`);
  if (!item.active) fail(`الصنف ${item.name_ar} موقوف`);
  if (item.kind === 'service') fail(`«${item.name_ar}» بطاقة خدمة؛ الفاتورة المباشرة تحرك المخزون ولا تقبل بطاقات الخدمات`);
  const { rows: units } = await tx.query('select * from item_units where item_id = $1 order by is_default desc, id', [item.id]);
  // the item card's allowed fixed units (the yard) sell here too, at their exact factor and the card's price for that
  // unit (spec 2026-10-21 D09); the stock and cost take the exact metres, never the factor rounded to three places
  const { rows: profiled } = await tx.query(
    `select u.id, u.name_ar as name, u.factor::text as factor, p.wholesale_price, p.retail_price
     from item_unit_profiles f join units u on u.id = any(f.allowed_unit_ids) and u.conversion = 'fixed' and u.active
     left join item_prices p on p.item_id = f.item_id and p.unit_id = u.id
     where f.item_id = $1 and f.company_id = $2`, [item.id, c.companyId]);
  for (const u of profiled) {
    if (units.some((x) => x.name === u.name)) continue;
    const [i, f = ''] = String(u.factor).split('.');
    const factorQ = Number(i) * 10000 + Number((f + '0000').slice(0, 4));
    units.push({ id: null, profile_unit_id: u.id, name: u.name, factor_milli: Math.round(factorQ / 10), factor_q: factorQ,
      price: Number(u.retail_price ?? u.wholesale_price ?? 0), barcode: null, is_default: false });
  }
  let unit = units[0];
  if (l.unit_id) unit = units.find((u) => u.id === l.unit_id || u.profile_unit_id === l.unit_id);
  else if (l.unit_name) { const name = String(l.unit_name).trim(); unit = units.find((u) => u.name === name); }
  else if (l.barcode) unit = units.find((u) => u.barcode === l.barcode) ?? unit;
  if (!unit) fail(`الوحدة "${l.unit_name ?? l.unit_id}" غير معرفة للصنف ${item.name_ar}. الوحدات المتاحة: ${units.map((u) => u.name).join('، ')}`);
  return { item, unit };
}

async function lockItem(tx: Tx, itemId: number) {
  const { rows } = await tx.query('select total_qty_milli, stock_value from items where id = $1 for update', [itemId]);
  return rows[0] as { total_qty_milli: number; stock_value: number };
}

export async function createInvoice(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'invoice');
  await lockCompanyWrite(tx, c.companyId);
  commandObject(input, INVOICE_FIELDS, 'الفاتورة');
  const kind: InvoiceKind = input.kind;
  if (!['sale', 'sale_return', 'purchase', 'purchase_return'].includes(kind)) fail('نوع الفاتورة غير صالح');
  // a company connected to the authority issues its sales through one chain only (sales documents); this older
  // path never reaches the authority, so it would be a second invoice sequence on the same unit
  if (kind === 'sale' || kind === 'sale_return') {
    const { rows: [conn] } = await tx.query('select 1 from einvoice_connections where company_id = $1', [c.companyId]);
    if (conn) fail('المنشأة مربوطة بالفوترة الإلكترونية؛ أصدر فاتورة المبيعات أو المرتجع من شاشة المبيعات', 409, { code: 'einvoice_chain' });
  }
  optionalId(input.branch_id, 'الفرع');
  const requestId = channelRequestKey(input.request_id);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const date = input.date ?? today();
  if (!isDate(date)) fail('التاريخ غير صالح');
  const requestHash = channelRequestHash(submittedInvoice(input, branchId, date));
  if (requestId) {
    const { rows: [ex] } = await tx.query('select id, kind, number, request_hash from invoices where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (ex) {
      if (ex.request_hash !== requestHash) conflictingDocument('invoice', ex);
      return getInvoice(tx, c, ex.id);
    }
  }
  const pack = await packAccounts(tx, c);

  const { rows: [company] } = await tx.query('select * from companies where id = $1', [c.companyId]);
  const { rows: [party] } = await tx.query('select * from parties where id = $1 and company_id = $2', [input.party_id, c.companyId]);
  const wantKind = isSaleSide(kind) ? 'customer' : 'supplier';
  if (!party) fail(wantKind === 'customer' ? 'العميل غير موجود' : 'المورد غير موجود');
  if (party.kind !== wantKind) fail(wantKind === 'customer' ? 'الطرف المختار ليس عميلاً' : 'الطرف المختار ليس مورداً');
  if (!['cash', 'credit'].includes(input.payment_method)) fail('طريقة الدفع: نقد أو آجل');

  let original: any = null;
  if (kind === 'sale_return' || kind === 'purchase_return') {
    if (input.original_invoice_number) {
      const origKind = kind === 'sale_return' ? 'sale' : 'purchase';
      ({ rows: [original] } = await tx.query('select * from invoices where company_id = $1 and kind = $2 and number = $3', [c.companyId, origKind, input.original_invoice_number]));
      if (!original) fail(`الفاتورة الأساسية رقم ${input.original_invoice_number} غير موجودة`);
      if (original.party_id !== party.id) fail('الفاتورة الأساسية تخص طرفاً آخر');
      if (original.branch_id !== branchId) fail('الفاتورة الأساسية تخص فرعاً آخر');
    } else fail(kind === 'sale_return' ? 'مرتجع المبيعات يحتاج رقم الفاتورة الأساسية' : 'مرتجع المشتريات يحتاج رقم الفاتورة الأساسية');
  }

  const { rows: whs } = await tx.query('select id from warehouses where branch_id = $1 order by id', [branchId]);
  if (!whs.length) fail('لا يوجد مستودع لهذا الفرع');
  const invDiscBp = bp(input.discount_pct, 'خصم الفاتورة');
  if (invDiscBp < 0 || invDiscBp > 10000) fail('نسبة الخصم بين 0 و100');
  if (!Array.isArray(input.lines) || !input.lines.length) fail('أدخل صنفاً واحداً على الأقل');

  type L = { item: any; unit: any; whId: number; qtyM: number; freeM: number; baseM: number; engineQ: bigint; price: number; discBp: number; gross: number; discount: number; net: number; vatBp: number; vat: number; cost: number; origLine: any };
  const lines: L[] = [];
  for (const [i, raw] of input.lines.entries()) {
    const { item, unit } = await findItem(tx, c, raw);
    // a new sale or purchase needs a card open to that use; returns of earlier documents do not ask
    if (kind === 'sale' || kind === 'purchase') await assertUsable(tx, c, item.id, kind);
    const whId = raw.warehouse_id ?? whs[0].id;
    if (!whs.some((w) => w.id === whId)) fail('المستودع لا يتبع هذا الفرع');
    const qtyM = qtyMilli(raw.qty, `السطر ${i + 1}`);
    if (qtyM <= 0) fail(`السطر ${i + 1}: أدخل الكمية`);
    const freeM = qtyMilli(raw.free_qty ?? 0, `السطر ${i + 1}`);
    const baseM = unit.factor_q ? Math.round((qtyM + freeM) * unit.factor_q / 10000) : mulDiv(qtyM + freeM, unit.factor_milli, 1000);
    // the engine's metres (ten-thousandths): exact from the card unit's four-place factor
    const engineQ = unit.factor_q ? BigInt(qtyM + freeM) * BigInt(unit.factor_q) / 1000n : BigInt(baseM) * QTY / 1000n;
    let price: number;
    let origLine: any = null;
    let prior = 0; // quantity of this original line already returned, including earlier lines of this return
    if (original) {
      ({ rows: [origLine] } = await tx.query(`select * from invoice_lines where invoice_id = $1 and item_id = $2 and factor_milli = $3 order by line_no limit 1`, [original.id, item.id, unit.factor_milli]));
      if (!origLine) fail(`الصنف ${item.name_ar} (${unit.name}) غير موجود في الفاتورة الأساسية`);
      const { rows: [{ returned }] } = await tx.query(
        `select coalesce(sum(l.qty_milli),0) as returned from invoice_lines l join invoices i on i.id = l.invoice_id
         where i.original_invoice_id = $1 and l.item_id = $2 and l.factor_milli = $3`, [original.id, item.id, unit.factor_milli]);
      prior = Number(returned) + lines.filter((x) => x.item.id === item.id && x.unit.factor_milli === unit.factor_milli).reduce((s, x) => s + x.qtyM, 0);
      const left = origLine.qty_milli - prior;
      if (qtyM > left) fail(`الكمية المرتجعة من ${item.name_ar} (${qty(qtyM)}) أكبر من المتبقي في الفاتورة الأساسية (${qty(left)})`);
    }
    if (raw.price !== undefined && raw.price !== null && raw.price !== '') price = strictHalala(raw.price, `السطر ${i + 1} السعر`);
    else if (origLine) price = origLine.price;
    else if (isSaleSide(kind)) price = unit.price;
    else { const s = await lockItem(tx, item.id); price = s.total_qty_milli > 0 ? mulDiv(s.stock_value, unit.factor_milli, s.total_qty_milli) : 0; }
    if (price <= 0) fail(`حدد سعر الصنف ${item.name_ar}`);
    const discBp = origLine ? origLine.discount_bp : bp(raw.discount_pct, 'خصم السطر');
    let gross: number, discount: number, net: number, vatBp: number, vat: number;
    if (origLine && price === origLine.price) {
      // A return reverses what the original line actually charged: its line and invoice-level discounts and its VAT rate.
      // Amounts are allocated cumulatively, so partial returns of a whole line add up exactly to the original line.
      const upTo = (whole: number, q: number) => mulDiv(whole, q, origLine.qty_milli);
      const slice = (whole: number) => upTo(whole, prior + qtyM) - upTo(whole, prior);
      gross = slice(origLine.net + origLine.discount);
      net = slice(origLine.net);
      discount = gross - net;
      vatBp = origLine.vat_rate_bp;
      vat = slice(origLine.vat);
    } else {
      gross = mulDiv(qtyM, price, 1000);
      const lineDisc = mulDiv(gross, discBp, 10000);
      const invDisc = mulDiv(gross - lineDisc, invDiscBp, 10000);
      discount = lineDisc + invDisc;
      net = gross - discount;
      vatBp = item.vat_rate_bp;
      vat = mulDiv(net, vatBp, 10000);
    }
    numberHalalasToStr(gross, 'إجمالي السطر'); numberHalalasToStr(discount, 'خصم السطر'); numberHalalasToStr(net, 'صافي السطر');
    lines.push({ item, unit, whId, qtyM, freeM, baseM, engineQ, price, discBp, gross, discount, net, vatBp, vat, cost: 0, origLine });
  }
  const subtotal = lines.reduce((s, l) => s + l.gross, 0);
  const discount = lines.reduce((s, l) => s + l.discount, 0);
  const netTotal = lines.reduce((s, l) => s + l.net, 0);
  const vatTotal = lines.reduce((s, l) => s + l.vat, 0);
  const total = netTotal + vatTotal;
  for (const [label, value] of Object.entries({ subtotal, discount, netTotal, vatTotal, total })) numberHalalasToStr(value, label);
  const paid = input.paid !== undefined && input.paid !== null && input.paid !== '' ? strictHalala(input.paid, 'المدفوع') : input.payment_method === 'cash' ? total : 0;
  numberHalalasToStr(paid, 'المدفوع');
  if (paid > total) fail(`المدفوع (${sar(paid)}) أكبر من صافي الفاتورة (${sar(total)})`);
  if (input.payment_method === 'cash' && paid !== total) fail('الفاتورة النقدية يجب أن تُدفع بالكامل، أو اختر طريقة الدفع آجل');

  // Stock and cost run on the purchasing engine for every document, so an item has one quantity and one cost
  // whichever screen moved it. The engine keeps metres (or base units) to four places and replays the company
  // average with the value kept exactly; this document posts its party, VAT and cash lines, the engine its
  // inventory, cost-of-sales and variance lines.
  //   purchase         receives its net cost
  //   sale             issues at the kept value's share (the last units take what is left)
  //   sale_return      puts back the source sale line's cost
  //   purchase_return  removes the source purchase line's cost; the difference from the supplier's credited net is a variance
  const stockLines: any[] = [];
  const inventoryAcc = await roleAccount(tx, c, 'inventory', date);
  for (const l of lines) {
    // a three-place base quantity is exact at the engine's four places; a card unit carries its own exact metres
    const units = l.engineQ;
    const sourceCost = (ol: any) => mulDiv(ol.cost, l.qtyM + l.freeM, ol.qty_milli + ol.free_qty_milli);
    if (stockOut(kind)) {
      const { rows: [st] } = await tx.query('select qty_milli from item_stock where item_id = $1 and warehouse_id = $2', [l.item.id, l.whId]);
      const avail = st?.qty_milli ?? 0;
      if (!Number.isSafeInteger(avail) || !Number.isSafeInteger(avail - l.baseM)) fail('رصيد كمية المستودع خارج المجال العددي الدقيق');
      if (avail < l.baseM && !company.allow_negative_stock)
        fail(`الكمية غير كافية من ${l.item.name_ar}: المتاح ${qty(avail)} ${l.item.base_unit} والمطلوب ${qty(l.baseM)} ${l.item.base_unit}`);
    }
    const move: LegacyMove = kind === 'purchase' ? { kind: 'in', metres: units, cost: BigInt(l.net) }
      : kind === 'sale' ? { kind: 'out', metres: units }
      : kind === 'sale_return' ? { kind: 'customer_return', metres: units, cost: BigInt(sourceCost(l.origLine)) }
      : { kind: 'source_return', metres: units, cost: BigInt(sourceCost(l.origLine)) };
    const moved = await legacyStock(tx, c, { date, itemId: l.item.id, warehouseId: l.whId, move });
    l.cost = Number(moved.cost);
    numberHalalasToStr(l.cost, 'تكلفة السطر');
    stockLines.push(...moved.lines);
  }
  const costTotal = lines.reduce((s, l) => s + l.cost, 0);
  numberHalalasToStr(costTotal, 'إجمالي التكلفة');

  const { rows: [{ n: number }] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2) on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`,
    [c.companyId, `inv_${kind}`]);
  const partyName = input.party_name?.trim() || party.name;
  const { rows: [inv] } = await tx.query(
    `insert into invoices(company_id, kind, number, branch_id, date, party_id, party_name, party_phone, party_vat, party_address, sales_rep_id, cost_center_id,
       payment_method, paid, ref, notes, original_invoice_id, subtotal, discount, vat, total, cost_total, created_by, created_by_name, via, request_id, request_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) returning *`,
    [c.companyId, kind, number, branchId, date, party.id, partyName, input.party_phone ?? party.phone, input.party_vat ?? party.vat_number,
      input.party_address ?? party.address, input.sales_rep_id ?? null, input.cost_center_id ?? null, input.payment_method, paid,
      input.ref ?? null, input.notes ?? null, original?.id ?? null, subtotal, discount, vatTotal, total, costTotal,
      c.userId, c.userName, c.via === 'ai' ? 'ai' : c.via === 'seed' ? 'seed' : 'web', requestId, requestId ? requestHash : null]);
  let ln = 0;
  for (const l of lines) {
    await tx.query(
      `insert into invoice_lines(company_id, invoice_id, branch_id, line_no, item_id, item_code, item_name, unit_name, factor_milli, warehouse_id,
         qty_milli, free_qty_milli, price, discount_bp, discount, net, vat_rate_bp, vat, total, cost)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [c.companyId, inv.id, branchId, ++ln, l.item.id, l.item.code, l.item.name_ar, l.unit.name, l.unit.factor_milli, l.whId,
        l.qtyM, l.freeM, l.price, l.discBp, l.discount, l.net, l.vatBp, l.vat, l.net + l.vat, l.cost]);
  }

  // posting rules → one core journal entry (subject to periods, locks, review, closing)
  const cc = input.cost_center_id ?? null;
  const cash = paid > 0 ? await branchCash(tx, c, branchId) : 0;
  // A return follows the account its original invoice used; a new invoice follows the party's scope.
  const ctl = await partyControl(tx, c, party.id, await entryControl(tx, c, original?.entry_id, party.id, party.kind));
  const P = (accountId: number, debit: number, credit: number, extra: any = {}) => ({ account_id: accountId, debit: debit ? numberHalalasToStr(debit) : null, credit: credit ? numberHalalasToStr(credit) : null, ...extra });
  const pl = { party_id: party.id };
  const J: any[] = [];
  if (kind === 'sale') {
    J.push(P(ctl, total, 0, pl), P(pack.sales, 0, netTotal, { cost_center_id: cc }), P(pack.output_vat, 0, vatTotal));
    if (paid) J.push(P(cash, paid, 0), P(ctl, 0, paid, pl));
  } else if (kind === 'sale_return') {
    J.push(P(pack.sales_returns, netTotal, 0, { cost_center_id: cc }), P(pack.output_vat, vatTotal, 0), P(ctl, 0, total, pl));
    if (paid) J.push(P(ctl, paid, 0, pl), P(cash, 0, paid));
  } else if (kind === 'purchase') {
    J.push(P(pack.input_vat, vatTotal, 0), P(ctl, 0, total, pl));
    if (paid) J.push(P(ctl, paid, 0, pl), P(cash, 0, paid));
  } else {
    // the engine removes the source line's cost from stock; a difference from the supplier's
    // credited net (an agreed return price, or less value on hand) goes to cost of sales
    const variance = netTotal - costTotal;
    J.push(P(ctl, total, 0, pl), P(pack.input_vat, 0, vatTotal));
    if (variance) J.push(P(pack.cogs, variance < 0 ? -variance : 0, variance > 0 ? variance : 0, { cost_center_id: cc }));
    if (paid) J.push(P(cash, paid, 0), P(ctl, 0, paid, pl));
  }
  // the engine's stock lines; cost of sales and variances carry the document's cost center
  for (const l of stockLines) J.push({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, ...(l.account_id !== inventoryAcc ? { cost_center_id: cc } : {}) });
  const entry = await postOwnedEntry(tx, c, {
    date, description: `${INVOICE_LABEL[kind]} رقم ${number} - ${partyName}`.slice(0, 500), purpose: 'normal', reference: input.ref ?? null,
    branch_id: branchId, lines: J.filter((l) => l.debit || l.credit),
  }, { origin: 'invoice' });
  await tx.query('update invoices set entry_id = $2 where id = $1', [inv.id, entry.id]);

  if (isSaleSide(kind)) {
    const { rows: [zs] } = await tx.query('select * from zatca_state where company_id = $1 for update', [c.companyId]);
    const icv = zs.icv + 1, uuid = randomUUID(), issuedAt = new Date().toISOString().slice(0, 19) + 'Z';
    const hash = invoiceHash({ uuid, icv, pih: zs.last_hash, kind, number, date, total, vat: vatTotal, seller_vat: company.vat_number });
    const qr = tlvQr({ seller: company.name, vatNumber: company.vat_number ?? '', timestamp: issuedAt, total: numberHalalasToStr(total), vat: numberHalalasToStr(vatTotal) });
    await tx.query('update zatca_state set icv = $2, last_hash = $3 where company_id = $1', [c.companyId, icv, hash]);
    await tx.query(`update invoices set zatca_uuid = $2, zatca_icv = $3, zatca_pih = $4, zatca_hash = $5, zatca_type = $6, qr = $7 where id = $1`,
      [inv.id, uuid, icv, zs.last_hash, hash, inv.party_vat ? 'standard' : 'simplified', qr]);
  }
  await audit(tx, c, 'invoice.create', `invoice:${kind}`, inv.id, { after: { number, total: sar(total), entry: entry.number } });
  return getInvoice(tx, c, inv.id);
}

export async function getInvoice(tx: Tx, c: Ctx, id: number) {
  const { rows: [inv] } = await tx.query(
    `select i.*, i.subtotal::text as _subtotal_halalas, i.discount::text as _discount_halalas, i.vat::text as _vat_halalas,
       i.total::text as _total_halalas, i.paid::text as _paid_halalas, i.cost_total::text as _cost_halalas, b.name as branch_name, r.name as sales_rep_name, cc.name as cost_center_name, o.number as original_number, e.number as entry_number
     from invoices i join branches b on b.id = i.branch_id left join sales_reps r on r.id = i.sales_rep_id left join cost_centers cc on cc.id = i.cost_center_id
     left join invoices o on o.id = i.original_invoice_id left join journal_entries e on e.id = i.entry_id where i.id = $1 and i.company_id = $2`, [id, c.companyId]);
  if (!inv) return fail('الفاتورة غير موجودة', 404);
  const { rows: lines } = await tx.query(`select l.*, l.price::text as _price_halalas, l.discount::text as _discount_halalas, l.net::text as _net_halalas, l.vat::text as _vat_halalas, l.total::text as _total_halalas, l.cost::text as _cost_halalas, w.name as warehouse_name from invoice_lines l join warehouses w on w.id = l.warehouse_id where invoice_id = $1 order by line_no`, [id]);
  const entry = inv.entry_id ? await getEntry(tx, c, inv.entry_id) : null;
  // a credit sale's remaining falls with its returns and the receipts recorded against it
  const { rows: collections } = await tx.query(
    `select k.id, k.date, k.amount::text, k.ref, e.number as entry_number from invoice_collections k left join journal_entries e on e.id = k.entry_id where k.invoice_id = $1 order by k.id`, [id]);
  const remainingH = inv.kind === 'sale' ? await invoiceRemaining(tx, c, id) : BigInt(inv._total_halalas) - BigInt(inv._paid_halalas);
  return {
    collections: collections.map((k) => ({ ...k, amount: toStr(BigInt(k.amount)), date: String(k.date).slice(0, 10) })),
    id: inv.id, request_id: inv.request_id, kind: inv.kind, label: INVOICE_LABEL[inv.kind as InvoiceKind], number: inv.number, date: inv.date, branch_id: inv.branch_id, branch_name: inv.branch_name,
    party_id: inv.party_id, party_name: inv.party_name, party_phone: inv.party_phone, party_vat: inv.party_vat, party_address: inv.party_address,
    sales_rep_id: inv.sales_rep_id, sales_rep_name: inv.sales_rep_name, cost_center_id: inv.cost_center_id, cost_center_name: inv.cost_center_name,
    payment_method: inv.payment_method, ref: inv.ref, notes: inv.notes, original_invoice_number: inv.original_number,
    subtotal: sar(inv.subtotal), discount: sar(inv.discount), net: sar(inv.subtotal - inv.discount), vat: sar(inv.vat), total: sar(inv.total),
    subtotal_exact: toStr(BigInt(inv._subtotal_halalas)), discount_exact: toStr(BigInt(inv._discount_halalas)), net_exact: toStr(BigInt(inv._subtotal_halalas) - BigInt(inv._discount_halalas)), vat_exact: toStr(BigInt(inv._vat_halalas)), total_exact: toStr(BigInt(inv._total_halalas)),
    paid: sar(inv.paid), remaining: sar(Number(remainingH)), cost_total: sar(inv.cost_total),
    paid_exact: toStr(BigInt(inv._paid_halalas)), remaining_exact: toStr(remainingH), cost_total_exact: toStr(BigInt(inv._cost_halalas)),
    created_by_name: inv.created_by_name, via: inv.via, created_at: inv.created_at, entry_id: inv.entry_id, entry_number: inv.entry_number,
    zatca: { uuid: inv.zatca_uuid, icv: inv.zatca_icv, type: inv.zatca_type, status: inv.zatca_status, hash: inv.zatca_hash }, qr: inv.qr,
    lines: lines.map((l) => ({ line_no: l.line_no, item_id: l.item_id, item_code: l.item_code, item_name: l.item_name, unit_name: l.unit_name,
      warehouse_id: l.warehouse_id, warehouse_name: l.warehouse_name, qty: qty(l.qty_milli), free_qty: qty(l.free_qty_milli),
      price: sar(l.price), price_exact: toStr(BigInt(l._price_halalas)), discount_pct: l.discount_bp / 100, discount: sar(l.discount), discount_exact: toStr(BigInt(l._discount_halalas)), net: sar(l.net), net_exact: toStr(BigInt(l._net_halalas)), vat_rate_pct: l.vat_rate_bp / 100, vat: sar(l.vat), vat_exact: toStr(BigInt(l._vat_halalas)), total: sar(l.total), total_exact: toStr(BigInt(l._total_halalas)), cost_exact: toStr(BigInt(l._cost_halalas)) })),
    journal: entry ? entry.lines.map((l) => ({ account_code: l.account_code, account_name: l.account_name, debit: Number(l.debit), credit: Number(l.credit), debit_exact: l.debit, credit_exact: l.credit, party_name: l.party_name })) : [],
  };
}

export async function findInvoice(tx: Tx, c: Ctx, kind: InvoiceKind, number: number) {
  const { rows } = await tx.query('select id from invoices where company_id = $1 and kind = $2 and number = $3', [c.companyId, kind, number]);
  if (!rows.length) fail(`${INVOICE_LABEL[kind]} رقم ${number} غير موجودة`, 404);
  return getInvoice(tx, c, rows[0].id);
}

export async function invoiceNav(tx: Tx, c: Ctx, kind: InvoiceKind) {
  const { rows } = await tx.query('select number from invoices where company_id = $1 and kind = $2 order by number', [c.companyId, kind]);
  return rows.map((r) => r.number as number);
}

export async function listInvoices(tx: Tx, c: Ctx, f: { kind?: InvoiceKind; from?: string; to?: string; party_id?: number; branch_id?: number; limit?: number }) {
  const { rows } = await tx.query(
    `select i.id, i.kind, i.number, i.date, i.party_name, i.payment_method, i.total, i.vat, i.paid, i.subtotal - i.discount as net, i.cost_total,
       i.total::text as _total_halalas, i.vat::text as _vat_halalas, i.paid::text as _paid_halalas, (i.subtotal::numeric-i.discount)::text as _net_halalas, i.cost_total::text as _cost_halalas,
       b.name as branch_name, i.created_by_name, i.via
     from invoices i join branches b on b.id = i.branch_id
     where i.company_id = $1 and ($2::text is null or kind = $2) and ($3::date is null or date >= $3) and ($4::date is null or date <= $4)
       and ($5::int is null or party_id = $5) and ($6::int is null or i.branch_id = $6)
     order by date desc, number desc limit $7`,
    [c.companyId, f.kind ?? null, f.from ?? null, f.to ?? null, f.party_id ?? null, f.branch_id ?? null, cap(1) === 'all' ? null : f.limit ?? 500]);   // a paged request reads every row (limit null)
  return rows.map((r) => {
    const { _total_halalas, _vat_halalas, _paid_halalas, _net_halalas, _cost_halalas, ...publicFields } = r;
    return { ...publicFields, label: INVOICE_LABEL[r.kind as InvoiceKind], total: sar(r.total), vat: sar(r.vat), paid: sar(r.paid), remaining: sar(r.total - r.paid), net: sar(r.net), cost_total: sar(r.cost_total),
      total_exact: toStr(BigInt(_total_halalas)), vat_exact: toStr(BigInt(_vat_halalas)), paid_exact: toStr(BigInt(_paid_halalas)), remaining_exact: toStr(BigInt(_total_halalas) - BigInt(_paid_halalas)), net_exact: toStr(BigInt(_net_halalas)), cost_total_exact: toStr(BigInt(_cost_halalas)) };
  });
}

// ---- receipts against a sale invoice of this screen (spec 2026-10-21 D03) ----------------------------------------
// What a credit sale invoice still has to collect: its total, less what was paid on it, its credit returns and the
// receipts recorded against it. Read inside the caller's transaction (the invoice row is locked by the receipt).
async function invoiceRemaining(tx: Tx, c: Ctx, invoiceId: number) {
  const { rows: [r] } = await tx.query(
    `select i.total - i.paid
       - coalesce((select sum(x.total - x.paid) from invoices x where x.company_id = i.company_id and x.original_invoice_id = i.id and x.kind = 'sale_return'), 0)
       - coalesce((select sum(k.amount) from invoice_collections k where k.invoice_id = i.id), 0) as left
     from invoices i where i.id = $1 and i.company_id = $2`, [invoiceId, c.companyId]);
  return BigInt(r?.left ?? 0);
}

export async function openInvoiceReceivables(tx: Tx, c: Ctx, partyId: number) {
  requireOp(c, 'view');
  const { rows } = await tx.query(
    `select i.id, i.number, i.date, i.total::text as total from invoices i
     where i.company_id = $1 and i.party_id = $2 and i.kind = 'sale' and i.payment_method = 'credit' order by i.date, i.id`, [c.companyId, partyId]);
  const out = [];
  for (const r of rows) {
    const left = await invoiceRemaining(tx, c, r.id);
    if (left > 0n) out.push({ invoice_id: r.id, number: r.number, date: String(r.date).slice(0, 10), total: toStr(BigInt(r.total)), remaining: toStr(left) });
  }
  return out;
}

// One receipt on one invoice: cash or bank debit, the customer's control account (the one the invoice used) credit, and
// the invoice's remaining balance falls by the same amount. More than the remaining is refused, never turned into an
// advance; the same request id returns the first receipt.
export async function collectInvoice(tx: Tx, c: Ctx, invoiceId: number, input: { amount?: unknown; cash_account_id?: unknown; date?: string; ref?: string; ref_part?: string; request_id?: string }) {
  requireOp(c, 'post');
  await lockCompanyWrite(tx, c.companyId);
  const requestId = input.request_id ? String(input.request_id) : null;
  if (requestId) {
    const { rows: [ex] } = await tx.query('select k.*, e.number as entry_number from invoice_collections k left join journal_entries e on e.id = k.entry_id where k.company_id = $1 and k.request_id = $2', [c.companyId, requestId]);
    if (ex) {
      if (ex.invoice_id !== invoiceId) fail('رقم الطلب مستخدم لقبض آخر', 409, { code: 'duplicate' });
      return { id: ex.id, invoice_id: ex.invoice_id, amount: toStr(BigInt(ex.amount)), entry_number: ex.entry_number, replayed: true };
    }
  }
  const { rows: [inv] } = await tx.query('select * from invoices where id = $1 and company_id = $2 for update', [invoiceId, c.companyId]);
  if (!inv) fail('الفاتورة غير موجودة', 404, { code: 'source_missing' });
  if (inv.kind !== 'sale') fail('القبض على فاتورة مبيعات', 400, { code: 'source_not_ready' });
  const date = input.date ?? today();
  if (!isDate(date)) fail('التاريخ غير صالح', 400, { code: 'field_invalid', field: 'date' });
  if (date < String(inv.date instanceof Date ? inv.date.toISOString() : inv.date).slice(0, 10)) fail('تاريخ القبض يسبق الفاتورة', 400, { code: 'field_invalid', field: 'date' });
  const amount = BigInt(strictHalala(input.amount, 'المبلغ'));
  if (amount <= 0n) fail('المبلغ موجب', 400, { code: 'field_invalid', field: 'amount' });
  const cashId = Number(input.cash_account_id);
  const { rows: [acc] } = await tx.query('select id from accounts where id = $1 and company_id = $2 and deleted_at is null and not is_group', [cashId, c.companyId]);
  if (!acc) fail('اختر حساب الصندوق أو البنك', 400, { code: 'field_invalid', field: 'cash_account_id' });
  // the same external payment is recorded once whichever screen sends it (A04)
  const identity = paymentIdentity(input.ref, input.ref_part, cashId);
  if (identity) {
    const prior = await priorPayment(tx, c, identity);
    if (prior) {
      if (prior.source === 'invoice' && prior.document_id === invoiceId && prior.amount === amount) {
        const { rows: [ex] } = await tx.query('select k.*, e.number as entry_number from invoice_collections k left join journal_entries e on e.id = k.entry_id where k.id = $1', [prior.id]);
        return { id: ex.id, invoice_id: ex.invoice_id, amount: toStr(BigInt(ex.amount)), entry_number: ex.entry_number, replayed: true };
      }
      duplicatePayment(prior);
    }
  }
  const left = await invoiceRemaining(tx, c, invoiceId);
  if (amount > left) fail(`المبلغ يتجاوز المتبقي على الفاتورة ${toStr(left > 0n ? left : 0n)}؛ الزيادة لا تصبح مقدمًا تلقائيًا`, 409, { code: 'insufficient_remaining', field: 'amount' });
  const ctl = await partyControl(tx, c, inv.party_id, await entryControl(tx, c, inv.entry_id, inv.party_id, 'customer'));
  const entry = await postOwnedEntry(tx, c, {
    date, description: `قبض على فاتورة المبيعات ${inv.number}${input.ref ? ' — ' + String(input.ref).trim() : ''}`.slice(0, 500), purpose: 'normal', branch_id: inv.branch_id,
    reference: `collect:invoice:${inv.number}`, request_id: requestId ? `inv-collect:${requestId}` : undefined,
    lines: [{ account_id: cashId, debit: toStr(amount) }, { account_id: ctl, credit: toStr(amount), party_id: inv.party_id }],
  }, { origin: 'voucher' });
  const { rows: [k] } = await tx.query(
    `insert into invoice_collections(company_id, invoice_id, amount, date, cash_account_id, entry_id, ref, request_id, created_by, payment_identity)
     values ($1,$2,$3::bigint,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [c.companyId, invoiceId, amount.toString(), date, cashId, entry.id, input.ref ? String(input.ref).trim() : null, requestId, c.userId, identity]);
  await audit(tx, c, 'invoice.collect', 'invoice', invoiceId, { after: { amount: toStr(amount), entry: entry.number } });
  return { id: k.id, invoice_id: invoiceId, number: inv.number, amount: toStr(amount), remaining: toStr(left - amount), entry_number: entry.number, entry_id: entry.id };
}

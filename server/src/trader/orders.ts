// Purchase orders (handoff 2026-10-20, file 03). An order plans what will be bought: supplier, branch, contract units,
// quantities and prices. Saving, approving or cancelling it posts nothing, moves no stock and opens no supplier balance.
// Invoices on the purchasing engine bill an order line by its identity; only posted, unreversed invoices reduce what is
// left to bill, and receipts never do. An approved order is not edited; a copy is a new draft.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { resolveBranch } from './invoices.ts';
import { supplierDueDays, supplierOpen } from './suppliers.ts';
import { assertUsable, itemSnapshot } from './products.ts';
import { itemUnitProfile, readDecimal, toMetres } from './units.ts';
import { versionFor } from './vat.ts';
import { QTY, qty as pqty, qtyText as pqtyText, roundRatio, text } from './purchase-math.ts';
import { cap } from '../core/paging.ts';

const bad = (field: string, msg: string): never => fail(msg, 400, { field });
const DIGITS = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
export const refKey = (s: string) => DIGITS(s).normalize('NFKC').trim().replace(/\s+/g, '').toLowerCase();
const RATE = 1_000_000n;

const canRead = (c: Ctx) => hasGrant(c, 'fabric') || hasGrant(c, 'view');
function requireRead(c: Ctx) { if (!canRead(c)) fail('لا تملك صلاحية عرض أوامر الشراء', 403); }

// three-place quantity text ⇄ thousandths
const milli = (v: unknown) => {
  const s = String(v ?? '0');
  const [i, f = ''] = s.split('.');
  return BigInt(i || '0') * 1000n + BigInt((f + '000').slice(0, 3));
};
const qtyText = (m: bigint) => {
  const neg = m < 0n, a = neg ? -m : m;
  const frac = String(a % 1000n).padStart(3, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${a / 1000n}${frac ? '.' + frac : ''}`;
};
const money = (raw: unknown, field: string, label: string) => {
  const s = DIGITS(String(raw ?? '').trim());
  if (!/^\d+(\.\d{1,2})?$/.test(s)) bad(field, `${label}: مبلغ موجب حتى منزلتين`);
  const [i, f = ''] = s.split('.');
  return BigInt(i) * 100n + BigInt((f + '00').slice(0, 2));
};
const blank = (v: unknown) => v == null || String(v).trim() === '';
const str = (v: unknown, max: number, field: string, label: string) => {
  if (blank(v)) return null;
  const s = String(v).trim();
  if (s.length > max) bad(field, `${label}: حتى ${max} حرف`);
  return s;
};
const dateOrNull = (v: unknown, field: string, label: string) => {
  if (blank(v)) return null;
  if (!isDate(String(v))) bad(field, `${label}: تاريخ غير صالح`);
  return String(v);
};

// The order line's own net: round(quantity × price) − discount, in the order currency's hundredths.
// The discount is on the whole line, never per unit (PO-06: 200 × 13 − 100 = 2,500).
export const lineNet = (quantityMilli: bigint, price: bigint, discount: bigint) => roundRatio(quantityMilli * price, 1000n) - discount;

// ---------------------------------------------------------------- reading

async function suggestReference(tx: Tx, c: Ctx) {
  const { rows } = await tx.query(`select reference_key from purchase_orders where company_id = $1 and reference_key ~ '^po-\\d+$'`, [c.companyId]);
  const used = new Set(rows.map((r) => Number(r.reference_key.slice(3))));
  let n = 1;
  while (used.has(n)) n += 1;
  return `PO-${String(n).padStart(4, '0')}`;
}

// Quantities already billed on each line of an order: posted invoices that have not been reversed.
async function billed(tx: Tx, c: Ctx, orderIds: number[], exceptDocument?: number) {
  if (!orderIds.length) return new Map<number, bigint>();
  const { rows } = await tx.query(
    `select l.order_line_id, sum(l.order_quantity)::text as q from purchasing_document_lines l join pur_documents d on d.id = l.document_id
     where d.company_id = $1 and l.order_id = any($2::int[]) and d.kind = 'invoice' and d.state = 'posted' and d.reversed_by is null
       and ($3::int is null or d.id <> $3) group by l.order_line_id`, [c.companyId, orderIds, exceptDocument ?? null]);
  return new Map(rows.map((r) => [r.order_line_id as number, milli(r.q)]));
}

// The order discount already taken by posted invoices of each line (base hundredths of the order currency).
async function billedDiscount(tx: Tx, c: Ctx, orderIds: number[]) {
  if (!orderIds.length) return new Map<number, bigint>();
  const { rows } = await tx.query(
    `select l.order_line_id, sum(l.original_discount)::text as d from purchasing_document_lines l join pur_documents d on d.id = l.document_id
     where d.company_id = $1 and l.order_id = any($2::int[]) and d.kind = 'invoice' and d.state = 'posted' and d.reversed_by is null
       and l.order_quantity is not null group by l.order_line_id`, [c.companyId, orderIds]);
  return new Map(rows.map((r) => [r.order_line_id as number, BigInt(r.d)]));
}

// The order line's discount share for a quantity billed now: proportional to the quantity, and the last quantity
// takes what is left, so partial invoices add up to the order discount to the halala.
export function discountShare(line: { ordered: bigint; billed: bigint; discount: bigint; discountTaken: bigint }, now: bigint) {
  if (line.discount === 0n || now <= 0n) return 0n;
  if (line.billed + now >= line.ordered) return line.discount - line.discountTaken;
  return roundRatio(line.discount * (line.billed + now), line.ordered) - line.discountTaken;
}

// Metres received on the shipments an order is linked to, per item (bounded later by what each line ordered).
async function receivedForOrders(tx: Tx, c: Ctx, orderIds: number[]) {
  if (!orderIds.length) return new Map<string, bigint>();
  const { rows } = await tx.query(
    `select x.order_id, e.item_id, sum(e.qty)::text as q from purchase_order_shipments x
       join stock_events e on e.shipment_id = x.shipment_id and e.kind = 'receipt' and e.company_id = $1
     where x.order_id = any($2::int[]) group by x.order_id, e.item_id`, [c.companyId, orderIds]);
  return new Map(rows.map((r) => [`${r.order_id}:${r.item_id}`, BigInt(r.q)]));
}
const lineMetres = (quantity: string | null, unitSnapshot: any) => {
  const u = unitSnapshot?.unit;
  if (quantity == null || !u || u.conversion === 'variable' || !u.factor) return null;
  const exact = toMetres(qtyText(milli(quantity)), String(u.factor));
  const [i, f = ''] = exact.split('.');
  return BigInt(i) * QTY + BigInt((f + '0000').slice(0, 4)) + (f.length > 4 && Number(f[4]) >= 5 ? 1n : 0n);
};

function progressOf(lines: { ordered: bigint; billed: bigint; cancelled?: bigint }[], state: string) {
  if (state !== 'approved') return null;
  if (!lines.length) return 'unavailable';
  const due = (l: { ordered: bigint; cancelled?: bigint }) => l.ordered - (l.cancelled ?? 0n);
  const total = lines.reduce((s, l) => s + due(l), 0n);
  const done = lines.reduce((s, l) => s + (l.billed > due(l) ? due(l) : l.billed), 0n);
  if (done === 0n) return total === 0n ? 'closed' : 'unbilled';
  return lines.every((l) => l.billed >= due(l)) ? 'billed' : 'partial';
}

export async function listOrders(tx: Tx, c: Ctx, q: { q?: string; party_id?: string | number; branch_id?: string | number; currency?: string; state?: string; from?: string; to?: string; unlinked?: string; billing?: string; overdue?: string } = {}) {
  requireRead(c);
  const where = ['o.company_id = $1'];
  const args: unknown[] = [c.companyId];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
  if (q.q?.trim()) { args.push(`%${q.q.trim()}%`); const n = args.length; where.push(`(o.reference ilike $${n} or p.name ilike $${n} or p.reference ilike $${n})`); }
  if (q.party_id) add('o.party_id = ?', Number(q.party_id));
  if (q.branch_id) add('o.branch_id = ?', Number(q.branch_id));
  if (q.currency) add('o.currency = ?', String(q.currency).toUpperCase());
  if (q.state) add('o.state = ?', q.state);
  if (q.from && isDate(q.from)) add('o.date >= ?', q.from);
  if (q.to && isDate(q.to)) add('o.date <= ?', q.to);
  if (q.unlinked === '1') where.push(`not exists (select 1 from purchase_order_shipments x where x.order_id = o.id) and o.state = 'approved'`);
  const { rows } = await tx.query(
    `select o.id, o.reference, o.date, o.state, o.currency, o.route, o.expected_date, o.branch_id, b.name as branch_name,
       o.party_id, p.name as party_name, p.reference as party_reference,
       coalesce((select json_agg(json_build_object('id', s.id, 'number', s.number, 'name', s.name, 'closed', s.closed) order by s.id)
         from purchase_order_shipments x join shipments s on s.id = x.shipment_id where x.order_id = o.id), '[]') as shipments
     from purchase_orders o left join parties p on p.id = o.party_id left join branches b on b.id = o.branch_id
     where ${where.join(' and ')} order by o.date desc, o.id desc limit ${cap(200)}`, args);
  const ids = rows.map((r) => r.id as number);
  const { rows: lines } = ids.length ? await tx.query(
    'select id, order_id, item_id, kind, quantity::text, cancelled_quantity::text, price::text, discount::text, unit_snapshot from purchase_order_lines where order_id = any($1::int[])', [ids]) : { rows: [] as any[] };
  const done = await billed(tx, c, ids);
  const received = await receivedForOrders(tx, c, ids);
  const out = rows.map((r) => {
    const own = lines.filter((l) => l.order_id === r.id);
    const shaped = own.map((l) => ({ ordered: l.quantity == null ? 0n : milli(l.quantity), billed: done.get(l.id) ?? 0n, cancelled: milli(l.cancelled_quantity) }));
    const total = own.reduce((s, l) => s + (l.quantity == null || l.price == null ? 0n : lineNet(milli(l.quantity), BigInt(l.price), BigInt(l.discount))), 0n);
    // overdue: past the expected date with ordered fabric still not received on the order's shipments (cancelled
    // remainders excluded). Billing alone does not make goods arrive.
    const unreceived = own.some((l) => {
      if (l.kind !== 'fabric') return false;
      const want = lineMetres(l.quantity == null ? null : qtyText(milli(l.quantity) - milli(l.cancelled_quantity)), l.unit_snapshot);
      if (want == null || want <= 0n) return false;
      return (received.get(`${r.id}:${l.item_id}`) ?? 0n) < want;
    });
    const overdue = r.state === 'approved' && r.expected_date && String(r.expected_date).slice(0, 10) < today() && unreceived;
    return { ...r, date: String(r.date).slice(0, 10), total: text(total), billing: progressOf(shaped, r.state), overdue: !!overdue };
  });
  return out.filter((r) => (!q.billing || r.billing === q.billing) && (q.overdue !== '1' || r.overdue));
}

export async function blankOrder(tx: Tx, c: Ctx) {
  requireRead(c);
  const { rows: [b] } = await tx.query('select id from branches where company_id = $1 and active order by id limit 1', [c.companyId]);
  const { rows: [s] } = await tx.query('select payment_days from purchase_settings where company_id = $1', [c.companyId]);
  return {
    reference: await suggestReference(tx, c), date: today(), branch_id: c.branchId ?? b?.id ?? null, currency: 'SAR', rate: '1',
    terms_mode: 'supplier', terms_days: s?.payment_days ?? 30, route: 'undecided', state: 'draft', revision: 0, lines: [],
  };
}

export async function readOrder(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [o] } = await tx.query(
    `select o.*, p.name as party_name, p.reference as party_reference, b.name as branch_name, w.name as warehouse_name
     from purchase_orders o left join parties p on p.id = o.party_id left join branches b on b.id = o.branch_id
     left join warehouses w on w.id = o.warehouse_id where o.id = $1 and o.company_id = $2`, [id, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود', 404);
  const { rows: lines } = await tx.query(
    `select l.*, l.quantity::text as quantity, l.deductible_percent::text as deductible_percent, i.code as item_code, i.name_ar as item_name,
       u.name_ar as unit_name, u.key as unit_key, t.code as tax_code
     from purchase_order_lines l left join items i on i.id = l.item_id left join units u on u.id = l.unit_id
     left join tax_definitions t on t.id = l.tax_definition_id where l.order_id = $1 order by l.line_no`, [id]);
  const done = await billed(tx, c, [id]);
  const taken = await billedDiscount(tx, c, [id]);
  const received = await receivedForOrders(tx, c, [id]);
  const { rows: shipments } = await tx.query(
    `select s.id, s.number, s.name, s.closed, s.branch_id, x.linked_at from purchase_order_shipments x join shipments s on s.id = x.shipment_id
     where x.order_id = $1 order by s.id`, [id]);
  const { rows: invoices } = await tx.query(
    `select distinct d.id, d.number, d.date, d.external_ref, d.state, d.reversed_by, d.shipment_id
     from pur_documents d join purchasing_document_lines l on l.document_id = d.id where l.order_id = $1 and d.kind = 'invoice' order by d.id`, [id]);
  const shaped = lines.map((l) => {
    const ordered = l.quantity == null ? null : milli(l.quantity);
    const b = done.get(l.id) ?? 0n;
    const cancelled = milli(l.cancelled_quantity);
    const net = ordered == null || l.price == null ? null : lineNet(ordered, BigInt(l.price), BigInt(l.discount));
    const left = ordered == null ? null : ordered - b - cancelled;
    const wantMetres = l.kind === 'fabric' ? lineMetres(l.quantity, l.unit_snapshot) : null;
    return {
      id: l.id, line_no: l.line_no, kind: l.kind, item_id: l.item_id, item_code: l.item_snapshot?.sku ?? l.item_code, item_name: l.item_snapshot?.name_ar ?? l.item_name,
      unit_id: l.unit_id, unit_name: l.unit_snapshot?.unit?.name_ar ?? l.unit_name ?? l.item_snapshot?.service_unit ?? null, unit_key: l.unit_snapshot?.unit?.key ?? l.unit_key,
      quantity: l.quantity == null ? null : qtyText(milli(l.quantity)), price: l.price == null ? null : text(BigInt(l.price)), discount: text(BigInt(l.discount)),
      tax_definition_id: l.tax_definition_id, tax_code: l.tax_snapshot?.code ?? l.tax_code, tax_reason: l.tax_reason, deductible_percent: l.deductible_percent,
      planned_metres: l.planned_metres == null ? null : pqtyText(BigInt(l.planned_metres)), planned_rolls: l.planned_rolls, note: l.note, price_source: l.price_source,
      net: net == null ? null : text(net),
      billed: qtyText(b), cancelled: qtyText(cancelled), remaining: left == null ? null : qtyText(left > 0n ? left : 0n),
      discount_taken: text(taken.get(l.id) ?? 0n),
      ordered_metres: wantMetres == null ? null : pqtyText(wantMetres),
      received_metres: l.kind === 'fabric' ? pqtyText(received.get(`${id}:${l.item_id}`) ?? 0n) : null,
      item_snapshot: l.item_snapshot, unit_snapshot: l.unit_snapshot,
    };
  });
  const total = shaped.reduce((s, l) => s + (l.net == null ? 0n : money(l.net, 'net', 'net')), 0n);
  const amounts = (o.rate && o.currency !== 'SAR') ? { total_sar: text(roundRatio(total * BigInt(o.rate), RATE)) } : {};
  return {
    order: {
      ...o, date: String(o.date).slice(0, 10), valid_until: o.valid_until && String(o.valid_until).slice(0, 10), expected_date: o.expected_date && String(o.expected_date).slice(0, 10),
      rate_date: o.rate_date && String(o.rate_date).slice(0, 10), rate: rateText(BigInt(o.rate)), total: text(total), ...amounts,
      billing: progressOf(shaped.map((l) => ({ ordered: l.quantity == null ? 0n : milli(l.quantity), billed: milli(l.billed), cancelled: milli(l.cancelled) })), o.state),
    },
    lines: shaped, shipments, invoices,
    can: { edit: o.state === 'draft' && hasGrant(c, 'fabric'), approve: o.state === 'draft' && hasGrant(c, 'fabric'), cancel: o.state !== 'cancelled' && hasGrant(c, 'fabric'),
      cancel_remainder: o.state === 'approved' && hasGrant(c, 'fabric') && shaped.some((l) => l.remaining != null && milli(l.remaining) > 0n),
      invoice: o.state === 'approved' && hasGrant(c, 'fabric') && shaped.some((l) => l.remaining != null && milli(l.remaining) > 0n) },
  };
}

const rateText = (r: bigint) => {
  const frac = String(r % RATE).padStart(6, '0').replace(/0+$/, '');
  return `${r / RATE}${frac ? '.' + frac : ''}`;
};

// What is left to bill on each line, read inside the caller's transaction (the purchasing engine locks the order first).
export async function orderRemaining(tx: Tx, c: Ctx, orderId: number) {
  const { rows } = await tx.query('select id, kind, item_id, unit_id, quantity::text, cancelled_quantity::text, price::text, discount::text from purchase_order_lines where order_id = $1', [orderId]);
  const done = await billed(tx, c, [orderId]);
  const taken = await billedDiscount(tx, c, [orderId]);
  return new Map(rows.map((l) => [l.id as number, {
    kind: l.kind as string, item_id: l.item_id as number | null, unit_id: l.unit_id as number | null,
    ordered: milli(l.quantity), billed: done.get(l.id) ?? 0n,
    remaining: milli(l.quantity) - (done.get(l.id) ?? 0n) - milli(l.cancelled_quantity),
    price: l.price == null ? null : BigInt(l.price), discount: BigInt(l.discount), discountTaken: taken.get(l.id) ?? 0n,
  }]));
}

// The order an invoice bills, locked for the rest of the posting so two invoices cannot both take the last quantity.
export async function lockOrderForInvoice(tx: Tx, c: Ctx, orderId: number, invoice: { supplierId: number; branchId: number; currency: string }) {
  const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [orderId, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود');
  if (o.state !== 'approved') fail(`أمر الشراء ${o.reference} غير معتمد؛ لا يُفوتر منه`);
  if (o.party_id !== invoice.supplierId) fail(`أمر الشراء ${o.reference} لمورد آخر`);
  if (o.branch_id !== invoice.branchId) fail(`أمر الشراء ${o.reference} لفرع آخر`);
  if (o.currency !== invoice.currency) fail(`عملة الفاتورة تختلف عن عملة أمر الشراء ${o.reference} (${o.currency})`);
  const { rows: links } = await tx.query('select shipment_id from purchase_order_shipments where order_id = $1', [orderId]);
  return { order: o, shipments: links.map((l) => l.shipment_id as number), remaining: await orderRemaining(tx, c, orderId) };
}

// The ordered metres of an item that orders linked to a shipment can measure (fixed-length units only); null when no
// linked order states the item in a measurable unit.
export async function orderedMetres(tx: Tx, c: Ctx, shipmentId: number, itemId: number) {
  const { rows } = await tx.query(
    `select l.quantity::text, l.unit_snapshot from purchase_order_lines l join purchase_orders o on o.id = l.order_id
     join purchase_order_shipments x on x.order_id = o.id
     where x.shipment_id = $1 and l.item_id = $2 and o.state = 'approved' and o.company_id = $3`, [shipmentId, itemId, c.companyId]);
  let total = 0n, measured = false;
  for (const r of rows) {
    const u = r.unit_snapshot?.unit;
    if (!u || u.conversion === 'variable' || !u.factor) continue;
    const exact = toMetres(qtyText(milli(r.quantity)), String(u.factor));
    const [i, f = ''] = exact.split('.');
    total += BigInt(i) * QTY + BigInt((f + '0000').slice(0, 4)) + (f.length > 4 && Number(f[4]) >= 5 ? 1n : 0n);
    measured = true;
  }
  return measured ? total : null;
}

// ---------------------------------------------------------------- writing

export type OrderLineInput = {
  // the line's identity: kept across saves so invoices and follow-up refer to the same line
  id?: number | string | null;
  kind?: 'fabric' | 'service'; item_id?: number | string | null; unit_id?: number | string | null; quantity?: string | null; price?: string | null;
  discount?: string | null; tax_definition_id?: number | string | null; tax_reason?: string | null; deductible_percent?: string | number | null;
  planned_metres?: string | null; planned_rolls?: number | string | null; note?: string | null; price_source?: 'manual' | 'card';
};
export type OrderInput = {
  reference?: string; date?: string; party_id?: number | string | null; branch_id?: number | string | null; warehouse_id?: number | string | null;
  description?: string | null; valid_until?: string | null; expected_date?: string | null; terms_mode?: 'supplier' | 'custom'; terms_days?: number | string | null;
  currency?: string; rate?: string | number | null; route?: 'undecided' | 'direct' | 'shipment'; delivery_address?: string | null;
  payment_conditions?: string | null; delivery_conditions?: string | null; notes?: string | null; lines?: OrderLineInput[];
  revision?: number; request_id?: string;
};

function parseRate(raw: unknown, currency: string) {
  if (currency === 'SAR') return RATE;
  const s = DIGITS(String(raw ?? '').trim());
  if (!/^\d+(\.\d{1,8})?$/.test(s) || Number(s) <= 0) bad('rate', 'سعر الصرف موجب حتى 8 منازل؛ لا يُفترض 1 للعملة الأجنبية');
  const [i, f = ''] = s.split('.');
  // the engine keeps six places; the order keeps the planning rate it was typed with, rounded half up to the sixth
  const eight = BigInt(i) * 100_000_000n + BigInt((f + '00000000').slice(0, 8));
  const six = roundRatio(eight, 100n);
  if (six <= 0n) bad('rate', 'سعر الصرف موجب');
  return six;
}

// Header and lines as typed. A draft may miss what approval needs; a value that is typed must be valid.
async function normalise(tx: Tx, c: Ctx, input: OrderInput, forApproval: boolean) {
  const need = (cond: boolean, field: string, msg: string) => { if (forApproval && !cond) bad(field, msg); };
  const reference = str(input.reference, 40, 'reference', 'رقم الأمر');
  if (!reference) bad('reference', 'أدخل رقم الأمر');
  if (!isDate(input.date ?? '')) bad('date', 'تاريخ الأمر غير صالح');
  const date = input.date as string;
  const branchId = await resolveBranch(tx, c, blank(input.branch_id) ? null : Number(input.branch_id));
  if (!branchId) bad('branch_id', 'حدد الفرع');
  const partyId = blank(input.party_id) ? null : Number(input.party_id);
  need(partyId != null, 'party_id', 'اختر المورد قبل الاعتماد');
  if (partyId != null) {
    const { rows: [p] } = await tx.query(`select id from parties where id = $1 and company_id = $2 and kind = 'supplier'`, [partyId, c.companyId]);
    if (!p) bad('party_id', 'المورد غير موجود');
  }
  const warehouseId = blank(input.warehouse_id) ? null : Number(input.warehouse_id);
  if (warehouseId != null) {
    const { rows: [w] } = await tx.query('select branch_id from warehouses where id = $1 and company_id = $2', [warehouseId, c.companyId]);
    if (!w) bad('warehouse_id', 'المستودع غير موجود');
    if (w.branch_id !== branchId) bad('warehouse_id', 'المستودع المتوقع ليس من فرع الأمر');
  }
  const validUntil = dateOrNull(input.valid_until, 'valid_until', 'صالح حتى');
  const expected = dateOrNull(input.expected_date, 'expected_date', 'التسليم المتوقع');
  if (validUntil && validUntil < date) bad('valid_until', 'تاريخ الصلاحية لا يسبق تاريخ الأمر');
  if (expected && expected < date) bad('expected_date', 'التسليم المتوقع لا يسبق تاريخ الأمر');
  const termsMode = input.terms_mode === 'custom' ? 'custom' : 'supplier';
  let termsDays: number | null = null;
  if (termsMode === 'custom') {
    const s = DIGITS(String(input.terms_days ?? '').trim());
    if (!/^\d{1,4}$/.test(s) || Number(s) > 3650) bad('terms_days', 'مدة السداد عدد صحيح من 0 إلى 3650');
    termsDays = Number(s);
  } else if (partyId != null) termsDays = await supplierDueDays(tx, c, partyId);
  const currency = String(input.currency ?? 'SAR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) bad('currency', 'رمز العملة غير صالح');
  if (currency !== 'SAR') {
    const { rows: [cu] } = await tx.query('select status from currencies where company_id = $1 and code = $2', [c.companyId, currency]);
    if (!cu) bad('currency', `العملة ${currency} غير معرفة في الإعدادات`);
    if (cu.status !== 'active') bad('currency', `العملة ${currency} موقوفة للمستندات الجديدة`);
  }
  const rate = parseRate(input.rate, currency);
  const route = ['undecided', 'direct', 'shipment'].includes(String(input.route)) ? String(input.route) : 'undecided';
  const lines: any[] = [];
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  need(linesIn.length > 0, 'lines', 'أضف بندًا واحدًا على الأقل');
  for (const [i, l] of linesIn.entries()) {
    const f = (k: string) => `lines.${i}.${k}`;
    const itemId = blank(l.item_id) ? null : Number(l.item_id);
    let kind: 'fabric' | 'service' = l.kind === 'service' ? 'service' : 'fabric';
    let unitId: number | null = blank(l.unit_id) ? null : Number(l.unit_id);
    let quantity: string | null = null;
    let unitSnap: any = null;
    if (itemId != null) {
      const { rows: [it] } = await tx.query('select kind, service_unit from items where id = $1 and company_id = $2', [itemId, c.companyId]);
      if (!it) bad(f('item_id'), 'الصنف غير موجود');
      kind = it.kind === 'service' ? 'service' : 'fabric';
      if (forApproval) await assertUsable(tx, c, itemId, 'purchase', kind === 'service' ? { service: true } : { goods: true });
    }
    need(itemId != null, f('item_id'), `البند ${i + 1}: اختر الصنف أو الخدمة`);
    if (kind === 'service') {
      unitId = null;
      if (!blank(l.planned_metres) || !blank(l.planned_rolls)) bad(f('planned_metres'), `البند ${i + 1}: الخدمة لا تحمل أمتارًا أو لفات`);
      if (!blank(l.quantity)) quantity = readDecimal(l.quantity, f('quantity'), 'الكمية', { places: 3 }).text;
    } else {
      need(unitId != null, f('unit_id'), `البند ${i + 1}: اختر الوحدة`);
      if (unitId != null && itemId != null) {
        const profile = await itemUnitProfile(tx, c, itemId);
        const u = profile.units.find((x: any) => x.id === unitId);
        if (!u) bad(f('unit_id'), 'الوحدة غير موجودة');
        if (!profile.allowed_unit_ids.includes(unitId)) bad(f('unit_id'), `الوحدة «${u!.name_ar}» غير مسموحة لهذا الصنف`);
        if (forApproval && !u!.active) bad(f('unit_id'), `الوحدة «${u!.name_ar}» موقوفة للاستخدام الجديد`);
        if (!blank(l.quantity)) quantity = readDecimal(l.quantity, f('quantity'), 'الكمية', { places: Math.min(3, u!.decimals) }).text;
        unitSnap = { unit: { id: u!.id, key: u!.key, code: u!.code, name_ar: u!.name_ar, conversion: u!.conversion, factor: u!.factor, decimals: u!.decimals },
          profile: { version: profile.version } };
      } else if (!blank(l.quantity)) quantity = readDecimal(l.quantity, f('quantity'), 'الكمية', { places: 3 }).text;
    }
    need(quantity != null, f('quantity'), `البند ${i + 1}: أدخل الكمية`);
    const price = blank(l.price) ? null : money(l.price, f('price'), 'السعر');
    need(price != null, f('price'), `البند ${i + 1}: أدخل السعر`);
    const discount = blank(l.discount) ? 0n : money(l.discount, f('discount'), 'الخصم');
    if (quantity != null && price != null && discount > roundRatio(milli(quantity) * price, 1000n)) bad(f('discount'), `البند ${i + 1}: الخصم أكبر من قيمة البند`);
    const taxId = blank(l.tax_definition_id) ? null : Number(l.tax_definition_id);
    need(taxId != null, f('tax_definition_id'), `البند ${i + 1}: اختر المعالجة الضريبية`);
    let taxSnap: any = null;
    if (taxId != null) {
      // a draft keeps whatever tax was picked; approval reads the version in force on the order date
      const v = forApproval ? await versionFor(tx, c, taxId, date, 'purchase') : await draftTax(tx, c, taxId, date);
      if (v) {
        taxSnap = { code: v.definition.code, mechanism: v.definition.mechanism, version_id: v.version.id, rate: String(v.version.rate) };
        // the treatment's typed reason is optional (final fix file §10); kept on the line when written
      }
    }
    const pct = blank(l.deductible_percent) ? '100' : DIGITS(String(l.deductible_percent).trim());
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(pct) || Number(pct) > 100) bad(f('deductible_percent'), 'نسبة الخصم التقديرية بين 0 و100');
    const plannedText = blank(l.planned_metres) ? null : DIGITS(String(l.planned_metres).trim());
    if (plannedText != null && !/^\d+(\.\d{1,4})?$/.test(plannedText)) bad(f('planned_metres'), 'الأمتار المخططة حتى أربع منازل');
    const plannedMetres = plannedText == null ? null : pqty(plannedText);
    if (plannedMetres === 0n) bad(f('planned_metres'), 'الأمتار المخططة موجبة');
    const plannedRolls = blank(l.planned_rolls) ? null : Number(DIGITS(String(l.planned_rolls)));
    if (plannedRolls != null && (!Number.isInteger(plannedRolls) || plannedRolls <= 0)) bad(f('planned_rolls'), 'اللفات المخططة عدد صحيح موجب');
    lines.push({
      id: blank(l.id) ? null : Number(l.id),
      kind, item_id: itemId, unit_id: unitId, quantity, price, discount, tax_definition_id: taxId, tax_reason: str(l.tax_reason, 1000, f('tax_reason'), 'سبب المعالجة'),
      deductible_percent: pct, planned_metres: plannedMetres, planned_rolls: plannedRolls, note: str(l.note, 1000, f('note'), 'وصف البند'),
      price_source: l.price_source === 'card' ? 'card' : 'manual', unit_snapshot: unitSnap, tax_snapshot: taxSnap,
      item_snapshot: itemId != null ? await itemSnapshot(tx, c, itemId) : null,
    });
  }
  if (forApproval && partyId != null) await supplierOpen(tx, c, partyId, branchId);
  return {
    reference: reference!, reference_key: refKey(reference!), date, branch_id: branchId, party_id: partyId, warehouse_id: warehouseId,
    description: str(input.description, 2000, 'description', 'الوصف'), valid_until: validUntil, expected_date: expected,
    terms_mode: termsMode, terms_days: termsDays, currency, rate, route,
    delivery_address: str(input.delivery_address, 1000, 'delivery_address', 'عنوان التسليم'),
    payment_conditions: str(input.payment_conditions, 2000, 'payment_conditions', 'شروط السداد'),
    delivery_conditions: str(input.delivery_conditions, 2000, 'delivery_conditions', 'شروط التسليم'),
    notes: str(input.notes, 4000, 'notes', 'الملاحظات'), lines,
  };
}

// The tax a draft line names, read without failing the save: a stopped or undated definition is caught at approval.
async function draftTax(tx: Tx, c: Ctx, taxId: number, on: string) {
  const { rows: [d] } = await tx.query('select * from tax_definitions where id = $1 and company_id = $2', [taxId, c.companyId]);
  if (!d) bad('tax_definition_id', 'تعريف الضريبة غير موجود');
  const { rows: [v] } = await tx.query('select * from tax_definition_versions where definition_id = $1 and effective_from <= $2 order by effective_from desc limit 1', [taxId, on]);
  return v ? { definition: d, version: v } : null;
}

// Lines keep their identity: a line sent with its id is updated, a new one is inserted, a dropped one is deleted.
async function writeLines(tx: Tx, c: Ctx, orderId: number, lines: any[]) {
  const { rows: had } = await tx.query('select id from purchase_order_lines where order_id = $1', [orderId]);
  const existing = new Set(had.map((r) => r.id as number));
  for (const l of lines) if (l.id != null && !existing.has(l.id)) bad('lines', 'بند لا يخص هذا الأمر');
  const kept = new Set(lines.filter((l) => l.id != null).map((l) => l.id as number));
  const gone = [...existing].filter((id) => !kept.has(id));
  if (gone.length) await tx.query('delete from purchase_order_lines where id = any($1::int[])', [gone]);
  // line numbers move through a free range first so the unique (order, line_no) never collides mid-way
  await tx.query('update purchase_order_lines set line_no = line_no + 100000 where order_id = $1', [orderId]);
  for (const [i, l] of lines.entries()) {
    const values = [l.kind, l.item_id, l.unit_id, l.quantity, l.price?.toString() ?? null, l.discount.toString(), l.tax_definition_id, l.tax_reason,
      l.deductible_percent, l.planned_metres?.toString() ?? null, l.planned_rolls, l.note, l.price_source,
      l.item_snapshot && JSON.stringify(l.item_snapshot), l.unit_snapshot && JSON.stringify(l.unit_snapshot), l.tax_snapshot && JSON.stringify(l.tax_snapshot)];
    if (l.id != null) {
      await tx.query(
        `update purchase_order_lines set line_no = $2, kind = $3, item_id = $4, unit_id = $5, quantity = $6::numeric, price = $7::bigint, discount = $8::bigint,
           tax_definition_id = $9, tax_reason = $10, deductible_percent = $11::numeric, planned_metres = $12::bigint, planned_rolls = $13, note = $14,
           price_source = $15, item_snapshot = $16, unit_snapshot = $17, tax_snapshot = $18 where id = $1`, [l.id, i + 1, ...values]);
    } else {
      await tx.query(
        `insert into purchase_order_lines(company_id, order_id, line_no, kind, item_id, unit_id, quantity, price, discount, tax_definition_id, tax_reason,
           deductible_percent, planned_metres, planned_rolls, note, price_source, item_snapshot, unit_snapshot, tax_snapshot)
         values ($1,$2,$3,$4,$5,$6,$7::numeric,$8::bigint,$9::bigint,$10,$11,$12::numeric,$13::bigint,$14,$15,$16,$17,$18,$19)`,
        [c.companyId, orderId, i + 1, ...values]);
    }
  }
}

async function referenceFree(tx: Tx, c: Ctx, key: string, exceptId: number | null) {
  const { rows: [dup] } = await tx.query('select id from purchase_orders where company_id = $1 and reference_key = $2 and ($3::int is null or id <> $3)', [c.companyId, key, exceptId]);
  if (dup) bad('reference', 'رقم الأمر مستخدم؛ اختر رقمًا آخر');
}

// Save a draft (new or existing). The revision guards against a stale screen overwriting a newer save.
export async function saveOrder(tx: Tx, c: Ctx, input: OrderInput, id?: number) {
  requireOp(c, 'fabric');
  if (input.request_id && !id) {
    const { rows: [again] } = await tx.query('select id from purchase_orders where company_id = $1 and request_id = $2', [c.companyId, String(input.request_id)]);
    if (again) return readOrder(tx, c, again.id);
  }
  const n = await normalise(tx, c, input, false);
  if (id) {
    const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!o) fail('أمر الشراء غير موجود', 404);
    if (o.state !== 'draft') fail('الأمر المعتمد أو الملغى لا يُعدل؛ انسخه إلى مسودة جديدة', 409);
    if (input.revision != null && Number(input.revision) !== o.revision) fail('حُفظ هذا الأمر من شاشة أخرى بعد فتحك له؛ أعد فتحه قبل الحفظ', 409);
    await referenceFree(tx, c, n.reference_key, id);
    await tx.query(
      `update purchase_orders set reference=$3, reference_key=$4, date=$5, party_id=$6, branch_id=$7, warehouse_id=$8, description=$9, valid_until=$10,
         expected_date=$11, terms_mode=$12, terms_days=$13, currency=$14, rate=$15::bigint, rate_date=$5, route=$16, delivery_address=$17,
         payment_conditions=$18, delivery_conditions=$19, notes=$20, revision = revision + 1, updated_by=$21, updated_at=now()
       where id = $1 and company_id = $2`,
      [id, c.companyId, n.reference, n.reference_key, n.date, n.party_id, n.branch_id, n.warehouse_id, n.description, n.valid_until, n.expected_date,
        n.terms_mode, n.terms_days, n.currency, n.rate.toString(), n.route, n.delivery_address, n.payment_conditions, n.delivery_conditions, n.notes, c.userId]);
    await writeLines(tx, c, id, n.lines);
    await audit(tx, c, 'purchase_order.edit', 'purchase_order', id, { after: { reference: n.reference, lines: n.lines.length } });
    return readOrder(tx, c, id);
  }
  await referenceFree(tx, c, n.reference_key, null);
  const { rows: [row] } = await tx.query(
    `insert into purchase_orders(company_id, reference, reference_key, date, party_id, branch_id, warehouse_id, description, valid_until, expected_date,
       terms_mode, terms_days, currency, rate, rate_date, route, delivery_address, payment_conditions, delivery_conditions, notes, request_id, created_by, updated_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::bigint,$4,$15,$16,$17,$18,$19,$20,$21,$21) returning id`,
    [c.companyId, n.reference, n.reference_key, n.date, n.party_id, n.branch_id, n.warehouse_id, n.description, n.valid_until, n.expected_date,
      n.terms_mode, n.terms_days, n.currency, n.rate.toString(), n.route, n.delivery_address, n.payment_conditions, n.delivery_conditions, n.notes,
      input.request_id ? String(input.request_id) : null, c.userId]);
  await writeLines(tx, c, row.id, n.lines);
  await audit(tx, c, 'purchase_order.create', 'purchase_order', row.id, { after: { reference: n.reference, lines: n.lines.length } });
  return readOrder(tx, c, row.id);
}

// Approve the saved draft as it is: every source is read again; a card, unit or tax that changed since the save is
// taken from its current state into the snapshot only after the user saved it again (the revision must match).
export async function approveOrder(tx: Tx, c: Ctx, id: number, input: { revision?: number } = {}) {
  requireOp(c, 'fabric');
  const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود', 404);
  if (o.state !== 'draft') fail('الأمر ليس مسودة', 409);
  if (input.revision != null && Number(input.revision) !== o.revision) fail('تغير الأمر بعد فتحه؛ أعد فتحه وراجعه قبل الاعتماد', 409);
  const { rows: lines } = await tx.query('select *, quantity::text as quantity, deductible_percent::text as deductible_percent from purchase_order_lines where order_id = $1 order by line_no', [id]);
  const asInput: OrderInput = {
    reference: o.reference, date: String(o.date).slice(0, 10), party_id: o.party_id, branch_id: o.branch_id, warehouse_id: o.warehouse_id,
    description: o.description, valid_until: o.valid_until && String(o.valid_until).slice(0, 10), expected_date: o.expected_date && String(o.expected_date).slice(0, 10),
    terms_mode: o.terms_mode, terms_days: o.terms_days, currency: o.currency, rate: rateText(BigInt(o.rate)), route: o.route,
    lines: lines.map((l) => ({ id: l.id, kind: l.kind, item_id: l.item_id, unit_id: l.unit_id, quantity: l.quantity, price: l.price == null ? null : text(BigInt(l.price)),
      discount: text(BigInt(l.discount)), tax_definition_id: l.tax_definition_id, tax_reason: l.tax_reason, deductible_percent: l.deductible_percent,
      planned_metres: l.planned_metres == null ? null : pqtyText(BigInt(l.planned_metres)), planned_rolls: l.planned_rolls, note: l.note, price_source: l.price_source })),
  };
  const n = await normalise(tx, c, asInput, true);
  // the snapshots must still describe what was saved; a changed card means the user reviews and saves again (PO-09)
  for (const [i, l] of n.lines.entries()) {
    const was = lines[i];
    const unitSig = (u: any) => (u ? [u.id, u.code, u.name_ar, u.conversion, String(u.factor ?? ''), Number(u.decimals)].join('|') : '');
    if (was.unit_snapshot && unitSig(was.unit_snapshot.unit) !== unitSig(l.unit_snapshot?.unit))
      fail(`البند ${i + 1}: تغيرت الوحدة «${was.unit_snapshot.unit.name_ar}» بعد الحفظ؛ راجع البند واحفظ الأمر ثم اعتمده`, 409);
    if (was.tax_snapshot && l.tax_snapshot && was.tax_snapshot.version_id !== l.tax_snapshot.version_id)
      fail(`البند ${i + 1}: تغيرت نسخة الضريبة بعد الحفظ؛ احفظ الأمر من جديد ثم اعتمده`, 409);
  }
  await writeLines(tx, c, id, n.lines);
  const { rows: [snap] } = await tx.query(
    `select p.name as party_name, p.reference as party_reference, p.billing->>'legalName' as legal_name, p.vat_number, b.name as branch_name, w.name as warehouse_name
     from purchase_orders o left join parties p on p.id = o.party_id left join branches b on b.id = o.branch_id left join warehouses w on w.id = o.warehouse_id
     where o.id = $1`, [id]);
  await tx.query(
    `update purchase_orders set state = 'approved', terms_days = $3, snapshot = $4, approved_by = $5, approved_at = now(), revision = revision + 1
     where id = $1 and company_id = $2`, [id, c.companyId, n.terms_days, JSON.stringify(snap), c.userId]);
  await audit(tx, c, 'purchase_order.approve', 'purchase_order', id, { after: { reference: o.reference } });
  return readOrder(tx, c, id);
}

// Cancelling needs a reason and is refused while an invoice bills the order or an open shipment still carries it.
// The identity is the order id itself, so no reference form escapes the guard (BLOCK-05 / PO-13).
export async function cancelOrder(tx: Tx, c: Ctx, id: number, input: { reason?: string; revision?: number }) {
  requireOp(c, 'fabric');
  const reason = String(input.reason ?? '').trim();
  if (!reason) bad('reason', 'اذكر سبب الإلغاء');
  const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود', 404);
  if (o.state === 'cancelled') fail('الأمر ملغى سابقًا', 409);
  if (input.revision != null && Number(input.revision) !== o.revision) fail('تغير الأمر بعد فتحه؛ أعد فتحه', 409);
  const { rows: inv } = await tx.query(
    `select distinct d.number from purchasing_document_lines l join pur_documents d on d.id = l.document_id
     where l.order_id = $1 and d.kind = 'invoice' and d.reversed_by is null`, [id]);
  if (inv.length) fail(`لا يُلغى الأمر: مفوتر في فاتورة المشتريات ${inv.map((r) => r.number).join('، ')}. سياسة إلغاء المتبقي غير معتمدة بعد`, 409);
  const { rows: drafts } = await tx.query(
    `select id from pur_drafts where company_id = $1 and kind = 'invoice' and body->>'order_id' = $2::text and posted_document_id is null`, [c.companyId, id]);
  if (drafts.length) fail('لا يُلغى الأمر: توجد مسودة فاتورة مبنية عليه؛ احذفها أولًا', 409);
  const { rows: open } = await tx.query(
    `select s.number from purchase_order_shipments x join shipments s on s.id = x.shipment_id where x.order_id = $1 and not s.closed`, [id]);
  if (open.length) fail(`لا يُلغى الأمر: مرتبط بالشحنة المفتوحة ${open.map((r) => r.number).join('، ')}؛ افصل الربط أولًا`, 409);
  await tx.query(`update purchase_orders set state = 'cancelled', cancel_reason = $3, cancelled_by = $4, cancelled_at = now(), revision = revision + 1 where id = $1 and company_id = $2`,
    [id, c.companyId, reason, c.userId]);
  await audit(tx, c, 'purchase_order.cancel', 'purchase_order', id, { reason, before: { state: o.state } });
  return readOrder(tx, c, id);
}

// What is left to bill on an approved order is cancelled with a reason; what was billed (and received) stays, and the
// order leaves the open list. Invoices already posted are not touched; a draft invoice on the order must go first.
export async function cancelRemainder(tx: Tx, c: Ctx, id: number, input: { reason?: string; revision?: number }) {
  requireOp(c, 'fabric');
  const reason = String(input.reason ?? '').trim();
  if (!reason) bad('reason', 'اذكر سبب إلغاء المتبقي');
  const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود', 404);
  if (o.state !== 'approved') fail('إلغاء المتبقي لأمر معتمد فقط', 409);
  if (input.revision != null && Number(input.revision) !== o.revision) fail('تغير الأمر بعد فتحه؛ أعد فتحه', 409);
  const { rows: drafts } = await tx.query(
    `select id from pur_drafts where company_id = $1 and kind = 'invoice' and body->>'order_id' = $2::text and posted_document_id is null`, [c.companyId, id]);
  if (drafts.length) fail('توجد مسودة فاتورة على هذا الأمر؛ رحّلها أو احذفها قبل إلغاء المتبقي', 409);
  const left = await orderRemaining(tx, c, id);
  const moved: { line_id: number; quantity: string }[] = [];
  for (const [lineId, l] of left) {
    if (l.remaining <= 0n) continue;
    await tx.query('update purchase_order_lines set cancelled_quantity = cancelled_quantity + $2::numeric where id = $1', [lineId, qtyText(l.remaining)]);
    moved.push({ line_id: lineId, quantity: qtyText(l.remaining) });
  }
  if (!moved.length) fail('لا متبقي للفوترة على هذا الأمر', 409);
  await tx.query(`update purchase_orders set remainder_cancelled_at = now(), remainder_cancelled_by = $3, remainder_cancel_reason = $4, revision = revision + 1
    where id = $1 and company_id = $2`, [id, c.companyId, c.userId, reason]);
  await audit(tx, c, 'purchase_order.cancel_remainder', 'purchase_order', id, { reason, after: { cancelled: moved } });
  return readOrder(tx, c, id);
}

// A copy is a new draft with a new reference and new line identities; it remembers where it came from.
export async function copyOrder(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const src = await readOrder(tx, c, id);
  const o = src.order;
  const input: OrderInput = {
    reference: await suggestReference(tx, c), date: o.date, party_id: o.party_id, branch_id: o.branch_id, warehouse_id: o.warehouse_id, description: o.description,
    valid_until: o.valid_until, expected_date: o.expected_date, terms_mode: o.terms_mode, terms_days: o.terms_days, currency: o.currency, rate: o.rate, route: o.route,
    delivery_address: o.delivery_address, payment_conditions: o.payment_conditions, delivery_conditions: o.delivery_conditions, notes: o.notes,
    lines: src.lines.map((l) => ({ kind: l.kind, item_id: l.item_id, unit_id: l.unit_id, quantity: l.quantity, price: l.price, discount: l.discount,
      tax_definition_id: l.tax_definition_id, tax_reason: l.tax_reason, deductible_percent: l.deductible_percent, planned_metres: l.planned_metres,
      planned_rolls: l.planned_rolls, note: l.note, price_source: l.price_source as 'manual' | 'card' })),
  };
  const made = await saveOrder(tx, c, input);
  await tx.query('update purchase_orders set copied_from = $2 where id = $1', [made.order.id, id]);
  return readOrder(tx, c, made.order.id);
}

export async function deleteDraftOrder(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [o] } = await tx.query('select state from purchase_orders where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود', 404);
  if (o.state !== 'draft') fail('تُحذف المسودة فقط؛ الأمر المعتمد يُلغى بسبب', 409);
  const { rows: refs } = await tx.query('select 1 from purchase_orders where copied_from = $1 limit 1', [id]);
  if (refs.length) await tx.query('update purchase_orders set copied_from = null where copied_from = $1', [id]);
  await tx.query('delete from purchase_order_shipments where order_id = $1', [id]);
  await tx.query('delete from purchase_order_lines where order_id = $1', [id]);
  await tx.query('delete from purchase_orders where id = $1', [id]);
  await audit(tx, c, 'purchase_order.delete', 'purchase_order', id, {});
  return { ok: true };
}

// ---------------------------------------------------------------- shipments

// Linking is not billing: an approved order of the shipment's branch joins an open shipment once. A shipment opened
// for one supplier only takes that supplier's orders; a shipment without a supplier takes several.
export async function linkOrderShipment(tx: Tx, c: Ctx, input: { order_id?: number | string; shipment_id?: number | string; revision?: number }) {
  requireOp(c, 'fabric');
  const orderId = Number(input.order_id), shipmentId = Number(input.shipment_id);
  const { rows: [o] } = await tx.query('select * from purchase_orders where id = $1 and company_id = $2 for update', [orderId, c.companyId]);
  if (!o) fail('أمر الشراء غير موجود');
  if (o.state !== 'approved') fail('يُربط الأمر المعتمد فقط بالشحنة');
  if (input.revision != null && Number(input.revision) !== o.revision) fail('تغير الأمر بعد اختياره؛ أعد الاختيار', 409);
  const { rows: [s] } = await tx.query('select * from shipments where id = $1 and company_id = $2 for update', [shipmentId, c.companyId]);
  if (!s) fail('الشحنة غير موجودة');
  if (s.closed) fail('الشحنة مقفلة');
  if (s.branch_id !== o.branch_id) fail('الشحنة من فرع آخر غير فرع الأمر');
  if (s.supplier_id && s.supplier_id !== o.party_id) fail('الشحنة مفتوحة لمورد آخر؛ افتح شحنة متعددة الموردين (بلا مورد على الرأس)');
  await supplierOpen(tx, c, o.party_id, o.branch_id);
  const remaining = await orderRemaining(tx, c, orderId);
  if (![...remaining.values()].some((r) => r.remaining > 0n)) fail('الأمر مفوتر بالكامل؛ لا يُربط بشحنة جديدة');
  const { rowCount } = await tx.query(
    `insert into purchase_order_shipments(company_id, order_id, shipment_id, order_revision, linked_by) values ($1,$2,$3,$4,$5) on conflict do nothing`,
    [c.companyId, orderId, shipmentId, o.revision, c.userId]);
  if (!rowCount) fail('الأمر مرتبط بهذه الشحنة سابقًا', 409);
  await tx.query(`insert into shipment_events(company_id, shipment_id, action, after, created_by) values ($1,$2,'link_order',$3,$4)`,
    [c.companyId, shipmentId, JSON.stringify({ order_id: orderId, reference: o.reference }), c.userId]);
  if (o.route === 'undecided') await tx.query(`update purchase_orders set route = 'shipment' where id = $1`, [orderId]);
  return { order_id: orderId, shipment_id: shipmentId };
}

export async function unlinkOrderShipment(tx: Tx, c: Ctx, input: { order_id?: number | string; shipment_id?: number | string; reason?: string }) {
  requireOp(c, 'fabric');
  const orderId = Number(input.order_id), shipmentId = Number(input.shipment_id);
  const reason = String(input.reason ?? '').trim();
  if (!reason) bad('reason', 'اذكر سبب فصل الأمر عن الشحنة');
  const { rows: [s] } = await tx.query('select closed from shipments where id = $1 and company_id = $2 for update', [shipmentId, c.companyId]);
  if (!s) fail('الشحنة غير موجودة');
  if (s.closed) fail('الشحنة مقفلة');
  const { rows: used } = await tx.query(
    `select 1 from purchasing_document_lines l join pur_documents d on d.id = l.document_id
     where l.order_id = $1 and d.shipment_id = $2 and d.reversed_by is null limit 1`, [orderId, shipmentId]);
  if (used.length) fail('لا يُفصل الأمر: فاتورة منه مرتبطة بهذه الشحنة');
  const { rowCount } = await tx.query('delete from purchase_order_shipments where order_id = $1 and shipment_id = $2 and company_id = $3', [orderId, shipmentId, c.companyId]);
  if (!rowCount) fail('الأمر غير مرتبط بهذه الشحنة');
  await tx.query(`insert into shipment_events(company_id, shipment_id, action, reason, before, created_by) values ($1,$2,'unlink_order',$3,$4,$5)`,
    [c.companyId, shipmentId, reason, JSON.stringify({ order_id: orderId }), c.userId]);
  return { ok: true };
}

// ---------------------------------------------------------------- suggestions

// The card's purchase price for this unit, in SAR before tax. Never for a foreign-currency order or a tax-inclusive price.
export async function suggestPrice(tx: Tx, c: Ctx, q: { item_id?: string | number; unit_id?: string | number; currency?: string }) {
  requireRead(c);
  const itemId = Number(q.item_id);
  const { rows: [i] } = await tx.query('select kind, service_purchase_price, service_purchase_includes_tax, purchase_tax_id from items where id = $1 and company_id = $2', [itemId, c.companyId]);
  if (!i) fail('الصنف غير موجود', 404);
  const currency = String(q.currency ?? 'SAR').toUpperCase();
  const out: { price: string | null; tax_definition_id: number | null; note: string | null } = { price: null, tax_definition_id: i.purchase_tax_id ?? null, note: null };
  if (currency !== 'SAR') { out.note = 'سعر البطاقة بالريال؛ أدخل سعر التعاقد بعملة الأمر'; return out; }
  if (i.kind === 'service') {
    if (i.service_purchase_price == null) return out;
    if (i.service_purchase_includes_tax) { out.note = 'سعر البطاقة شامل الضريبة؛ أدخل السعر قبل الضريبة'; return out; }
    out.price = text(BigInt(i.service_purchase_price));
    return out;
  }
  const { rows: [p] } = await tx.query('select purchase_price, purchase_includes_tax from item_prices where item_id = $1 and unit_id = $2 and company_id = $3',
    [itemId, Number(q.unit_id), c.companyId]);
  if (!p || p.purchase_price == null) return out;
  if (p.purchase_includes_tax) { out.note = 'سعر البطاقة شامل الضريبة؛ أدخل السعر قبل الضريبة'; return out; }
  out.price = text(BigInt(p.purchase_price));
  return out;
}

// What a purchase invoice can fill in once the supplier is chosen: the supplier's dealing currency, its payment days
// (its own or the purchasing default) and whether it is local or foreign. Suggestions only; the invoice decides.
export async function supplierDefaults(tx: Tx, c: Ctx, q: { party_id?: string | number }) {
  requireRead(c);
  const { rows: [p] } = await tx.query(`select id, name, scope, currency, vat_number, terms_mode, stopped from parties where id = $1 and company_id = $2 and kind = 'supplier'`,
    [Number(q.party_id), c.companyId]);
  if (!p) fail('المورد غير موجود', 404);
  return { id: p.id, name: p.name, scope: p.scope ?? 'local', currency: p.currency ?? 'SAR', vat_number: p.vat_number ?? null, stopped: !!p.stopped,
    terms_days: await supplierDueDays(tx, c, p.id), terms_source: p.terms_mode === 'custom' ? 'supplier' : 'settings' };
}

// What a purchase line can fill in once its item is chosen: the units it may be bought in (with metres per unit), its
// purchase unit, and a price for the chosen unit. The price is this supplier's last invoiced price for the same item,
// unit and currency; failing that, the card's purchase price (SAR, before tax). The supplier's invoice stays the source
// of the price actually posted.
export async function lineDefaults(tx: Tx, c: Ctx, q: { item_id?: string | number; unit_id?: string | number; party_id?: string | number; currency?: string }) {
  requireRead(c);
  const itemId = Number(q.item_id);
  const profile = await itemUnitProfile(tx, c, itemId);
  const units = profile.units.filter((u: any) => profile.allowed_unit_ids.includes(u.id) && u.active)
    .map((u: any) => ({ id: u.id, key: u.key, name_ar: u.name_ar, conversion: u.conversion, factor: u.factor == null ? null : String(u.factor), decimals: u.decimals }));
  const unitId = Number(q.unit_id) || (units.some((u) => u.id === profile.purchase_unit_id) ? profile.purchase_unit_id : units[0]?.id ?? null);
  const currency = String(q.currency ?? 'SAR').toUpperCase();
  const card = await suggestPrice(tx, c, { item_id: itemId, unit_id: unitId ?? undefined, currency });
  let last: { price: string; date: string; number: number } | null = null;
  if (q.party_id && unitId) {
    const { rows: [r] } = await tx.query(
      `select round(l.original_net::numeric / nullif((l.unit_snapshot->>'quantity')::numeric, 0))::bigint::text as price, d.date::text as date, d.number
       from purchasing_document_lines l join pur_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state = 'posted' and d.party_id = $2 and d.currency = $3 and l.item_id = $4
         and (l.unit_snapshot->'unit'->>'id')::int = $5 and (l.unit_snapshot->>'quantity')::numeric > 0
       order by d.date desc, d.id desc limit 1`, [c.companyId, Number(q.party_id), currency, itemId, unitId]);
    if (r?.price != null) last = { price: text(BigInt(r.price)), date: r.date.slice(0, 10), number: r.number };
  }
  // none in this unit: this supplier's last price in another length unit, converted by metres (yard ↔ metre); never a roll
  let converted: string | null = null;
  const target = units.find((u) => u.id === unitId);
  const perMetre = (u: { conversion: string; factor: string | null } | undefined) => (!u ? null : u.conversion === 'base' ? 1 : u.conversion === 'fixed' && u.factor ? Number(u.factor) : null);
  if (!last && q.party_id && perMetre(target)) {
    const { rows } = await tx.query(
      `select l.original_net::text as net, (l.unit_snapshot->>'quantity') as qty, l.unit_snapshot->'unit' as unit, d.date::text as date, d.number
       from purchasing_document_lines l join pur_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state = 'posted' and d.party_id = $2 and d.currency = $3 and l.item_id = $4
         and l.unit_snapshot is not null and (l.unit_snapshot->>'quantity')::numeric > 0
       order by d.date desc, d.id desc limit 1`, [c.companyId, Number(q.party_id), currency, itemId]);
    const r = rows[0], from = r && perMetre(r.unit);
    if (r && from) {
      // price per target unit = net ÷ quantity × (metres per target ÷ metres per source), to the halala
      const price = Math.round((Number(r.net) / Number(r.qty)) * (perMetre(target)! / from));
      last = { price: text(BigInt(price)), date: r.date.slice(0, 10), number: r.number };
      converted = r.unit.name_ar;
    }
  }
  return { units, unit_id: unitId, purchase_unit_id: profile.purchase_unit_id, tax_definition_id: card.tax_definition_id,
    price: last?.price ?? card.price, source: last ? 'last' : card.price ? 'card' : null, last, converted, note: last ? null : card.note };
}

// Orders the invoice screen can bill: approved, this supplier, with something left.
export async function billableOrders(tx: Tx, c: Ctx, q: { party_id?: string | number; branch_id?: string | number }) {
  requireRead(c);
  const { rows } = await tx.query(
    `select o.id, o.reference, o.date, o.currency, o.branch_id from purchase_orders o where o.company_id = $1 and o.party_id = $2 and o.state = 'approved'
       and ($3::int is null or o.branch_id = $3) order by o.date desc, o.id desc`, [c.companyId, Number(q.party_id), q.branch_id ? Number(q.branch_id) : null]);
  const out = [];
  for (const r of rows) {
    const rem = await orderRemaining(tx, c, r.id);
    if ([...rem.values()].some((x) => x.remaining > 0n)) out.push({ ...r, date: String(r.date).slice(0, 10) });
  }
  return out;
}

export { qtyText, milli };

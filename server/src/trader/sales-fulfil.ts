// Sales fulfilment additions (handoff 2026-10-21, file 02 — FUL): roll reservations, dispatch to the company's owned
// in-transit place, delivery parts that prove control, bringing back what was not delivered, physical customer returns
// (sound, quarantined or damaged) and samples. Every movement goes through the one stock engine: the value follows the
// company-wide moving average, roll choice is physical tracking only, and each event posts once.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today } from '../core/audit.ts';
import { roundRatio } from './purchase-math.ts';
import { exitCostsNow, relocateMetres, returnMetres, roleAccount, rollAvailability, sellMetres } from './purchasing.ts';
import { postDoc, side, type Line } from './sales.ts';
import {
  D, bad, blank, dec8, dec8Text, fromNumeric, money, moneyText, metresText, QTY, dateOf, day, textOrNull, baseOf, isRoll, toEngine, partOf,
  nextRef, hashOf, replayed, requestOf, customerFor, branchFor, warehouseFor, requireRead, requireWrite, salesAccount, revenueAccount, rateBpOf, saleTax, salesSettings,
} from './sales-common.ts';
import { orderProgress, releaseReservationRows } from './sales-commercial.ts';
import { cap } from '../core/paging.ts';

type Pick = { roll_id: number; metres: bigint };
const mtrIn = (raw: unknown, field: string, label: string) => toEngine(dec8(raw, field, label, { places: 4 }));
function picksOf(raw: unknown, field: string): Pick[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<number, bigint>();
  for (const [i, p] of (raw as any[]).entries()) {
    if (blank(p?.metres) && blank(p?.roll_id)) continue;
    const id = Number(p.roll_id);
    if (!Number.isInteger(id) || id <= 0) bad(`${field}.${i}.roll_id`, 'اختر اللفة');
    out.set(id, (out.get(id) ?? 0n) + mtrIn(p.metres, `${field}.${i}.metres`, 'طول الجزء'));
  }
  return [...out.entries()].map(([roll_id, metres]) => ({ roll_id, metres }));
}
const picksText = (p: Pick[]) => p.map((x) => ({ roll_id: x.roll_id, metres: metresText(x.metres) }));
// the contract quantity a number of metres of a line stands for, cumulatively, so parts add up to the line
const qtyFor = (contract: bigint, metres: bigint, prior: bigint, now: bigint) => partOf(contract, metres, prior, now);

// ================================================================ availability (FUL03 roll picker)

export async function availability(tx: Tx, c: Ctx, q: { item_id?: unknown; warehouse_id?: unknown; reservation_id?: unknown }) {
  requireRead(c);
  const itemId = Number(q.item_id), warehouseId = Number(q.warehouse_id);
  if (!itemId || !warehouseId) bad('item_id', 'حدد الصنف والمستودع');
  const a = await rollAvailability(tx, c, itemId, warehouseId, blank(q.reservation_id) ? null : Number(q.reservation_id));
  const { rows: [v] } = await tx.query('select qty::text, value::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const held = a.rolls.filter((r) => r.status === 'quarantine').reduce((s, r) => s + r.length, 0n);
  const reserved = a.rolls.reduce((s, r) => s + r.reserved, 0n);
  return {
    place: metresText(a.place), untracked: metresText(a.untracked), held: metresText(held), reserved_others: metresText(reserved),
    free: metresText(a.place - held - reserved > 0n ? a.place - held - reserved : 0n),
    company: { qty: metresText(BigInt(v?.qty ?? 0)), value: moneyText(BigInt(v?.value ?? 0)) },
    rolls: a.rolls.map((r) => ({ id: r.id, barcode: r.barcode, status: r.status, shipment: r.shipment, length: metresText(r.length), reserved_others: metresText(r.reserved),
      mine: metresText(r.mine), free: metresText(r.free) })),
  };
}
// a visible, editable proposal of free roll lengths (never a cost decision)
export async function suggestRolls(tx: Tx, c: Ctx, q: { item_id?: unknown; warehouse_id?: unknown; metres?: unknown; reservation_id?: unknown }) {
  requireRead(c);
  const want = mtrIn(q.metres, 'metres', 'الأمتار');
  const a = await rollAvailability(tx, c, Number(q.item_id), Number(q.warehouse_id), blank(q.reservation_id) ? null : Number(q.reservation_id));
  let need = want;
  const picks: { roll_id: number; barcode: string; metres: string }[] = [];
  for (const r of a.rolls) {
    if (need <= 0n) break;
    const can = (blank(q.reservation_id) ? r.free : r.free + r.mine);
    if (can <= 0n) continue;
    const x = can < need ? can : need;
    picks.push({ roll_id: r.id, barcode: r.barcode, metres: metresText(x) });
    need -= x;
  }
  return { picks, missing: metresText(need), note: need > 0n ? `يتبقى ${metresText(need)} م للاختيار` : null };
}

// ================================================================ reservations (FUL05)

async function lockRolls(tx: Tx, c: Ctx, ids: number[]) {
  if (!ids.length) return [];
  const { rows } = await tx.query('select * from rolls where company_id = $1 and id = any($2::int[]) order by id for update', [c.companyId, ids]);
  return rows;
}

export async function reserve(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const again = await replayed(tx, c, 'sales_reservations', requestId, hash);
  if (again) return readReservation(tx, c, again.id);
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  let orderLine: any = null, order: any = null;
  if (!blank(input.order_line_id)) {
    ({ rows: [orderLine] } = await tx.query('select l.* from sales_order_lines l join sales_orders o on o.id = l.order_id where l.id = $1 and o.company_id = $2', [Number(input.order_line_id), c.companyId]));
    if (!orderLine) bad('order_line_id', 'سطر الأمر غير موجود');
    ({ rows: [order] } = await tx.query('select * from sales_orders where id = $1 for update', [orderLine.order_id]));
    if (order.status !== 'approved' || order.remainder_status !== 'active') fail('الأمر غير معتمد؛ لا يحجز منه', 409, { code: 'source_not_ready' });
    if (orderLine.kind !== 'fabric') fail('الخدمة لا تحجز لفات', 409, { code: 'business_rule' });
  }
  const branchId = order?.branch_id ?? await branchFor(tx, c, input.branch_id);
  const party = await customerFor(tx, c, order?.party_id ?? input.party_id, { fresh: true, branchId });
  const itemId = orderLine?.item_id ?? Number(input.item_id);
  if (!itemId) bad('item_id', 'حدد الصنف');
  const wh = await warehouseFor(tx, c, input.warehouse_id ?? orderLine?.warehouse_id ?? order?.warehouse_id, branchId);
  const picks = picksOf(input.rolls, 'rolls');
  if (!picks.length) bad('rolls', 'اختر اللفات وأطوالها؛ الحجز على لفات فعلية');
  const metres = picks.reduce((s, p) => s + p.metres, 0n);
  if (!blank(input.metres) && mtrIn(input.metres, 'metres', 'الأمتار') !== metres) bad('rolls', 'مجموع أطوال اللفات يختلف عن كمية الحجز');
  const rollContract = orderLine && isRoll(orderLine.unit_snapshot);
  if (rollContract) {
    // a roll contract reserves whole real rolls by count; their lengths are the metres, not the planned length (A08)
    const p = (await orderProgress(tx, c, [orderLine.order_id])).get(orderLine.id)!;
    const left = (p.remainingExec - p.reserved) / D;
    if (BigInt(picks.length) > left) fail(`الحجز ${picks.length} لفة يتجاوز المتبقي للتنفيذ بعد الحجوزات: ${left > 0n ? left : 0n} لفة`, 409, { code: 'insufficient_remaining' });
  } else if (orderLine) {
    const p = (await orderProgress(tx, c, [orderLine.order_id])).get(orderLine.id)!;
    const factor = orderLine.unit_snapshot?.factor ? fromNumeric(orderLine.unit_snapshot.factor) : null;
    const leftQty = p.remainingExec - p.reserved;
    const leftMetres = factor ? toEngine(roundRatio(leftQty * factor, D)) : (orderLine.base_metres ? toEngine(roundRatio(fromNumeric(orderLine.base_metres) * leftQty, p.ordered)) : null);
    if (leftMetres != null && metres > leftMetres) fail(`الحجز يتجاوز المتبقي للتنفيذ بعد الحجوزات: ${metresText(leftMetres > 0n ? leftMetres : 0n)} م`, 409, { code: 'insufficient_remaining' });
  }
  // the rolls are locked, so two people reserving the last metres for two customers cannot both succeed (SF02)
  const rolls = await lockRolls(tx, c, picks.map((p) => p.roll_id));
  const a = await rollAvailability(tx, c, itemId, wh.id, null);
  for (const p of picks) {
    const r = rolls.find((x) => x.id === p.roll_id);
    if (!r || r.item_id !== itemId || r.warehouse_id !== wh.id) fail(`اللفة ${p.roll_id} ليست من هذا الصنف في هذا المستودع`, 409, { code: 'source_missing' });
    const free = a.rolls.find((x) => x.id === p.roll_id)?.free ?? 0n;
    if (r.status !== 'available') fail(`اللفة ${r.barcode} ${r.status === 'quarantine' ? 'معزولة للفحص' : 'غير متاحة'}؛ لا تحجز`, 409, { code: 'source_not_ready' });
    if (p.metres > free) fail(`الحر في اللفة ${r.barcode} ${metresText(free)} م فقط`, 409, { code: 'insufficient_remaining' });
    if (rollContract && p.metres !== free) fail(`عقد اللفة يحجز كامل الحر في اللفة ${r.barcode}: ${metresText(free)} م`, 409, { code: 'business_rule' });
  }
  const { rows: [res] } = await tx.query(
    `insert into sales_reservations(company_id, reference, date, party_id, branch_id, order_id, order_line_id, item_id, warehouse_id, unit_snapshot, metres, expires, note, request_id, request_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12,$13,$14,$15,$16) returning id`,
    [c.companyId, textOrNull(input.reference, 40, 'reference', 'الرقم') ?? await nextRef(tx, c, 'RS'), date, party.id, branchId, order?.id ?? null, orderLine?.id ?? null, itemId, wh.id,
      orderLine?.unit_snapshot ?? null, metres.toString(), blank(input.expires) ? null : dateOf(input.expires, 'expires', 'تاريخ الانتهاء'),
      textOrNull(input.note, 1000, 'note', 'الملاحظات'), requestId, hash, c.userId]);
  for (const p of picks) await tx.query('insert into sales_reservation_rolls(company_id, reservation_id, roll_id, metres) values ($1,$2,$3,$4::bigint)', [c.companyId, res.id, p.roll_id, p.metres.toString()]);
  await audit(tx, c, 'sales.reserve', 'sales_reservation', res.id, { after: { metres: metresText(metres), rolls: picksText(picks) } });
  return readReservation(tx, c, res.id);
}

export async function releaseReservation(tx: Tx, c: Ctx, id: number, input: { metres?: unknown; all?: boolean; reason?: string; request_id?: string }) {
  requireWrite(c);
  const requestId = requestOf(input);
  if (requestId) {
    const { rows: [done] } = await tx.query('select reservation_id from sales_reservation_events where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (done) { if (done.reservation_id !== id) fail('مفتاح العملية مستخدم لحجز آخر', 409, { code: 'duplicate' }); return readReservation(tx, c, id); }
  }
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب التحرير');
  const { rows: [r] } = await tx.query('select * from sales_reservations where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!r) fail('الحجز غير موجود', 404);
  const left = BigInt(r.metres) - BigInt(r.used) - BigInt(r.released);
  if (left <= 0n) fail('لا حصة باقية للتحرير', 409, { code: 'insufficient_remaining' });
  const metres = input.all ? left : mtrIn(input.metres, 'metres', 'أمتار التحرير');
  if (metres > left) fail(`التحرير يتجاوز المحجوز المتبقي ${metresText(left)} م؛ لا يحرر طولًا استهلكه صرف`, 409, { code: 'insufficient_remaining' });
  await releaseReservationRows(tx, c, id, metres, reason!);
  if (requestId) await tx.query(`update sales_reservation_events set request_id = $2 where id = (select max(id) from sales_reservation_events where reservation_id = $1)`, [id, requestId]);
  await audit(tx, c, 'sales.reservation_release', 'sales_reservation', id, { reason, after: { metres: metresText(metres) } });
  return readReservation(tx, c, id);
}

export async function readReservation(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [r] } = await tx.query(
    `select r.*, p.name as party_name, i.code as item_code, i.name_ar as item_name, w.name as warehouse_name, o.reference as order_reference
     from sales_reservations r join parties p on p.id = r.party_id join items i on i.id = r.item_id join warehouses w on w.id = r.warehouse_id
     left join sales_orders o on o.id = r.order_id where r.id = $1 and r.company_id = $2`, [id, c.companyId]);
  if (!r) fail('الحجز غير موجود', 404);
  const { rows: rolls } = await tx.query('select x.*, l.barcode from sales_reservation_rolls x join rolls l on l.id = x.roll_id where x.reservation_id = $1 order by x.id', [id]);
  const { rows: events } = await tx.query('select e.*, u.full_name as by from sales_reservation_events e left join users u on u.id = e.created_by where e.reservation_id = $1 order by e.id', [id]);
  const left = BigInt(r.metres) - BigInt(r.used) - BigInt(r.released);
  const isExpired = r.expires && day(r.expires)! < today();
  const status = left === 0n ? (BigInt(r.used) > 0n ? 'consumed' : 'released') : isExpired ? 'expired' : BigInt(r.released) > 0n || BigInt(r.used) > 0n ? 'partial' : 'active';
  return {
    reservation: { ...r, date: day(r.date), expires: day(r.expires), metres: metresText(BigInt(r.metres)), used: metresText(BigInt(r.used)), released: metresText(BigInt(r.released)),
      remaining: metresText(left), status, posts: 'حجز فقط — لا قيد ولا حركة كمية' },
    rolls: rolls.map((x) => ({ roll_id: x.roll_id, barcode: x.barcode, metres: metresText(BigInt(x.metres)), used: metresText(BigInt(x.used)), released: metresText(BigInt(x.released)),
      remaining: metresText(BigInt(x.metres) - BigInt(x.used) - BigInt(x.released)) })),
    events: events.map((e) => ({ ...e, metres: metresText(BigInt(e.metres)) })),
    can: { release: left > 0n ? null : 'لا حصة باقية', dispatch: left > 0n && !isExpired ? null : isExpired ? 'الحجز منتهي؛ جدده أو حرره' : 'لا حصة باقية' },
  };
}

export async function listReservations(tx: Tx, c: Ctx, q: { q?: string; party_id?: string; status?: string; order_id?: string; item_id?: string; warehouse_id?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select r.id, r.reference, r.date, r.expires, r.metres::text, r.used::text, r.released::text, p.name as party_name, i.code as item_code, i.name_ar as item_name,
       w.name as warehouse_name, o.reference as order_reference, r.order_id
     from sales_reservations r join parties p on p.id = r.party_id join items i on i.id = r.item_id join warehouses w on w.id = r.warehouse_id
     left join sales_orders o on o.id = r.order_id
     where r.company_id = $1 and ($2::text is null or r.reference ilike $2 or p.name ilike $2 or i.code ilike $2 or o.reference ilike $2 or exists (
       select 1 from sales_reservation_rolls x join rolls l on l.id = x.roll_id where x.reservation_id = r.id and l.barcode ilike $2))
       and ($3::int is null or r.party_id = $3) and ($4::int is null or r.order_id = $4) and ($5::int is null or r.item_id = $5) and ($6::int is null or r.warehouse_id = $6)
     order by r.id desc limit ${cap(300)}`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.party_id ? Number(q.party_id) : null, q.order_id ? Number(q.order_id) : null, q.item_id ? Number(q.item_id) : null, q.warehouse_id ? Number(q.warehouse_id) : null]);
  const out = rows.map((r) => {
    const left = BigInt(r.metres) - BigInt(r.used) - BigInt(r.released);
    const status = left === 0n ? (BigInt(r.used) > 0n ? 'consumed' : 'released') : r.expires && day(r.expires)! < today() ? 'expired' : 'active';
    return { ...r, date: day(r.date), expires: day(r.expires), metres: metresText(BigInt(r.metres)), used: metresText(BigInt(r.used)), released: metresText(BigInt(r.released)), remaining: metresText(left), status };
  });
  return q.status ? out.filter((r) => r.status === q.status) : out;
}

// ================================================================ dispatch to owned transit (FUL06)

type DispatchSource = { orderLine: any | null; invoiceLine: any | null; unit: any; contract: bigint; metresOf: (qty: bigint, picks: Pick[]) => bigint };

async function dispatchSource(tx: Tx, c: Ctx, l: any, i: number, header: { partyId: number; branchId: number }) {
  const f = `lines.${i}`;
  let orderLine: any = null, invoiceLine: any = null;
  if (!blank(l.invoice_line_id)) {
    ({ rows: [invoiceLine] } = await tx.query(
      `select l.*, d.party_id, d.branch_id, d.id as document_id from sales_invoice_lines l join sal_documents d on d.id = l.document_id where l.id = $1 and d.company_id = $2 for update of l`,
      [Number(l.invoice_line_id), c.companyId]));
    if (!invoiceLine) bad(`${f}.invoice_line_id`, 'سطر الفاتورة غير موجود');
    if (invoiceLine.path !== 'before') fail('الفاتورة المباشرة أو عن تسليم سابق لها سجل خروجها؛ لا صرف ثانٍ', 409, { code: 'business_rule' });
    if (invoiceLine.kind !== 'fabric') fail('الخدمة لا تُصرف', 409, { code: 'business_rule' });
    if (invoiceLine.party_id !== header.partyId || invoiceLine.branch_id !== header.branchId) fail('سطر الفاتورة لعميل أو فرع آخر', 409, { code: 'business_rule' });
    if (invoiceLine.order_line_id) ({ rows: [orderLine] } = await tx.query('select * from sales_order_lines where id = $1', [invoiceLine.order_line_id]));
  } else if (!blank(l.order_line_id)) {
    ({ rows: [orderLine] } = await tx.query('select l.*, o.party_id, o.branch_id, o.status, o.remainder_status from sales_order_lines l join sales_orders o on o.id = l.order_id where l.id = $1 and o.company_id = $2',
      [Number(l.order_line_id), c.companyId]));
    if (!orderLine) bad(`${f}.order_line_id`, 'سطر الأمر غير موجود');
    if (orderLine.status !== 'approved' || orderLine.remainder_status !== 'active') fail('الأمر غير معتمد؛ لا يصرف منه', 409, { code: 'source_not_ready' });
    if (orderLine.kind !== 'fabric') fail('الخدمة لا تُصرف', 409, { code: 'business_rule' });
    if (orderLine.party_id !== header.partyId || orderLine.branch_id !== header.branchId) fail('سطر الأمر لعميل أو فرع آخر', 409, { code: 'business_rule' });
  } else bad(`${f}.order_line_id`, 'حدد سطر المصدر (أمر معتمد أو فاتورة قبل التسليم)؛ لا يُخمن المصدر');
  const src = invoiceLine ?? orderLine;
  return { orderLine, invoiceLine, unit: src.unit_snapshot, item_id: src.item_id as number };
}

export async function createDispatch(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const again = await replayed(tx, c, 'sales_dispatches', requestId, hash);
  if (again) return readDispatch(tx, c, again.id);
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  let reservation: any = null;
  if (!blank(input.reservation_id)) {
    ({ rows: [reservation] } = await tx.query('select * from sales_reservations where id = $1 and company_id = $2 for update', [Number(input.reservation_id), c.companyId]));
    if (!reservation) bad('reservation_id', 'الحجز غير موجود');
    if (reservation.expires && day(reservation.expires)! < today()) fail('الحجز منتهي؛ جدده أو حرره قبل الصرف', 409, { code: 'source_not_ready' });
  }
  let invoice: any = null;
  if (!blank(input.invoice_id)) {
    ({ rows: [invoice] } = await tx.query(`select * from sal_documents where id = $1 and company_id = $2 and kind = 'invoice'`, [Number(input.invoice_id), c.companyId]));
    if (!invoice) bad('invoice_id', 'الفاتورة غير موجودة');
    const { rows: gone } = await tx.query('select 1 from sales_invoice_cancellations where document_id = $1', [invoice.id]);
    if (gone.length) fail('الفاتورة محذوفة؛ لا يصرف عليها', 409, { code: 'business_rule' });
  }
  let order: any = null;
  if (!blank(input.order_id)) ({ rows: [order] } = await tx.query('select * from sales_orders where id = $1 and company_id = $2', [Number(input.order_id), c.companyId]));
  // without a header source, the first line's own source names the customer and branch
  const first = Array.isArray(input.lines) && input.lines.length ? input.lines[0] : null;
  let lineSrc: any = null;
  if (!invoice && !order && !reservation && first) {
    if (!blank(first.invoice_line_id)) ({ rows: [lineSrc] } = await tx.query('select d.party_id, d.branch_id from sales_invoice_lines l join sal_documents d on d.id = l.document_id where l.id = $1 and d.company_id = $2', [Number(first.invoice_line_id), c.companyId]));
    else if (!blank(first.order_line_id)) ({ rows: [lineSrc] } = await tx.query('select o.party_id, o.branch_id from sales_order_lines l join sales_orders o on o.id = l.order_id where l.id = $1 and o.company_id = $2', [Number(first.order_line_id), c.companyId]));
  }
  const branchId = invoice?.branch_id ?? order?.branch_id ?? reservation?.branch_id ?? lineSrc?.branch_id ?? await branchFor(tx, c, input.branch_id);
  const partyId = invoice?.party_id ?? order?.party_id ?? reservation?.party_id ?? lineSrc?.party_id ?? input.party_id;
  const party = await customerFor(tx, c, partyId, { fresh: !invoice, branchId });
  const wh = await warehouseFor(tx, c, input.warehouse_id ?? reservation?.warehouse_id ?? order?.warehouse_id, branchId);
  const linesIn: any[] = Array.isArray(input.lines) && input.lines.length ? input.lines
    : reservation?.order_line_id ? [{ order_line_id: reservation.order_line_id, reservation_id: reservation.id }] : [];
  if (!linesIn.length) bad('lines', 'استورد بنود المصدر وحدد كمية هذه الدفعة');
  const plan: any[] = [];
  // repeated lines of the same source are added up before the capacity check (FUL14)
  const askedOrder = new Map<number, bigint>(), askedInvoice = new Map<number, bigint>();
  for (const [i, l] of linesIn.entries()) {
    const src = await dispatchSource(tx, c, l, i, { partyId: party.id, branchId });
    const resId = blank(l.reservation_id) ? reservation?.id ?? null : Number(l.reservation_id);
    let res: any = null;
    if (resId) {
      ({ rows: [res] } = await tx.query('select * from sales_reservations where id = $1 and company_id = $2 for update', [resId, c.companyId]));
      if (!res || res.party_id !== party.id || res.item_id !== src.item_id || res.warehouse_id !== wh.id) fail('الحجز لا يخص هذا العميل والصنف والمستودع', 409, { code: 'business_rule' });
      if (res.order_line_id && src.orderLine && res.order_line_id !== src.orderLine.id) fail('الحجز لسطر أمر آخر', 409, { code: 'business_rule' });
    }
    const { rows: resRolls } = res ? await tx.query('select * from sales_reservation_rolls where reservation_id = $1 and metres - used - released > 0 order by id for update', [res.id]) : { rows: [] as any[] };
    let picks = picksOf(l.rolls, `lines.${i}.rolls`);
    const roll = isRoll(src.unit);
    let contract: bigint, metres: bigint;
    if (roll) {
      // a roll contract takes whole real rolls: the count is the contract quantity, the lengths the metres (FUL02)
      if (!picks.length && resRolls.length) picks = resRolls.map((r) => ({ roll_id: r.roll_id, metres: BigInt(r.metres) - BigInt(r.used) - BigInt(r.released) }));
      if (!picks.length) bad(`lines.${i}.rolls`, 'اختر اللفات الفعلية؛ عقد اللفة لا يفترض طولًا');
      contract = BigInt(picks.length) * D;
      if (!blank(l.qty) && dec8(l.qty, `lines.${i}.qty`, 'عدد اللفات', { places: 0 }) !== contract) bad(`lines.${i}.rolls`, 'عدد اللفات المختارة يختلف عن كمية الدفعة');
      metres = picks.reduce((s, p) => s + p.metres, 0n);
      const a = await rollAvailability(tx, c, src.item_id, wh.id, res?.id ?? null);
      for (const p of picks) {
        const r = a.rolls.find((x) => x.id === p.roll_id);
        if (!r || p.metres !== r.length) fail('عقد اللفة يصرف كامل متبقي اللفة المختارة', 409, { code: 'business_rule' });
      }
    } else {
      contract = dec8(l.qty, `lines.${i}.qty`, 'كمية هذه الدفعة');
      const base = baseOf(contract, src.unit);
      if (base == null) bad(`lines.${i}.qty`, 'وحدة السطر بلا معامل ثابت');
      metres = toEngine(base!);
      if (!picks.length && resRolls.length) {
        let need = metres;
        for (const r of resRolls) { if (need <= 0n) break; const can = BigInt(r.metres) - BigInt(r.used) - BigInt(r.released); const x = can < need ? can : need; picks.push({ roll_id: r.roll_id, metres: x }); need -= x; }
      }
      const total = picks.reduce((s, p) => s + p.metres, 0n);
      if (picks.length && total !== metres) bad(`lines.${i}.rolls`, `مجموع أطوال اللفات ${metresText(total)} م يختلف عن ${metresText(metres)} م`);
    }
    if (src.invoiceLine) {
      const left = fromNumeric(src.invoiceLine.contract_qty) - fromNumeric(src.invoiceLine.dispatched_qty);
      askedInvoice.set(src.invoiceLine.id, (askedInvoice.get(src.invoiceLine.id) ?? 0n) + contract);
      if (askedInvoice.get(src.invoiceLine.id)! > left) fail(`الكمية تتجاوز المتبقي للتنفيذ في سطر الفاتورة: ${dec8Text(left > 0n ? left : 0n)}`, 409, { code: 'insufficient_remaining' });
    } else if (src.orderLine) {
      const p = (await orderProgress(tx, c, [src.orderLine.order_id])).get(src.orderLine.id)!;
      askedOrder.set(src.orderLine.id, (askedOrder.get(src.orderLine.id) ?? 0n) + contract);
      if (askedOrder.get(src.orderLine.id)! > p.remainingExec) fail(`الكمية تتجاوز المتبقي للتنفيذ في سطر الأمر: ${dec8Text(p.remainingExec)}`, 409, { code: 'insufficient_remaining' });
    }
    const allow = new Map(resRolls.map((r) => [r.roll_id as number, BigInt(r.metres) - BigInt(r.used) - BigInt(r.released)]));
    plan.push({ src, res, resRolls, picks, contract, metres, allow });
  }
  const reference = textOrNull(input.reference, 40, 'reference', 'رقم السند') ?? await nextRef(tx, c, 'DSP');
  const journal: Line[] = [];
  const moves: any[] = [];
  for (const p of plan) {
    // owned goods move from the warehouse to the owned in-transit place; no sale, no cost of sales (FUL01)
    const moved = await relocateMetres(tx, c, { date, itemId: p.src.item_id, fromId: wh.id, toId: 0, metres: p.metres, picks: p.picks.length ? picksText(p.picks) : undefined, allow: p.allow, reason: 'dispatch' });
    journal.push(...(moved.lines as Line[]));
    moves.push(moved.moved);
  }
  const doc = await postDoc(tx, c, { kind: 'dispatch', date, branchId, partyId: party.id, requestId: requestId ? `dsp:${requestId}` : null,
    description: `صرف إلى ناقل — ما زالت البضاعة مملوكة ${reference}`, lines: journal, payload: { reference, warehouse_id: wh.id } });
  const { rows: [d] } = await tx.query(
    `insert into sales_dispatches(company_id, reference, date, branch_id, party_id, order_id, invoice_document_id, reservation_id, warehouse_id, carrier, waybill, recipient, expected_date, notes,
       document_id, request_id, request_hash, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) returning id`,
    [c.companyId, reference, date, branchId, party.id, order?.id ?? plan[0].src.orderLine?.order_id ?? null, invoice?.id ?? plan[0].src.invoiceLine?.document_id ?? null, reservation?.id ?? null, wh.id,
      textOrNull(input.carrier, 200, 'carrier', 'الناقل'), textOrNull(input.waybill, 100, 'waybill', 'رقم الإرسالية'), textOrNull(input.recipient, 200, 'recipient', 'المستلم'),
      blank(input.expected_date) ? null : dateOf(input.expected_date, 'expected_date', 'الموعد'), textOrNull(input.notes, 2000, 'notes', 'الملاحظات'), doc.id, requestId, hash, c.userId]);
  for (const [i, p] of plan.entries()) {
    const { rows: [dl] } = await tx.query(
      `insert into sales_dispatch_lines(company_id, dispatch_id, line_no, item_id, order_line_id, invoice_line_id, reservation_id, unit_snapshot, contract_qty, metres)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::bigint) returning id`,
      [c.companyId, d.id, i + 1, p.src.item_id, p.src.orderLine?.id ?? null, p.src.invoiceLine?.id ?? null, p.res?.id ?? null, p.src.unit, dec8Text(p.contract), p.metres.toString()]);
    for (const m of moves[i]) await tx.query('insert into sales_dispatch_rolls(company_id, dispatch_line_id, source_roll_id, roll_id, metres) values ($1,$2,$3,$4,$5::bigint)',
      [c.companyId, dl.id, m.source_roll_id, m.roll_id, m.metres.toString()]);
    if (p.src.invoiceLine) await tx.query('update sales_invoice_lines set dispatched_qty = dispatched_qty + $2::numeric where id = $1', [p.src.invoiceLine.id, dec8Text(p.contract)]);
    // the reservation used by this dispatch turns into used; it never stays reserved beside the dispatched metres (SF11)
    if (p.res) {
      let used = 0n;
      for (const pk of p.picks) {
        const rr = p.resRolls.find((x: any) => x.roll_id === pk.roll_id);
        if (!rr) continue;
        const can = BigInt(rr.metres) - BigInt(rr.used) - BigInt(rr.released);
        const x = can < pk.metres ? can : pk.metres;
        if (x <= 0n) continue;
        await tx.query('update sales_reservation_rolls set used = used + $2::bigint where id = $1', [rr.id, x.toString()]);
        used += x;
      }
      if (used > 0n) {
        await tx.query('update sales_reservations set used = used + $2::bigint where id = $1', [p.res.id, used.toString()]);
        await tx.query(`insert into sales_reservation_events(company_id, reservation_id, kind, metres, dispatch_id, created_by) values ($1,$2,'use',$3::bigint,$4,$5)`,
          [c.companyId, p.res.id, used.toString(), d.id, c.userId]);
      }
    }
  }
  await audit(tx, c, 'sales.dispatch', 'sales_dispatch', d.id, { after: { reference, document_id: doc.id } });
  return readDispatch(tx, c, d.id);
}

// What was dispatched and not delivered comes back to a warehouse on the same transit rolls; deliveries already
// confirmed and invoices already issued stay as they are (FUL08).
export async function returnUndelivered(tx: Tx, c: Ctx, dispatchId: number, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  if (requestId) {
    const { rows: [done] } = await tx.query('select dispatch_id from sales_dispatch_returns where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (done) return readDispatch(tx, c, done.dispatch_id);
  }
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الإعادة');
  const { rows: [d] } = await tx.query('select * from sales_dispatches where id = $1 and company_id = $2 for update', [dispatchId, c.companyId]);
  if (!d) fail('سند الصرف غير موجود', 404);
  const wh = await warehouseFor(tx, c, input.warehouse_id ?? d.warehouse_id, d.branch_id);
  const { rows: lines } = await tx.query('select * from sales_dispatch_lines where dispatch_id = $1 order by line_no for update', [dispatchId]);
  const asked = Array.isArray(input.lines) && input.lines.length ? input.lines : lines.map((l) => ({ dispatch_line_id: l.id, metres: metresText(BigInt(l.metres) - BigInt(l.delivered) - BigInt(l.returned)) }));
  const journal: Line[] = [];
  const done: any[] = [];
  for (const [i, a] of asked.entries()) {
    const l = lines.find((x) => x.id === Number(a.dispatch_line_id));
    if (!l) bad(`lines.${i}.dispatch_line_id`, 'سطر السند غير موجود');
    const open = BigInt(l.metres) - BigInt(l.delivered) - BigInt(l.returned);
    const metres = blank(a.metres) ? open : mtrIn(a.metres, `lines.${i}.metres`, 'الأمتار');
    if (metres <= 0n) continue;
    if (metres > open) fail(`الإعادة تتجاوز الجزء المفتوح ${metresText(open)} م؛ الجزء المؤكد يعاد بمرتجع المبيعات`, 409, { code: 'insufficient_remaining' });
    const { rows: drs } = await tx.query('select * from sales_dispatch_rolls where dispatch_line_id = $1 and metres - delivered - returned > 0 order by id for update', [l.id]);
    let need = metres;
    const picks: Pick[] = [];
    for (const r of drs) { if (need <= 0n) break; const can = BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned); const x = can < need ? can : need; picks.push({ roll_id: r.roll_id, metres: x }); need -= x;
      await tx.query('update sales_dispatch_rolls set returned = returned + $2::bigint where id = $1', [r.id, x.toString()]); }
    const moved = await relocateMetres(tx, c, { date, itemId: l.item_id, fromId: 0, toId: wh.id, metres, picks: picks.length ? picksText(picks) : undefined, reason: 'dispatch_return' });
    journal.push(...(moved.lines as Line[]));
    const qty = qtyFor(fromNumeric(l.contract_qty), BigInt(l.metres), BigInt(l.delivered) + BigInt(l.returned), metres);
    await tx.query('update sales_dispatch_lines set returned = returned + $2::bigint, returned_qty = returned_qty + $3::numeric where id = $1', [l.id, metres.toString(), dec8Text(qty)]);
    if (l.invoice_line_id) await tx.query('update sales_invoice_lines set dispatched_qty = dispatched_qty - $2::numeric where id = $1', [l.invoice_line_id, dec8Text(qty)]);
    done.push({ dispatch_line_id: l.id, metres: metresText(metres), qty: dec8Text(qty), rolls: picksText(picks) });
  }
  if (!done.length) fail('لا كمية مفتوحة للإعادة', 409, { code: 'insufficient_remaining' });
  const doc = await postDoc(tx, c, { kind: 'dispatch_return', date, branchId: d.branch_id, partyId: d.party_id, requestId: requestId ? `dret:${requestId}` : null,
    description: `إعادة بضاعة غير مسلمة من ${d.reference}`, lines: journal, payload: { dispatch_id: d.id, lines: done } });
  await tx.query(`insert into sales_dispatch_returns(company_id, dispatch_id, date, warehouse_id, reason, evidence, lines, document_id, request_id, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [c.companyId, d.id, date, wh.id, reason, textOrNull(input.evidence, 500, 'evidence', 'مرجع الاستلام'), JSON.stringify(done), doc.id, requestId, c.userId]);
  await audit(tx, c, 'sales.dispatch_return', 'sales_dispatch', d.id, { reason });
  return readDispatch(tx, c, d.id);
}

export async function readDispatch(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.*, p.name as party_name, w.name as warehouse_name, o.reference as order_reference, s.number as document_number, e.number as entry_number, inv.number as invoice_number
     from sales_dispatches d join parties p on p.id = d.party_id join warehouses w on w.id = d.warehouse_id left join sales_orders o on o.id = d.order_id
     left join sal_documents s on s.id = d.document_id left join journal_entries e on e.id = s.entry_id left join sal_documents inv on inv.id = d.invoice_document_id
     where d.id = $1 and d.company_id = $2`, [id, c.companyId]);
  if (!d) fail('سند الصرف غير موجود', 404);
  const { rows: lines } = await tx.query(
    `select l.*, i.code as item_code, i.name_ar as item_name from sales_dispatch_lines l join items i on i.id = l.item_id where l.dispatch_id = $1 order by l.line_no`, [id]);
  const { rows: rolls } = await tx.query(
    `select r.*, l.barcode, s.barcode as source_barcode from sales_dispatch_rolls r join rolls l on l.id = r.roll_id left join rolls s on s.id = r.source_roll_id
     where r.dispatch_line_id = any($1::int[]) order by r.id`, [lines.map((l) => l.id)]);
  const { rows: parts } = await tx.query(
    `select p.id, p.reference, p.date, p.invoice_document_id, s.number as invoice_number, (select sum(metres) from sales_delivery_lines x where x.part_id = p.id)::text as metres
     from sales_delivery_parts p left join sal_documents s on s.id = p.invoice_document_id where p.dispatch_id = $1 order by p.id`, [id]);
  const { rows: returns } = await tx.query(
    `select r.id, r.date, r.reason, r.lines, s.number as document_number, e.number as entry_number from sales_dispatch_returns r left join sal_documents s on s.id = r.document_id
     left join journal_entries e on e.id = s.entry_id where r.dispatch_id = $1 order by r.id`, [id]);
  const totals = lines.reduce((t: { sent: bigint; delivered: bigint; returned: bigint }, l: any) => ({ sent: t.sent + BigInt(l.metres), delivered: t.delivered + BigInt(l.delivered), returned: t.returned + BigInt(l.returned) }), { sent: 0n, delivered: 0n, returned: 0n });
  const open = totals.sent - totals.delivered - totals.returned;
  const status = open === 0n ? (totals.delivered === 0n ? 'cancelled_before_delivery' : totals.returned > 0n ? 'closed_delivered_returned' : 'delivered')
    : totals.delivered > 0n ? 'partially_delivered' : totals.returned > 0n ? 'partially_returned' : 'in_transit';
  return {
    dispatch: { ...d, date: day(d.date), expected_date: day(d.expected_date), sent: metresText(totals.sent), delivered: metresText(totals.delivered), returned: metresText(totals.returned),
      open: metresText(open), status, label: 'صرف إلى ناقل — ما زالت البضاعة مملوكة', entry_note: d.entry_number ? null : 'نقل تحليلي داخل المخزون — لا قيد أستاذ مستقل' },
    lines: lines.map((l) => ({ ...l, contract_qty: dec8Text(fromNumeric(l.contract_qty)), metres: metresText(BigInt(l.metres)), delivered: metresText(BigInt(l.delivered)),
      returned: metresText(BigInt(l.returned)), open: metresText(BigInt(l.metres) - BigInt(l.delivered) - BigInt(l.returned)), unit_name: l.unit_snapshot?.name_ar,
      rolls: rolls.filter((r) => r.dispatch_line_id === l.id).map((r) => ({ roll_id: r.roll_id, barcode: r.barcode, source: r.source_barcode, metres: metresText(BigInt(r.metres)),
        delivered: metresText(BigInt(r.delivered)), returned: metresText(BigInt(r.returned)), open: metresText(BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned)) })) })),
    parts: parts.map((p) => ({ ...p, date: day(p.date), metres: p.metres == null ? '0' : metresText(BigInt(p.metres)) })),
    returns: returns.map((r) => ({ ...r, date: day(r.date) })),
    can: { deliver: open > 0n ? null : 'لا كمية مفتوحة', return_undelivered: open > 0n ? null : 'لا كمية مفتوحة بالطريق' },
  };
}

export async function listDispatches(tx: Tx, c: Ctx, q: { q?: string; party_id?: string; status?: string; from?: string; to?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.reference, d.date, d.carrier, d.waybill, p.name as party_name, o.reference as order_reference, inv.number as invoice_number,
       (select coalesce(sum(metres), 0) from sales_dispatch_lines l where l.dispatch_id = d.id)::text as sent,
       (select coalesce(sum(delivered), 0) from sales_dispatch_lines l where l.dispatch_id = d.id)::text as delivered,
       (select coalesce(sum(returned), 0) from sales_dispatch_lines l where l.dispatch_id = d.id)::text as returned
     from sales_dispatches d join parties p on p.id = d.party_id left join sales_orders o on o.id = d.order_id left join sal_documents inv on inv.id = d.invoice_document_id
     where d.company_id = $1 and ($2::text is null or d.reference ilike $2 or p.name ilike $2 or o.reference ilike $2 or d.waybill ilike $2 or d.carrier ilike $2)
       and ($3::int is null or d.party_id = $3) and ($4::date is null or d.date >= $4) and ($5::date is null or d.date <= $5)
     order by d.id desc limit ${cap(300)}`, [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.party_id ? Number(q.party_id) : null, q.from || null, q.to || null]);
  const out = rows.map((r) => {
    const open = BigInt(r.sent) - BigInt(r.delivered) - BigInt(r.returned);
    return { ...r, date: day(r.date), sent: metresText(BigInt(r.sent)), delivered: metresText(BigInt(r.delivered)), returned: metresText(BigInt(r.returned)), open: metresText(open),
      status: open === 0n ? 'closed' : BigInt(r.delivered) > 0n ? 'partial' : 'in_transit' };
  });
  return q.status ? out.filter((r) => r.status === q.status) : out;
}

// ================================================================ delivery parts and control (FUL07, FIN05)

// The priced share of an order line already taken by events that valued it (direct and before-delivery invoice lines,
// and deliveries without an invoice line), so the next part takes its cumulative share and the last takes the rest.
async function valuedOnOrderLine(tx: Tx, orderLineId: number) {
  const { rows: [a] } = await tx.query(
    `select (select coalesce(sum(contract_qty), 0) from sales_invoice_lines where order_line_id = $1 and path in ('direct','before'))
          + (select coalesce(sum(contract_qty), 0) from sales_delivery_lines where order_line_id = $1 and invoice_line_id is null) as q`, [orderLineId]);
  return fromNumeric(a.q);
}

export async function confirmDelivery(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const again = await replayed(tx, c, 'sales_delivery_parts', requestId, hash);
  if (again) return readDelivery(tx, c, again.id);
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ التسليم الفعلي');
  const { rows: [d] } = await tx.query('select * from sales_dispatches where id = $1 and company_id = $2 for update', [Number(input.dispatch_id), c.companyId]);
  if (!d) bad('dispatch_id', 'اختر سند صرف مفتوحًا');
  const evidence = textOrNull(input.evidence_ref, 200, 'evidence_ref', 'مرجع إثبات التسليم');
  if (!evidence) bad('evidence_ref', 'أكمل دليل انتقال السيطرة: مرجع إثبات الاستلام');
  const basis = textOrNull(input.control_basis, 500, 'control_basis', 'أساس انتقال السيطرة') ?? 'تسليم للعميل بموجب الأمر';
  const party = await customerFor(tx, c, d.party_id, { fresh: false, branchId: d.branch_id });
  const { rows: lines } = await tx.query('select * from sales_dispatch_lines where dispatch_id = $1 order by line_no for update', [d.id]);
  const asked = (Array.isArray(input.lines) ? input.lines : []).filter((a: any) => !blank(a.metres) || !blank(a.qty));
  if (!asked.length) bad('lines', 'حدد كمية هذه الدفعة لكل سطر');
  const journal: Line[] = [];
  const made: any[] = [];
  const reference = textOrNull(input.reference, 40, 'reference', 'رقم الدفعة') ?? await nextRef(tx, c, 'DP');
  for (const [i, a] of asked.entries()) {
    const l = lines.find((x) => x.id === Number(a.dispatch_line_id));
    if (!l) bad(`lines.${i}.dispatch_line_id`, 'سطر الصرف غير موجود في هذا السند');
    const open = BigInt(l.metres) - BigInt(l.delivered) - BigInt(l.returned);
    let metres: bigint;
    let picks = picksOf(a.rolls, `lines.${i}.rolls`);
    const { rows: drs } = await tx.query('select * from sales_dispatch_rolls where dispatch_line_id = $1 order by id for update', [l.id]);
    if (isRoll(l.unit_snapshot)) {
      // a roll contract delivers whole rolls of this dispatch: with none picked, the count asked (or every open roll)
      // takes this dispatch's open transit rolls in order (A08)
      if (!picks.length) {
        const openRolls = drs.filter((r) => BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned) > 0n);
        const count = blank(a.qty) ? openRolls.length : Number(dec8(a.qty, `lines.${i}.qty`, 'عدد اللفات', { places: 0 }) / D);
        if (!count || count > openRolls.length) bad(`lines.${i}.rolls`, `اختر اللفات المسلمة من لفات السند (المفتوح ${openRolls.length})`);
        picks = openRolls.slice(0, count).map((r) => ({ roll_id: r.roll_id as number, metres: BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned) }));
      }
      metres = picks.reduce((s, p) => s + p.metres, 0n);
    } else metres = blank(a.metres) ? toEngine(baseOf(dec8(a.qty, `lines.${i}.qty`, 'الكمية'), l.unit_snapshot)!) : mtrIn(a.metres, `lines.${i}.metres`, 'الأمتار');
    if (metres <= 0n) bad(`lines.${i}.metres`, 'لا تؤكد كمية صفر');
    if (metres > open) fail(`الدفعة أكبر من المتبقي بالطريق ${metresText(open)} م في السطر ${l.line_no}`, 409, { code: 'insufficient_remaining' });
    // the rolls are this dispatch's own transit rolls; another dispatch's roll is refused (SF10)
    if (picks.length) {
      for (const p of picks) {
        const r = drs.find((x) => x.roll_id === p.roll_id);
        if (!r) fail(`اللفة ${p.roll_id} لا تخص هذا السند`, 409, { code: 'source_missing' });
        if (p.metres > BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned)) fail('الجزء أكبر من المفتوح على اللفة بالطريق', 409, { code: 'insufficient_remaining' });
      }
    } else {
      let need = metres;
      for (const r of drs) { if (need <= 0n) break; const can = BigInt(r.metres) - BigInt(r.delivered) - BigInt(r.returned); if (can <= 0n) continue; const x = can < need ? can : need; picks.push({ roll_id: r.roll_id, metres: x }); need -= x; }
    }
    for (const p of picks) {
      const r = drs.find((x) => x.roll_id === p.roll_id)!;
      await tx.query('update sales_dispatch_rolls set delivered = delivered + $2::bigint where id = $1', [r.id, p.metres.toString()]);
    }
    const qty = qtyFor(fromNumeric(l.contract_qty), BigInt(l.metres), BigInt(l.delivered) + BigInt(l.returned), metres);
    // control: the delivered metres leave the company's owned stock once, at the engine's cost (Dr COGS / Cr transit)
    const exit = await sellMetres(tx, c, { date, itemId: l.item_id, warehouseId: 0, metres, rolls: picksText(picks), reason: 'sale' });
    journal.push(...(exit.lines as Line[]));
    const { rows: [issue] } = await tx.query(
      `insert into sales_issue_lines(company_id, source_type, party_id, item_id, warehouse_id, metres, covered_qty, covered_cost, pending_qty, pending_cost, cost_source, event_id, rolls)
       values ($1,'delivery',$2,$3,0,$4::bigint,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9,$10,$11) returning id`,
      [c.companyId, party.id, l.item_id, metres.toString(), exit.covered.toString(), exit.coveredCost.toString(), exit.uncovered.toString(), exit.uncoveredCost.toString(), exit.source, exit.eventId,
        JSON.stringify(exit.rolls.map((r: any) => ({ roll_id: r.roll_id, metres: metresText(r.metres) })))]);
    let net = 0n, vat = 0n, invoiceLineId: number | null = null;
    if (l.invoice_line_id) {
      // a part billed before delivery: its contract liability becomes revenue, no receivable or VAT again (FIN05)
      const { rows: [il] } = await tx.query('select * from sales_invoice_lines where id = $1 for update', [l.invoice_line_id]);
      // a credit note before any delivery reduced the liability; only what is left becomes revenue
      net = partOf(BigInt(il.net) - BigInt(il.credited_net), fromNumeric(il.contract_qty), fromNumeric(il.fulfilled_qty), qty);
      const cl = await salesAccount(tx, c, 'contract_liability', date);
      const rev = il.revenue_account_id ?? await revenueAccount(tx, c, il.item_snapshot ?? {}, date);
      journal.push(side(cl, net, 0n)!, side(rev, 0n, net)!);
      await tx.query('update sales_invoice_lines set fulfilled_qty = fulfilled_qty + $2::numeric, fulfilled_metres = fulfilled_metres + $3::bigint, released_net = released_net + $4::bigint where id = $1',
        [il.id, dec8Text(qty), metres.toString(), net.toString()]);
      invoiceLineId = il.id;
    } else {
      // a delivery before its invoice: the unconditional right becomes an unbilled receivable with its revenue and VAT
      const { rows: [ol] } = await tx.query('select * from sales_order_lines where id = $1 for update', [l.order_line_id]);
      const prior = await valuedOnOrderLine(tx, ol.id);
      net = partOf(BigInt(ol.net), fromNumeric(ol.qty), prior, qty);
      vat = partOf(BigInt(ol.vat), fromNumeric(ol.qty), prior, qty);
      const { rows: [o] } = await tx.query('select currency, rate::text from sales_orders where id = $1', [ol.order_id]);
      if (o.currency !== 'SAR') fail('التسليم قبل الفاتورة بعملة أجنبية يحتاج فاتورة بسعر صرف الحدث', 409, { code: 'business_rule' });
      const unbilled = await salesAccount(tx, c, 'unbilled', date);
      const rev = await revenueAccount(tx, c, ol.item_snapshot ?? {}, date);
      const out = ol.tax_snapshot?.output_account_id ?? await salesAccount(tx, c, 'output_vat', date);
      journal.push(side(unbilled, net + vat, 0n, party.id)!, side(rev, 0n, net)!);
      if (vat > 0n) journal.push(side(out, 0n, vat)!);
    }
    await tx.query('update sales_dispatch_lines set delivered = delivered + $2::bigint, delivered_qty = delivered_qty + $3::numeric where id = $1', [l.id, metres.toString(), dec8Text(qty)]);
    made.push({ l, issue: issue.id, qty, metres, net, vat, invoiceLineId, cost: exit });
  }
  const doc = await postDoc(tx, c, { kind: 'delivery', date, branchId: d.branch_id, partyId: party.id, requestId: requestId ? `dlv:${requestId}` : null,
    description: `تسليم وانتقال السيطرة ${reference}`, lines: journal.filter(Boolean),
    payload: { reference, dispatch_id: d.id, net_h: String(made.reduce((s, m) => s + m.net, 0n)), vat_h: String(made.reduce((s, m) => s + m.vat, 0n)) } });
  await tx.query('update sales_issue_lines set document_id = $2 where id = any($1::int[])', [made.map((m) => m.issue), doc.id]);
  const { rows: [part] } = await tx.query(
    `insert into sales_delivery_parts(company_id, reference, dispatch_id, date, branch_id, party_id, evidence_ref, recipient, attachment_id, control_basis, document_id, request_id, request_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [c.companyId, reference, d.id, date, d.branch_id, party.id, evidence, textOrNull(input.recipient, 200, 'recipient', 'المستلم'), blank(input.attachment_id) ? null : Number(input.attachment_id),
      basis, doc.id, requestId, hash, c.userId]);
  for (const m of made) {
    await tx.query(
      `insert into sales_delivery_lines(company_id, part_id, dispatch_line_id, order_line_id, invoice_line_id, issue_line_id, item_id, contract_qty, metres, net, vat, unbilled_net, unbilled_vat, billed)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,$11::bigint,$12::bigint,$13::bigint,$14)`,
      [c.companyId, part.id, m.l.id, m.l.order_line_id, m.invoiceLineId, m.issue, m.l.item_id, dec8Text(m.qty), m.metres.toString(), m.net.toString(), m.vat.toString(),
        m.invoiceLineId ? '0' : m.net.toString(), m.invoiceLineId ? '0' : m.vat.toString(), !!m.invoiceLineId]);
  }
  await audit(tx, c, 'sales.delivery', 'sales_delivery_part', part.id, { after: { reference, document_id: doc.id, evidence } });
  return readDelivery(tx, c, part.id);
}

export async function readDelivery(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [p] } = await tx.query(
    `select p.*, pa.name as party_name, d.reference as dispatch_reference, s.number as document_number, e.number as entry_number, inv.number as invoice_number
     from sales_delivery_parts p join parties pa on pa.id = p.party_id join sales_dispatches d on d.id = p.dispatch_id left join sal_documents s on s.id = p.document_id
     left join journal_entries e on e.id = s.entry_id left join sal_documents inv on inv.id = p.invoice_document_id where p.id = $1 and p.company_id = $2`, [id, c.companyId]);
  if (!p) fail('دفعة التسليم غير موجودة', 404);
  const { rows: lines } = await tx.query(
    `select l.*, i.code as item_code, i.name_ar as item_name, x.covered_cost::text, x.pending_cost::text, x.returned::text as returned_metres, x.rolls, dl.unit_snapshot
     from sales_delivery_lines l join items i on i.id = l.item_id join sales_issue_lines x on x.id = l.issue_line_id join sales_dispatch_lines dl on dl.id = l.dispatch_line_id
     where l.part_id = $1 order by l.id`, [id]);
  const unbilled = lines.filter((l) => !l.billed && l.invoice_line_id == null);
  return {
    part: { ...p, date: day(p.date), label: 'تسليم وانتقال السيطرة', billing: p.invoice_document_id ? 'billed' : unbilled.length ? 'unbilled' : 'billed_before' },
    lines: lines.map((l) => ({ id: l.id, item_code: l.item_code, item_name: l.item_name, unit_name: l.unit_snapshot?.name_ar, contract_qty: dec8Text(fromNumeric(l.contract_qty)),
      metres: metresText(BigInt(l.metres)), net: moneyText(BigInt(l.net)), vat: moneyText(BigInt(l.vat)), unbilled_net: moneyText(BigInt(l.unbilled_net)), unbilled_vat: moneyText(BigInt(l.unbilled_vat)),
      cost: moneyText(BigInt(l.covered_cost) + BigInt(l.pending_cost)), pending_cost: moneyText(BigInt(l.pending_cost)), returned: metresText(BigInt(l.returned_metres)), billed: l.billed,
      invoice_line_id: l.invoice_line_id, issue_line_id: l.issue_line_id, rolls: l.rolls })),
    can: { invoice: !p.invoice_document_id && unbilled.length ? null : p.invoice_document_id ? 'فوترت هذه الدفعة' : 'الدفعة مفوترة قبل التسليم',
      return: lines.some((l) => BigInt(l.metres) > BigInt(l.returned_metres)) ? null : 'لا كمية مسلمة قابلة للرد' },
  };
}

export async function listDeliveries(tx: Tx, c: Ctx, q: { q?: string; party_id?: string; billing?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select p.id, p.reference, p.date, p.evidence_ref, pa.name as party_name, d.reference as dispatch_reference, p.dispatch_id, inv.number as invoice_number, p.invoice_document_id,
       (select coalesce(sum(metres), 0) from sales_delivery_lines l where l.part_id = p.id)::text as metres,
       (select coalesce(sum(net + vat), 0) from sales_delivery_lines l where l.part_id = p.id)::text as gross,
       (select count(*) from sales_delivery_lines l where l.part_id = p.id and not l.billed)::int as unbilled_lines
     from sales_delivery_parts p join parties pa on pa.id = p.party_id join sales_dispatches d on d.id = p.dispatch_id left join sal_documents inv on inv.id = p.invoice_document_id
     where p.company_id = $1 and ($2::text is null or p.reference ilike $2 or pa.name ilike $2 or d.reference ilike $2 or p.evidence_ref ilike $2)
       and ($3::int is null or p.party_id = $3) order by p.id desc limit ${cap(300)}`, [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.party_id ? Number(q.party_id) : null]);
  const out = rows.map((r) => ({ ...r, date: day(r.date), metres: metresText(BigInt(r.metres)), gross: moneyText(BigInt(r.gross)), billing: r.unbilled_lines > 0 ? 'unbilled' : 'billed' }));
  return q.billing ? out.filter((r) => r.billing === q.billing) : out;
}

// ================================================================ physical customer returns (FUL10, FUL11.1, FUL12)

// The pending (estimate) slices of an item's exits, replayed in event order: receipts cover the oldest pending metres
// first (as the engine's pool does) at the receipt's actual cost; a return of pending metres reduces its own slice.
async function pendingSlices(tx: Tx, c: Ctx, itemId: number) {
  const { rows } = await tx.query(
    `select e.id, e.kind, e.qty::text, e.cost::text, e.pending_qty::text, e.pending_cost::text,
       (select coalesce(sum(amount),0) from stock_cost_adjustments a where a.event_id = e.id)::text as adj,
       (select x.issue_line_id from sales_return_lines x where x.event_id = e.id limit 1) as issue_line_id
     from stock_events e where e.company_id = $1 and e.item_id = $2 order by e.seq`, [c.companyId, itemId]);
  const { rows: issues } = await tx.query('select id, event_id from sales_issue_lines where item_id = $1 and company_id = $2', [itemId, c.companyId]);
  const eventToIssue = new Map(issues.map((r) => [r.event_id as number, r.id as number]));
  const slices: { event: number; pending: bigint; value: bigint; coveredQty: bigint; coveredCost: bigint }[] = [];
  for (const e of rows) {
    if (e.kind === 'issue' && BigInt(e.pending_qty) > 0n) slices.push({ event: e.id, pending: BigInt(e.pending_qty), value: BigInt(e.pending_cost), coveredQty: 0n, coveredCost: 0n });
    else if (e.kind === 'receipt' && BigInt(e.qty) > 0n) {
      let qty = BigInt(e.qty);
      const cost = BigInt(e.cost) + BigInt(e.adj);
      const whole = qty;
      let used = 0n;
      for (const s of slices) {
        if (qty <= 0n) break;
        if (s.pending <= 0n) continue;
        const x = s.pending < qty ? s.pending : qty;
        const part = roundRatio(cost * (used + x), whole) - roundRatio(cost * used, whole);
        const est = s.pending === x ? s.value : roundRatio(s.value * x, s.pending);
        s.pending -= x; s.value -= est; s.coveredQty += x; s.coveredCost += part;
        qty -= x; used += x;
      }
    } else if (e.kind === 'customer_return') {
      if (BigInt(e.pending_qty) > 0n && e.issue_line_id) {
        const ev = issues.find((x) => x.id === e.issue_line_id)?.event_id;
        const s = slices.find((x) => x.event === ev);
        if (s) { s.pending -= BigInt(e.pending_qty); s.value -= BigInt(e.pending_cost); }
      }
      // returned sound metres at their known cost cover the oldest pending metres, as a receipt does (the engine's fold)
      let qty = BigInt(e.qty) - BigInt(e.pending_qty);
      const cost = BigInt(e.cost) + BigInt(e.adj);
      const whole = qty;
      let used = 0n;
      for (const s of slices) {
        if (qty <= 0n) break;
        if (s.pending <= 0n) continue;
        const x = s.pending < qty ? s.pending : qty;
        const part = roundRatio(cost * (used + x), whole) - roundRatio(cost * used, whole);
        const est = s.pending === x ? s.value : roundRatio(s.value * x, s.pending);
        s.pending -= x; s.value -= est; s.coveredQty += x; s.coveredCost += part;
        qty -= x; used += x;
      }
    }
  }
  return { slices, eventToIssue };
}

export async function receiveReturn(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const again = await replayed(tx, c, 'sales_returns', requestId, hash);
  if (again) return readReturn(tx, c, again.id);
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ الاستلام');
  const reason = textOrNull(input.reason, 1000, 'reason', 'سبب المرتجع');
  if (!reason) bad('reason', 'أدخل سبب المرتجع');
  const linesIn: any[] = Array.isArray(input.lines) ? input.lines.filter((l: any) => !blank(l.metres) || !blank(l.qty)) : [];
  if (!linesIn.length) bad('lines', 'حدد البنود المرتجعة وكمياتها');
  // the issues are locked: two returns of the same exit at once cannot together exceed what left (SF15)
  const issueIds = [...new Set(linesIn.map((l) => Number(l.issue_line_id)))];
  const { rows: issues } = await tx.query('select * from sales_issue_lines where company_id = $1 and id = any($2::int[]) order by id for update', [c.companyId, issueIds]);
  if (issues.length !== issueIds.length) bad('lines', 'أصل الخروج غير موجود؛ لا توجد كمية مسلمة قابلة للرد');
  const partyId = issues[0].party_id;
  if (issues.some((x) => x.party_id !== partyId)) fail('بنود المرتجع لعملاء مختلفين', 409, { code: 'business_rule' });
  const { rows: [srcDoc] } = await tx.query('select branch_id from sal_documents where id = $1', [issues[0].document_id]);
  const branchId = srcDoc?.branch_id ?? await branchFor(tx, c, input.branch_id);
  const party = await customerFor(tx, c, partyId, { fresh: false, branchId });
  const wh = await warehouseFor(tx, c, input.warehouse_id, branchId);
  const asked = new Map<number, bigint>();
  const plan: any[] = [];
  for (const [i, l] of linesIn.entries()) {
    const issue = issues.find((x) => x.id === Number(l.issue_line_id))!;
    const condition = ['sound', 'quarantine', 'damaged'].includes(String(l.condition)) ? String(l.condition) : bad(`lines.${i}.condition`, 'حدد حالة المرتجع: سليم أو عزل أو تالف');
    const metres = mtrIn(l.metres, `lines.${i}.metres`, 'أمتار المرتجع');
    asked.set(issue.id, (asked.get(issue.id) ?? 0n) + metres);
    const returnable = BigInt(issue.metres) - BigInt(issue.returned);
    if (asked.get(issue.id)! > returnable) fail(`المرتجع يتجاوز القابل للرد ${metresText(returnable)} م من أصل الخروج`, 409, { code: 'insufficient_remaining' });
    plan.push({ issue, condition, metres, i });
  }
  const journal: Line[] = [];
  const out: any[] = [];
  const costsByItem = new Map<number, Map<number, bigint>>();
  for (const p of plan) {
    const { issue, condition, metres } = p;
    if (!costsByItem.has(issue.item_id)) costsByItem.set(issue.item_id, await exitCostsNow(tx, c, issue.item_id));
    const { slices } = await pendingSlices(tx, c, issue.item_id);
    const slice = slices.find((s) => s.event === issue.event_id);
    // the exit's actual part now: its covered metres at their current (adjusted) cost, plus pending metres covered later
    const coveredNow = costsByItem.get(issue.item_id)!.get(issue.event_id) ?? BigInt(issue.covered_cost);
    const actualQty = BigInt(issue.covered_qty) + (slice?.coveredQty ?? 0n);
    const actualCost = coveredNow + (slice?.coveredCost ?? 0n);
    const pendingQty = slice ? slice.pending : 0n, pendingValue = slice ? slice.value : 0n;
    const { rows: [prior] } = await tx.query(
      `select coalesce(sum(actual_qty), 0)::text as aq, coalesce(sum(actual_cost), 0)::text as ac from sales_return_lines where issue_line_id = $1`, [issue.id]);
    const actualLeft = actualQty - BigInt(prior.aq), actualCostLeft = actualCost - BigInt(prior.ac);
    const remaining = actualLeft + pendingQty;
    if (remaining <= 0n) fail('لا كمية قابلة للرد من أصل الخروج', 409, { code: 'insufficient_remaining' });
    // the returned metres take their share of what is still actual and what is still estimated, never one for the other
    const pendBack = pendingQty === 0n ? 0n : metres >= remaining ? pendingQty : roundRatio(metres * pendingQty, remaining);
    const actBack = metres - pendBack;
    const actCostBack = actBack === 0n ? 0n : actBack >= actualLeft ? actualCostLeft : roundRatio(actualCostLeft * actBack, actualLeft);
    const pendCostBack = pendBack === 0n ? 0n : pendBack >= pendingQty ? pendingValue : roundRatio(pendingValue * pendBack, pendingQty);
    // the rolls the sale took, less what earlier returns already put back on them
    const { rows: earlier } = await tx.query('select rolls from sales_return_lines where issue_line_id = $1', [issue.id]);
    const back = new Map<number, bigint>();
    for (const e of earlier) for (const r of e.rolls ?? []) back.set(Number(r.roll_id), (back.get(Number(r.roll_id)) ?? 0n) + mtrIn(r.metres, 'r', 'r'));
    let need = metres;
    const rolls: Pick[] = [];
    for (const r of issue.rolls ?? []) {
      if (need <= 0n) break;
      const room = mtrIn(r.metres, 'r', 'r') - (back.get(Number(r.roll_id)) ?? 0n);
      if (room <= 0n) continue;
      const x = room < need ? room : need;
      rolls.push({ roll_id: Number(r.roll_id), metres: x });
      need -= x;
    }
    let eventId: number | null = null;
    let pieces: any[] = [];
    if (condition === 'damaged') {
      // no economic benefit: no stock comes back; the exit's cost moves from cost of sales to loss (FUL10)
      const loss = await roleAccount(tx, c, 'loss', date), cogs = await roleAccount(tx, c, 'cogs', date);
      if (actCostBack > 0n) journal.push(side(loss, actCostBack, 0n)!, side(cogs, 0n, actCostBack)!);
      if (pendCostBack > 0n) journal.push(side(loss, pendCostBack, 0n)!, side(await roleAccount(tx, c, 'pending_cogs', date), 0n, pendCostBack)!);
    } else {
      const r = await returnMetres(tx, c, { date, itemId: issue.item_id, warehouseId: wh.id, metres, actualQty: actBack, actualCost: actCostBack, pendingQty: pendBack, pendingCost: pendCostBack,
        rolls, quarantine: condition === 'quarantine' });
      journal.push(...(r.lines as Line[]));
      eventId = r.eventId;
      pieces = r.pieces;
    }
    await tx.query('update sales_issue_lines set returned = returned + $2::bigint, returned_pending = returned_pending + $3::bigint where id = $1', [issue.id, metres.toString(), pendBack.toString()]);
    // the consideration this return may settle later by a note: the sold line's share by metres (FIN09)
    const { rows: [il] } = await tx.query('select * from sales_invoice_lines where issue_line_id = $1 limit 1', [issue.id]);
    const { rows: [dl] } = await tx.query('select * from sales_delivery_lines where issue_line_id = $1 limit 1', [issue.id]);
    let lineNet = 0n, lineVat = 0n, lineMetres = BigInt(issue.metres), invoiceLineId = il?.id ?? null;
    if (il) { lineNet = BigInt(il.net); lineVat = BigInt(il.vat); }
    else if (dl) {
      if (dl.invoice_line_id) {
        const { rows: [bil] } = await tx.query('select * from sales_invoice_lines where id = $1', [dl.invoice_line_id]);
        lineNet = BigInt(dl.net) > 0n ? BigInt(dl.net) : roundRatio(BigInt(bil.net) * BigInt(dl.metres), bil.metres ? BigInt(bil.metres) : BigInt(dl.metres));
        lineVat = roundRatio(BigInt(bil.vat) * lineNet, BigInt(bil.net) > 0n ? BigInt(bil.net) : 1n);
        invoiceLineId = bil.id;
      } else {
        const { rows: [after] } = await tx.query('select * from sales_invoice_lines where delivery_line_id = $1 limit 1', [dl.id]);
        lineNet = BigInt(dl.net); lineVat = BigInt(dl.vat); invoiceLineId = after?.id ?? null;
      }
    }
    const { rows: [pr] } = await tx.query('select coalesce(sum(metres), 0)::text as m from sales_return_lines where issue_line_id = $1', [issue.id]);
    const net = partOf(lineNet, lineMetres, BigInt(pr.m), metres), vat = partOf(lineVat, lineMetres, BigInt(pr.m), metres);
    const unit = il?.unit_snapshot ?? null;
    const contract = unit?.factor ? roundRatio(metres * (D / QTY) * D, fromNumeric(unit.factor)) : null;
    out.push({ issue, condition, metres, actBack, actCostBack, pendBack, pendCostBack, eventId, rolls, pieces, invoiceLineId, deliveryLineId: dl?.id ?? null, net, vat, contract });
  }
  const reference = textOrNull(input.reference, 40, 'reference', 'رقم المرتجع') ?? await nextRef(tx, c, 'SR');
  const doc = await postDoc(tx, c, { kind: 'return', date, branchId, partyId: party.id, requestId: requestId ? `ret:${requestId}` : null,
    description: `استلام مرتجع مبيعات ${reference}`, lines: journal.filter(Boolean), payload: { reference } });
  const { rows: [ret] } = await tx.query(
    `insert into sales_returns(company_id, reference, date, branch_id, party_id, invoice_document_id, delivery_part_id, warehouse_id, reason, receipt_ref, document_id, request_id, request_hash, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [c.companyId, reference, date, branchId, party.id, blank(input.invoice_id) ? null : Number(input.invoice_id), blank(input.delivery_part_id) ? null : Number(input.delivery_part_id),
      wh.id, reason, textOrNull(input.receipt_ref, 200, 'receipt_ref', 'مرجع الاستلام'), doc.id, requestId, hash, c.userId]);
  for (const o of out) {
    await tx.query(
      `insert into sales_return_lines(company_id, return_id, issue_line_id, invoice_line_id, delivery_line_id, item_id, condition, metres, contract_qty, actual_qty, actual_cost, pending_qty, pending_cost,
         net, vat, roll_id, event_id, rolls) values ($1,$2,$3,$4,$5,$6,$7,$8::bigint,$9,$10::bigint,$11::bigint,$12::bigint,$13::bigint,$14::bigint,$15::bigint,$16,$17,$18)`,
      [c.companyId, ret.id, o.issue.id, o.invoiceLineId, o.deliveryLineId, o.issue.item_id, o.condition, o.metres.toString(), o.contract == null ? null : dec8Text(o.contract),
        o.actBack.toString(), o.actCostBack.toString(), o.pendBack.toString(), o.pendCostBack.toString(), o.net.toString(), o.vat.toString(),
        o.pieces[0]?.roll_id ?? null, o.eventId, JSON.stringify(o.rolls.map((r: Pick) => ({ roll_id: r.roll_id, metres: metresText(r.metres) })))]);
  }
  await audit(tx, c, 'sales.return', 'sales_return', ret.id, { reason, after: { reference, document_id: doc.id } });
  return readReturn(tx, c, ret.id);
}

export async function readReturn(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [r] } = await tx.query(
    `select r.*, p.name as party_name, w.name as warehouse_name, s.number as document_number, e.number as entry_number, inv.number as invoice_number
     from sales_returns r join parties p on p.id = r.party_id join warehouses w on w.id = r.warehouse_id left join sal_documents s on s.id = r.document_id
     left join journal_entries e on e.id = s.entry_id left join sal_documents inv on inv.id = r.invoice_document_id where r.id = $1 and r.company_id = $2`, [id, c.companyId]);
  if (!r) fail('المرتجع غير موجود', 404);
  const { rows: lines } = await tx.query(
    `select l.*, i.code as item_code, i.name_ar as item_name, rl.barcode from sales_return_lines l join items i on i.id = l.item_id left join rolls rl on rl.id = l.roll_id
     where l.return_id = $1 order by l.id`, [id]);
  const { rows: notes } = await tx.query(
    `select distinct d.id, d.number, d.kind, d.date from sales_note_lines n join sal_documents d on d.id = n.document_id where n.return_line_id = any($1::int[])`, [lines.map((l) => l.id)]);
  const open = lines.reduce((s, l) => s + BigInt(l.net) + BigInt(l.vat) - BigInt(l.settled_net) - BigInt(l.settled_vat), 0n);
  return {
    ret: { ...r, date: day(r.date), financial: open > 0n ? 'pending_settlement' : 'settled', open: moneyText(open),
      note: 'استلام المرتجع لا يعدل المبلغ المستحق حتى إصدار الإشعار المالي' },
    lines: lines.map((l) => ({ ...l, metres: metresText(BigInt(l.metres)), contract_qty: l.contract_qty == null ? null : dec8Text(fromNumeric(l.contract_qty)),
      actual_qty: metresText(BigInt(l.actual_qty)), actual_cost: moneyText(BigInt(l.actual_cost)), pending_qty: metresText(BigInt(l.pending_qty)), pending_cost: moneyText(BigInt(l.pending_cost)),
      net: moneyText(BigInt(l.net)), vat: moneyText(BigInt(l.vat)), settled_net: moneyText(BigInt(l.settled_net)), settled_vat: moneyText(BigInt(l.settled_vat)),
      open_net: moneyText(BigInt(l.net) - BigInt(l.settled_net)), open_vat: moneyText(BigInt(l.vat) - BigInt(l.settled_vat)) })),
    notes: notes.map((n) => ({ ...n, date: day(n.date) })),
    can: { credit_note: open > 0n ? null : 'سُوّي المقابل ماليًا' },
  };
}

export async function listReturns(tx: Tx, c: Ctx, q: { q?: string; party_id?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select r.id, r.reference, r.date, r.reason, p.name as party_name, inv.number as invoice_number,
       (select coalesce(sum(metres), 0) from sales_return_lines l where l.return_id = r.id)::text as metres,
       (select coalesce(sum(net + vat - settled_net - settled_vat), 0) from sales_return_lines l where l.return_id = r.id)::text as open,
       (select string_agg(distinct condition, ',') from sales_return_lines l where l.return_id = r.id) as conditions
     from sales_returns r join parties p on p.id = r.party_id left join sal_documents inv on inv.id = r.invoice_document_id
     where r.company_id = $1 and ($2::text is null or r.reference ilike $2 or p.name ilike $2) and ($3::int is null or r.party_id = $3) order by r.id desc limit ${cap(300)}`,
    [c.companyId, q.q?.trim() ? `%${q.q.trim()}%` : null, q.party_id ? Number(q.party_id) : null]);
  return rows.map((r) => ({ ...r, date: day(r.date), metres: metresText(BigInt(r.metres)), open: moneyText(BigInt(r.open)), financial: BigInt(r.open) > 0n ? 'pending_settlement' : 'settled' }));
}

// The exits of a customer that can still be returned (from an invoice, a delivery part, or the customer).
export async function returnableExits(tx: Tx, c: Ctx, q: { party_id?: string; invoice_id?: string; delivery_part_id?: string }) {
  requireRead(c);
  const { rows } = await tx.query(
    `select x.id as issue_line_id, x.source_type, x.item_id, i.code as item_code, i.name_ar as item_name, x.metres::text, x.returned::text, x.document_id, d.number, d.kind, d.date,
       x.covered_cost::text, x.pending_cost::text, il.id as invoice_line_id, dl.id as delivery_line_id, dl.part_id
     from sales_issue_lines x join items i on i.id = x.item_id left join sal_documents d on d.id = x.document_id
     left join sales_invoice_lines il on il.issue_line_id = x.id left join sales_delivery_lines dl on dl.issue_line_id = x.id
     where x.company_id = $1 and x.source_type <> 'sample' and x.metres > x.returned and ($2::int is null or x.party_id = $2)
       and ($3::int is null or il.document_id = $3 or dl.invoice_line_id in (select id from sales_invoice_lines where document_id = $3)
         or dl.id in (select delivery_line_id from sales_invoice_lines where document_id = $3))
       and ($4::int is null or dl.part_id = $4) order by x.id`,
    [c.companyId, q.party_id ? Number(q.party_id) : null, q.invoice_id ? Number(q.invoice_id) : null, q.delivery_part_id ? Number(q.delivery_part_id) : null]);
  return rows.map((r) => ({ ...r, date: day(r.date), metres: metresText(BigInt(r.metres)), returned: metresText(BigInt(r.returned)),
    returnable: metresText(BigInt(r.metres) - BigInt(r.returned)), cost: moneyText(BigInt(r.covered_cost) + BigInt(r.pending_cost)) }));
}

// ================================================================ samples (FUL13)

export async function postSample(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  if (requestId) {
    const { rows: [d] } = await tx.query(`select id from sal_documents where company_id = $1 and request_id = $2`, [c.companyId, `smp:${requestId}`]);
    if (d) return readSample(tx, c, d.id);
  }
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const branchId = await branchFor(tx, c, input.branch_id);
  const wh = await warehouseFor(tx, c, input.warehouse_id, branchId);
  const itemId = Number(input.item_id);
  const { rows: [it] } = await tx.query('select id, kind, name_ar from items where id = $1 and company_id = $2', [itemId, c.companyId]);
  if (!it) bad('item_id', 'حدد الصنف');
  if (it.kind === 'service') fail('العينة من قماش فعلي؛ الخدمة لا تصرف كلفّات', 409, { code: 'business_rule' });
  const purpose = textOrNull(input.purpose, 500, 'purpose', 'الغرض');
  if (!purpose) bad('purpose', 'أدخل غرض العينة وسببها');
  // the tax review is an explicit choice, never an unknown default (FUL03.6)
  if (!['none', 'deemed'].includes(String(input.tax_review))) bad('tax_review', 'راجع المعالجة الضريبية واختر: لا توريد خاضع، أو توريد مفترض خاضع');
  const picks = picksOf(input.rolls, 'rolls');
  const metres = picks.length ? picks.reduce((s, p) => s + p.metres, 0n) : mtrIn(input.metres, 'metres', 'الأمتار');
  // a sample comes from real free stock only: never quarantine, another's reservation, or below zero (SF12)
  const a = await rollAvailability(tx, c, itemId, wh.id, null);
  const held = a.rolls.filter((r) => r.status === 'quarantine').reduce((s, r) => s + r.length, 0n);
  const reserved = a.rolls.reduce((s, r) => s + r.reserved, 0n);
  const free = a.place - held - reserved;
  if (metres > free) fail(`الحر الفعلي ${metresText(free > 0n ? free : 0n)} م فقط؛ العينة لا تصرف بالسالب`, 409, { code: 'insufficient_remaining' });
  const exit = await sellMetres(tx, c, { date, itemId, warehouseId: wh.id, metres, rolls: picks.length ? picksText(picks) : undefined, reason: 'issue' });
  const cost = exit.coveredCost + exit.uncoveredCost;
  const samples = await salesAccount(tx, c, 'samples', date), cogs = await roleAccount(tx, c, 'cogs', date);
  const lines: Line[] = [...(exit.lines as Line[]), side(samples, cost, 0n)!, side(cogs, 0n, cost)!];
  let vat = 0n, base = 0n;
  if (input.tax_review === 'deemed') {
    const tax = await saleTax(tx, c, input.tax_definition_id, date, 'tax_definition_id');
    base = blank(input.tax_base) ? cost : money(input.tax_base, 'tax_base', 'وعاء الضريبة');
    vat = roundRatio(base * rateBpOf(tax), 10_000n);
    if (!textOrNull(input.tax_evidence, 500, 'tax_evidence', 'المستند المؤيد')) bad('tax_evidence', 'أدخل المستند المؤيد للتوريد المفترض');
    if (vat > 0n) lines.push(side(samples, vat, 0n)!, side(tax.output_account_id, 0n, vat)!);
  }
  const doc = await postDoc(tx, c, { kind: 'sample', date, branchId, partyId: null, requestId: requestId ? `smp:${requestId}` : null, description: `صرف عينة: ${purpose}`, lines,
    payload: { item_id: itemId, warehouse_id: wh.id, metres: metresText(metres), cost_h: cost.toString(), vat_h: vat.toString(), base_h: base.toString(), purpose,
      beneficiary: textOrNull(input.beneficiary, 200, 'beneficiary', 'المستفيد'), tax_review: input.tax_review, tax_evidence: input.tax_evidence ?? null,
      rolls: exit.rolls.map((r: any) => ({ roll_id: r.roll_id, metres: metresText(r.metres) })) } });
  await tx.query(
    `insert into sales_issue_lines(company_id, source_type, document_id, item_id, warehouse_id, metres, covered_qty, covered_cost, pending_qty, pending_cost, cost_source, event_id, rolls)
     values ($1,'sample',$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10,$11,$12)`,
    [c.companyId, doc.id, itemId, wh.id, metres.toString(), exit.covered.toString(), exit.coveredCost.toString(), exit.uncovered.toString(), exit.uncoveredCost.toString(), exit.source, exit.eventId,
      JSON.stringify(exit.rolls.map((r: any) => ({ roll_id: r.roll_id, metres: metresText(r.metres) })))]);
  return readSample(tx, c, doc.id);
}
export async function readSample(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.*, e.number as entry_number, i.code as item_code, i.name_ar as item_name from sal_documents d left join journal_entries e on e.id = d.entry_id
     left join items i on i.id = (d.payload->>'item_id')::int where d.id = $1 and d.company_id = $2 and d.kind = 'sample'`, [id, c.companyId]);
  if (!d) fail('سند العينة غير موجود', 404);
  const p = d.payload;
  return { sample: { id: d.id, number: d.number, date: day(d.date), entry_id: d.entry_id, entry_number: d.entry_number, item_code: d.item_code, item_name: d.item_name, metres: p.metres,
    cost: isManager(c) ? moneyText(BigInt(p.cost_h)) : null, vat: moneyText(BigInt(p.vat_h)), purpose: p.purpose, beneficiary: p.beneficiary, tax_review: p.tax_review, rolls: p.rolls } };
}
export async function listSamples(tx: Tx, c: Ctx) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.number, d.date, d.payload, i.code as item_code, i.name_ar as item_name from sal_documents d left join items i on i.id = (d.payload->>'item_id')::int
     where d.company_id = $1 and d.kind = 'sample' order by d.id desc limit ${cap(300)}`, [c.companyId]);
  return rows.map((r) => ({ id: r.id, number: r.number, date: day(r.date), item_code: r.item_code, item_name: r.item_name, metres: r.payload.metres, purpose: r.payload.purpose,
    beneficiary: r.payload.beneficiary, tax_review: r.payload.tax_review, cost: isManager(c) ? moneyText(BigInt(r.payload.cost_h)) : null }));
}

export { salesSettings };

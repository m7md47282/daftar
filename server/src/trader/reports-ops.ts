// Qoyod-parity operational reports (2026-11-22): ملخص المبيعات والمشتريات، أعمار عروض الأسعار المفتوحة، أعمار أوامر
// الشراء المفتوحة، تقرير مواقع المنتجات، تقرير معدل دوران المخزون، تقرير حركة المخزون، تقرير السندات، تقرير عمليات
// المستخدمين. Read only. Steps, filters, columns and formulas follow Qoyod; see docs/workflows/qoyod-reports-parity-operational.md.
// Money is integer halalas until shaped; fabric metres are ten-thousandths (QTY) as everywhere in the engine.
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { today } from '../core/audit.ts';
import { toStr } from '../core/money.ts';
import { pageQuery } from '../core/paging.ts';
import { stockAsOf } from './purchasing.ts';
import { QTY, averageOf, qtyText, roundRatio } from './purchase-math.ts';
import { stepBack } from './reports.ts';
import { applyExit, applyKnownExit, coverReceipt, emptyCost, exitCost, type ItemCost } from './sales-math.ts';

const isDay = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const yearStart = () => today().slice(0, 4) + '-01-01';
const prevDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;
// a list of ids from ?x=1,2,3 (or an array)
export const idList = (v: unknown): number[] => (Array.isArray(v) ? v : String(v ?? '').split(','))
  .map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
// a quantity in ten-thousandths as text, sign kept
const qt = (m: bigint) => qtyText(m);
// halalas over a quantity in ten-thousandths: the price of one unit, in halalas
const unitPrice = (value: bigint, q: bigint) => (q > 0n ? roundRatio(value * QTY, q) : 0n);
// numeric text from Postgres (up to 8 places) to ten-thousandths
function q4(v: unknown): bigint {
  const s = String(v ?? '0');
  const neg = s.startsWith('-');
  const [i, f = ''] = (neg ? s.slice(1) : s).split('.');
  const base = BigInt(i || '0') * QTY + BigInt((f + '0000').slice(0, 4));
  const up = f.length > 4 && Number(f[4]) >= 5 ? 1n : 0n;
  return neg ? -(base + up) : base + up;
}
async function companyHead(tx: Tx, c: Ctx) {
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  return { name: co?.name ?? '', vat_number: co?.vat_number ?? null };
}

// ================================================================ 1. ملخص المبيعات والمشتريات (inventory_report)
// One row per product: purchases (average purchase price, quantity, average return value, returned quantity, total) and
// sales (the same). Average = value ÷ quantity; total = bought (sold) value − returned value. Values are before VAT, in
// riyals. Both engines and the older invoice screens. Filters: period, branches («المواقع»), one party («الجهة»), type,
// and «إظهار المنتجات الغير مخزونة» (services are left out unless asked).
export type SummaryOpts = { from?: string; to?: string; branch_ids?: number[]; party_id?: number | null; type?: string; services?: boolean };
export async function salesPurchasesSummary(tx: Tx, c: Ctx, r: SummaryOpts) {
  const from = isDay(r.from) ? r.from : yearStart(), to = isDay(r.to) ? r.to : today();
  const type = r.type === 'sales' || r.type === 'purchases' ? r.type : 'both';
  const branches = r.branch_ids?.length ? r.branch_ids : null;
  const P = [c.companyId, from, to, branches, r.party_id ?? null];
  const K = `coalesce(nullif(d.payload->>'gross_sar_h', '')::numeric / nullif(nullif(d.payload->>'gross_h', '')::numeric, 0), 1)`;
  const { rows } = await tx.query(
    `with parts as (
       select 'sales' as side, 'go' as dir, l.item_id, case when l.metres is not null then l.metres::numeric / 10000 else coalesce(l.base_metres, l.contract_qty) end as q,
         round(l.net * ${K}) as v
       from sales_invoice_lines l join sal_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.date between $2 and $3 and ($4::int[] is null or d.branch_id = any($4)) and ($5::int is null or d.party_id = $5)
         and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       union all
       select 'sales', 'back', rl.item_id, rl.metres::numeric / 10000,
         round(case when rl.net > 0 then rl.net::numeric else coalesce(il.net::numeric * rl.metres / nullif(il.metres, 0), 0) end * coalesce(${K}, 1))
       from sales_return_lines rl join sales_returns x on x.id = rl.return_id
         left join sales_invoice_lines il on il.id = rl.invoice_line_id left join sal_documents d on d.id = il.document_id
       where x.company_id = $1 and x.date between $2 and $3 and ($4::int[] is null or x.branch_id = any($4)) and ($5::int is null or x.party_id = $5)
       union all
       select case when v.kind in ('sale','sale_return') then 'sales' else 'purchases' end, case when v.kind in ('sale','purchase') then 'go' else 'back' end,
         l.item_id, (l.qty_milli + l.free_qty_milli)::numeric * l.factor_milli / 1000000, l.net
       from invoice_lines l join invoices v on v.id = l.invoice_id
       where l.company_id = $1 and v.date between $2 and $3 and ($4::int[] is null or v.branch_id = any($4)) and ($5::int is null or v.party_id = $5)
       union all
       select 'purchases', 'go', coalesce(l.item_id, nullif(l.item_snapshot->>'service_id', '')::int),
         case when l.metres > 0 then l.metres::numeric / 10000 else coalesce(l.order_quantity, 1) end, l.net_base - l.discount_base
       from purchasing_document_lines l join pur_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state <> 'reversed' and d.date between $2 and $3 and ($4::int[] is null or d.branch_id = any($4))
         and ($5::int is null or d.party_id = $5) and (l.item_id is not null or nullif(l.item_snapshot->>'service_id', '') is not null)
       union all
       select 'purchases', 'back', x.item_id, x.metres::numeric / 10000, x.net_base
       from pur_source_corrections x join pur_documents d on d.id = x.document_id
       where x.company_id = $1 and x.kind = 'return' and x.item_id is not null and d.date between $2 and $3 and ($4::int[] is null or d.branch_id = any($4))
         and ($5::int is null or d.party_id = $5)
     )
     select p.side, p.dir, p.item_id, i.code, i.name_ar, i.kind, sum(p.q)::text as q, sum(p.v)::bigint::text as v
     from parts p join items i on i.id = p.item_id
     group by p.side, p.dir, p.item_id, i.code, i.name_ar, i.kind`, P);
  const items = new Map<number, any>();
  for (const x of rows) {
    if (x.kind === 'service' && !r.services) continue;
    if (type !== 'both' && x.side !== type) continue;
    const it = items.get(x.item_id) ?? { item_id: x.item_id, code: x.code, name: x.name_ar, kind: x.kind, purchases: blankSide(), sales: blankSide() };
    const s = it[x.side];
    if (x.dir === 'go') { s.q += q4(x.q); s.v += BigInt(x.v); } else { s.rq += q4(x.q); s.rv += BigInt(x.v); }
    items.set(x.item_id, it);
  }
  let tp = 0n, ts = 0n;
  const out = [...items.values()].sort((a, b) => String(a.code).localeCompare(String(b.code))).map((it) => {
    const p = shapeSide(it.purchases), s = shapeSide(it.sales);
    tp += (it.purchases.v as bigint) - (it.purchases.rv as bigint); ts += (it.sales.v as bigint) - (it.sales.rv as bigint);
    return { item_id: it.item_id, code: it.code, name: it.name, kind: it.kind, purchases: p, sales: s };
  });
  const { rows: parties } = await tx.query(`select id, name, kind, reference from parties where company_id = $1 and kind in ('customer','supplier') order by name`, [c.companyId]);
  return { from, to, type, company: await companyHead(tx, c), rows: out, totals: { purchases: toStr(tp), sales: toStr(ts) },
    options: { parties: parties.map((p) => ({ id: p.id, name: p.name, kind: p.kind, reference: p.reference })) } };
}
const blankSide = () => ({ q: 0n, v: 0n, rq: 0n, rv: 0n });
function shapeSide(s: { q: bigint; v: bigint; rq: bigint; rv: bigint }) {
  return { average_price: toStr(unitPrice(s.v, s.q)), qty: qt(s.q), average_return: toStr(unitPrice(s.rv, s.rq)), return_qty: qt(s.rq),
    value: toStr(s.v), return_value: toStr(s.rv), total: toStr(s.v - s.rv) };
}

// ================================================================ 2–3. أعمار عروض الأسعار / أوامر الشراء المفتوحة
// As of «في تاريخ»: every open document, by party, «المبلغ (العدد)». With «مقارنة بفترة سابقة» and «عدد الفترات» the
// documents are spread by their own date over the columns: the first column holds those dated after the first earlier
// date up to the as-of date, each next column the period before, and the last column everything older; «المجموع» adds
// the columns. Open quote: the latest version, saved / submitted / accepted (or rejected after the date), with quantity
// not converted or cancelled and no sales invoice issued from it by the date; its amount is its total with VAT in riyals.
// Open purchase order: approved by the date (or cancelled after it) with quantity still to bill by the date; its amount
// is the unbilled value before VAT in riyals (the whole order while nothing is billed).
export type AgedOpts = { date?: string; compare?: string | null; periods?: number | null; branch_id?: number | null };
function agedColumns(r: AgedOpts) {
  const date = isDay(r.date) ? r.date : today();
  const unit = ['year', 'month', 'quarter', 'week'].includes(String(r.compare)) ? String(r.compare) : null;
  const n = unit ? Math.min(12, Math.max(1, Number(r.periods) || 1)) : 0;
  return { date, unit, columns: [date, ...Array.from({ length: n }, (_, k) => stepBack(date, unit!, k + 1))] };
}
function agedShape(docs: { party_id: number | null; party: string; reference: string | null; date: string; amount: bigint; doc: any }[], columns: string[]) {
  // the column a document's date falls in: after the next date, up to this one; the last column takes the rest
  const col = (d: string) => { for (let k = 0; k < columns.length - 1; k++) if (d > columns[k + 1]) return k; return columns.length - 1; };
  const parties = new Map<string, any>();
  const zero = () => columns.map(() => ({ amount: 0n, count: 0 }));
  const totals = zero();
  for (const x of docs) {
    const key = String(x.party_id ?? `p:${x.party}`);
    const row = parties.get(key) ?? { party_id: x.party_id, name: x.party, reference: x.reference, cells: zero(), documents: [] as any[] };
    const k = col(x.date);
    row.cells[k].amount += x.amount; row.cells[k].count += 1;
    totals[k].amount += x.amount; totals[k].count += 1;
    row.documents.push({ ...x.doc, date: x.date, amount: toStr(x.amount), column: k });
    parties.set(key, row);
  }
  const cell = (c: { amount: bigint; count: number }) => ({ amount: toStr(c.amount), count: c.count });
  const sum = (cs: { amount: bigint; count: number }[]) => cs.reduce((t, c) => ({ amount: t.amount + c.amount, count: t.count + c.count }), { amount: 0n, count: 0 });
  const rows = [...parties.values()].sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar'))
    .map((p) => ({ party_id: p.party_id, name: p.name, reference: p.reference, cells: p.cells.map(cell), total: cell(sum(p.cells)), documents: p.documents }));
  return { rows, totals: { cells: totals.map(cell), total: cell(sum(totals)) } };
}

export async function quoteAging(tx: Tx, c: Ctx, r: AgedOpts) {
  const { date, unit, columns } = agedColumns(r);
  const { rows } = await tx.query(
    `select q.id, q.root_id, q.reference, q.version, q.date::text as date, q.valid_until::text as valid_until, q.status, q.party_id,
       coalesce(p.name, q.prospect->>'name', '—') as party, p.reference as party_ref,
       round((select coalesce(sum(l.net + l.vat), 0) from sales_quote_lines l where l.quote_id = q.id and l.alternative_of is null)::numeric * q.rate / 1000000)::bigint::text as amount,
       exists (select 1 from sales_quote_lines l where l.quote_id = q.id and l.alternative_of is null
         and l.qty - l.cancelled_qty - coalesce((select sum(x.qty) from sales_quote_conversions x join sales_quote_lines k on k.id = x.quote_line_id
             join sales_quotes kq on kq.id = k.quote_id where kq.root_id = q.root_id and k.line_key = l.line_key and not x.released and x.created_at::date <= $2), 0) > 0) as remaining,
       exists (select 1 from sal_documents d where d.company_id = q.company_id and d.kind = 'invoice' and (d.payload->>'quote_root_id')::int = q.root_id and d.date <= $2
         and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)) as invoiced
     from sales_quotes q left join parties p on p.id = q.party_id
     where q.company_id = $1 and q.date <= $2 and ($3::int is null or q.branch_id = $3)
       and (q.status in ('saved','submitted','accepted') or (q.status = 'rejected' and q.decided_at::date > $2))
     order by q.date, q.id`, [c.companyId, date, r.branch_id ?? null]);
  const open = rows.filter((x) => x.remaining && !x.invoiced);
  const docs = open.map((x) => ({ party_id: x.party_id, party: x.party, reference: x.party_ref ?? null, date: x.date, amount: BigInt(x.amount),
    doc: { id: x.id, number: x.reference, version: x.version, status: x.status, valid_until: x.valid_until, expired: !!x.valid_until && x.valid_until < date } }));
  return { date, compare: unit, columns, company: await companyHead(tx, c), ...agedShape(docs, columns) };
}

export async function poAging(tx: Tx, c: Ctx, r: AgedOpts) {
  const { date, unit, columns } = agedColumns(r);
  const { rows: orders } = await tx.query(
    `select o.id, o.reference, o.date::text as date, o.rate::text as rate, o.currency, o.state, o.party_id, coalesce(p.name, '—') as party, p.reference as party_ref,
       o.remainder_cancelled_at is not null and o.remainder_cancelled_at::date <= $2 as remainder_closed
     from purchase_orders o left join parties p on p.id = o.party_id
     where o.company_id = $1 and o.date <= $2 and ($3::int is null or o.branch_id = $3) and o.approved_at is not null and o.approved_at::date <= $2
       and (o.state = 'approved' or (o.state = 'cancelled' and o.cancelled_at::date > $2))
     order by o.date, o.id`, [c.companyId, date, r.branch_id ?? null]);
  const ids = orders.map((o) => o.id as number);
  const { rows: lines } = ids.length ? await tx.query(
    `select l.id, l.order_id, l.quantity::text as quantity, l.cancelled_quantity::text as cancelled, l.price::text as price, l.discount::text as discount,
       coalesce((select sum(b.order_quantity) from purchasing_document_lines b join pur_documents d on d.id = b.document_id
         where b.order_line_id = l.id and d.kind = 'invoice' and d.state = 'posted' and d.reversed_by is null and d.date <= $2), 0)::text as billed
     from purchase_order_lines l where l.order_id = any($1::int[])`, [ids, date]) : { rows: [] as any[] };
  const milli = (v: string | null) => { const [i, f = ''] = String(v ?? '0').split('.'); return BigInt(i || '0') * 1000n + BigInt((f + '000').slice(0, 3)); };
  const docs: any[] = [];
  for (const o of orders) {
    let open = 0n, any = false;
    for (const l of lines.filter((x) => x.order_id === o.id)) {
      if (l.quantity == null) continue;
      const ordered = milli(l.quantity);
      const left = ordered - milli(l.billed) - (o.remainder_closed ? milli(l.cancelled) : 0n);
      if (left <= 0n) continue;
      any = true;
      if (l.price == null) continue;
      // the remaining quantity at the line price, less its share of the line discount
      open += roundRatio(left * BigInt(l.price), 1000n) - (ordered > 0n ? roundRatio(BigInt(l.discount) * left, ordered) : 0n);
    }
    if (!any) continue;
    const sar = roundRatio(open * BigInt(o.rate), 1_000_000n);
    docs.push({ party_id: o.party_id, party: o.party, reference: o.party_ref ?? null, date: o.date, amount: sar,
      doc: { id: o.id, number: o.reference, currency: o.currency, original: toStr(open) } });
  }
  return { date, compare: unit, columns, company: await companyHead(tx, c), ...agedShape(docs, columns) };
}

// ================================================================ the engine's average-cost replay, event by event
// The same replay as the purchasing engine's fold (purchasing.ts): every stock event of the item in sequence, its cost
// adjustments dated by then, the estimate card for metres sold short. Each event keeps the state after it and its value
// change, so a report reads the movement's cost, the average, the quantity on hand and the valuation as they stood.
type Moved = { id: number; seq: number; kind: string; date: string | null; warehouse_id: number; qty: bigint; delta: bigint; cogs: bigint; after: ItemCost };
async function replay(tx: Tx, c: Ctx, itemId: number, asOf: string | null) {
  const { rows: [v] } = await tx.query('select estimate::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const card = v?.estimate != null && BigInt(v.estimate) > 0n ? BigInt(v.estimate) : null;
  const { rows } = await tx.query(
    `select e.id, e.seq, e.kind, e.warehouse_id, e.qty::text, e.cost::text, e.claim::text, e.pending_qty::text, e.pending_cost::text, d.date::text as date,
       (select coalesce(sum(a.amount),0) from stock_cost_adjustments a left join pur_documents p on p.id = a.document_id
        where a.event_id = e.id and ($3::date is null or p.date is null or p.date <= $3))::text as adj
     from stock_events e left join stock_event_dates d on d.event_id = e.id
     where e.company_id = $1 and e.item_id = $2 and ($3::date is null or d.date is null or d.date <= $3) order by e.seq`, [c.companyId, itemId, asOf]);
  let state = emptyCost();
  let cogs = 0n, loss = 0n;
  const events: Moved[] = [];
  for (const e of rows) {
    const before = state.value, cogsBefore = cogs;
    const qty = BigInt(e.qty);
    const cost = BigInt(e.cost) + BigInt(e.adj);
    let signed = qty;
    if (e.kind === 'receipt') {
      if (qty < 0n) {
        const quantity = state.quantity + qty;
        const ideal = state.value + cost;
        state = quantity <= 0n ? { ...state, quantity, value: 0n, average: 0n } : { ...state, quantity, value: ideal, average: averageOf(ideal, quantity), lastActual: averageOf(ideal, quantity) };
      } else {
        const got = coverReceipt(state, qty, cost);
        state = got.state; cogs += got.actualCogs;
      }
    } else if (e.kind === 'issue' || e.kind === 'damage') {
      signed = -qty;
      const pendingQty = BigInt(e.pending_qty ?? 0), pendingCost = BigInt(e.pending_cost ?? 0);
      if (e.kind === 'issue' && (pendingQty !== 0n || pendingCost !== 0n)) {
        state = applyKnownExit(state, qty, BigInt(e.cost), pendingQty, pendingCost);
        cogs += BigInt(e.cost);
      } else {
        const exit = exitCost(state, qty, card);
        state = applyExit(state, qty, card);
        if (e.kind === 'issue') cogs += exit.coveredCost; else loss += exit.coveredCost;
      }
    } else if (e.kind === 'customer_return') {
      const pendingQty = BigInt(e.pending_qty ?? 0), pendingCost = BigInt(e.pending_cost ?? 0);
      const actualQty = qty - pendingQty;
      if (pendingQty > 0n) state = { ...state, quantity: state.quantity + pendingQty, value: state.value + pendingCost, pendingQty: state.pendingQty - pendingQty, pendingValue: state.pendingValue - pendingCost };
      if (actualQty > 0n) { const got = coverReceipt(state, actualQty, BigInt(e.cost)); state = got.state; cogs += got.actualCogs; }
      cogs -= BigInt(e.cost);
    } else {
      signed = -qty;
      state = applyExit(state, qty, card);
    }
    events.push({ id: e.id, seq: e.seq, kind: e.kind, date: e.date, warehouse_id: e.warehouse_id, qty: signed, delta: state.value - before, cogs: cogs - cogsBefore, after: state });
  }
  // the engine closes a value left on no metres to rounding
  if (state.quantity === 0n && state.value !== 0n) state = { ...state, value: 0n, average: 0n };
  return { state, cogs, loss, events };
}

async function stockItems(tx: Tx, c: Ctx, r: { item_id?: number | null; category_id?: number | null; q?: string }) {
  const { rows } = await tx.query(
    `select i.id, i.code, i.name_ar, i.base_unit, i.category_id, coalesce(k.name, i.category) as category
     from items i left join item_categories k on k.id = i.category_id
     where i.company_id = $1 and exists (select 1 from stock_events e where e.company_id = i.company_id and e.item_id = i.id)
       and ($2::int is null or i.id = $2) and ($3::int is null or i.category_id = $3) and ($4 = '' or i.code ilike '%' || $4 || '%' or i.name_ar ilike '%' || $4 || '%')
     order by i.code`, [c.companyId, r.item_id ?? null, r.category_id ?? null, (r.q ?? '').trim()]);
  return rows;
}
async function categoryOptions(tx: Tx, c: Ctx) {
  const { rows } = await tx.query('select id, code, name from item_categories where company_id = $1 order by code_key', [c.companyId]);
  return rows;
}
async function warehouseNames(tx: Tx, c: Ctx) {
  const { rows } = await tx.query('select w.id, w.name, w.branch_id, b.name as branch_name from warehouses w join branches b on b.id = w.branch_id where w.company_id = $1 order by w.branch_id, w.id', [c.companyId]);
  return rows;
}

// ================================================================ 4. تقرير مواقع المنتجات (inventory_location)
// The quantity of each product in each location as of the date, one column per location chosen («إظهار الكل» = every
// warehouse) and «المجموع». A location in daftar is a warehouse (each under its branch). Today's figure is the stock
// as it stands; an earlier date is the engine's replay to the end of that day.
export async function stockLocations(tx: Tx, c: Ctx, r: { date?: string; warehouse_ids?: number[]; q?: string; category_id?: number | null }) {
  const date = isDay(r.date) && r.date < today() ? r.date : null;
  const all = await warehouseNames(tx, c);
  const chosen = r.warehouse_ids?.length ? all.filter((w) => r.warehouse_ids!.includes(w.id)) : all;
  const ids = new Set(chosen.map((w) => w.id as number));
  const rows: any[] = [];
  if (!date) {
    const { rows: st } = await tx.query(
      `select i.id, i.code, i.name_ar, i.base_unit, s.warehouse_id, s.qty_milli::text as q
       from item_stock s join items i on i.id = s.item_id
       where s.company_id = $1 and s.qty_milli <> 0 and ($2::int is null or i.category_id = $2) and ($3 = '' or i.code ilike '%' || $3 || '%' or i.name_ar ilike '%' || $3 || '%')
       order by i.code`, [c.companyId, r.category_id ?? null, (r.q ?? '').trim()]);
    const by = new Map<number, any>();
    for (const x of st) {
      if (!ids.has(x.warehouse_id)) continue;
      const it = by.get(x.id) ?? { item_id: x.id, code: x.code, name: x.name_ar, unit: x.base_unit, at: new Map<number, bigint>() };
      it.at.set(x.warehouse_id, (it.at.get(x.warehouse_id) ?? 0n) + BigInt(x.q) * 10n);
      by.set(x.id, it);
    }
    rows.push(...by.values());
  } else {
    for (const it of await stockItems(tx, c, { category_id: r.category_id, q: r.q })) {
      const then = await stockAsOf(tx, c, it.id, date);
      const at = new Map<number, bigint>();
      for (const p of then.places) if (ids.has(p.warehouse_id)) at.set(p.warehouse_id, p.qty);
      if (at.size) rows.push({ item_id: it.id, code: it.code, name: it.name_ar, unit: it.base_unit, at });
    }
  }
  const totals = new Map<number, bigint>();
  let grand = 0n;
  const out = rows.map((x) => {
    let t = 0n;
    const qty: Record<string, string> = {};
    for (const w of chosen) { const q = x.at.get(w.id) ?? 0n; qty[w.id] = qt(q); t += q; totals.set(w.id, (totals.get(w.id) ?? 0n) + q); }
    grand += t;
    return { item_id: x.item_id, code: x.code, name: x.name, unit: x.unit, qty, total: qt(t) };
  });
  return { date: date ?? today(), company: await companyHead(tx, c), locations: chosen.map((w) => ({ id: w.id, name: w.name, branch_name: w.branch_name })),
    rows: out, totals: { qty: Object.fromEntries(chosen.map((w) => [w.id, qt(totals.get(w.id) ?? 0n)])), total: qt(grand) },
    options: { warehouses: all.map((w) => ({ id: w.id, name: w.name, branch_name: w.branch_name })), categories: await categoryOptions(tx, c) } };
}

// ================================================================ 5. تقرير معدل دوران المخزون (inventory_turnover)
// Per product over the period: «المخزون الابتدائي» = stock value at the end of the day before the period, «المخزون
// النهائي» = stock value at the end of its last day, «المخزون المتوسط» = (opening + closing) ÷ 2, «تكلفة البضائع
// المباعة» = the engine's cost of goods sold of the period (sales less customer returns, at average cost; damage is a
// loss, not COGS), «معدل دوران المخزون» = COGS ÷ average stock, «الأيام في المخزون» = days in the period ÷ turnover.
export async function stockTurnover(tx: Tx, c: Ctx, r: { from?: string; to?: string; warehouse_id?: number | null; category_id?: number | null }) {
  const from = isDay(r.from) ? r.from : yearStart(), to = isDay(r.to) ? r.to : today();
  if (from > to) fail('بداية الفترة بعد نهايتها', 400);
  const days = daysBetween(from, to);
  const wh = r.warehouse_id ?? null;
  let tOpen = 0n, tClose = 0n, tCogs = 0n;
  const out: any[] = [];
  for (const it of await stockItems(tx, c, { category_id: r.category_id })) {
    const a = await replay(tx, c, it.id, prevDay(from));
    const b = await replay(tx, c, it.id, to);
    let open = a.state.value, close = b.state.value, cogs = b.cogs - a.cogs;
    let openQ = a.state.quantity, closeQ = b.state.quantity;
    if (wh != null) {
      const [x, y] = [await stockAsOf(tx, c, it.id, prevDay(from)), await stockAsOf(tx, c, it.id, to)];
      open = x.values.get(wh) ?? 0n; close = y.values.get(wh) ?? 0n;
      openQ = x.places.find((p) => p.warehouse_id === wh)?.qty ?? 0n; closeQ = y.places.find((p) => p.warehouse_id === wh)?.qty ?? 0n;
      cogs = b.events.filter((e) => e.warehouse_id === wh && e.date != null && e.date >= from && e.date <= to).reduce((s, e) => s + e.cogs, 0n);
    }
    if (open === 0n && close === 0n && cogs === 0n) continue;
    tOpen += open; tClose += close; tCogs += cogs;
    out.push({ item_id: it.id, code: it.code, name: it.name_ar, category: it.category, ...turnoverFigures(open, close, cogs, days), opening_qty: qt(openQ), closing_qty: qt(closeQ) });
  }
  return { from, to, days, company: await companyHead(tx, c), rows: out, totals: turnoverFigures(tOpen, tClose, tCogs, days),
    options: { warehouses: (await warehouseNames(tx, c)).map((w) => ({ id: w.id, name: w.name, branch_name: w.branch_name })), categories: await categoryOptions(tx, c) } };
}
function turnoverFigures(open: bigint, close: bigint, cogs: bigint, days: number) {
  const avg = roundRatio(open + close, 2n);
  const turnover = avg > 0n ? Number(cogs) / Number(avg) : null;
  return { opening: toStr(open), closing: toStr(close), average: toStr(avg), cogs: toStr(cogs),
    turnover: turnover == null ? null : turnover.toFixed(2), days: turnover && turnover > 0 ? (days / turnover).toFixed(1) : null };
}

// ================================================================ 6. تقرير حركة المخزون (inventory_movement)
// Every stock movement of the period, oldest first: date, business document, product, to / from location, quantity
// (in +, out −), the movement's cost (the value it added or took at the running average), and after it the average cost,
// the quantity on hand and the stock valuation of the product. Transfers between warehouses move metres between
// locations with no cost. Filters: period, category, location, product.
const EVENT_LABEL: Record<string, string> = { receipt: 'استلام مخزون', issue: 'صرف مخزون', damage: 'إتلاف', supplier_return: 'مرتجع مشتريات', customer_return: 'مرتجع مبيعات' };
const PUR_LABEL: Record<string, string> = { invoice: 'فاتورة مشتريات', receipt: 'استلام مخزون', supplier_return: 'مرتجع مشتريات', opening_stock: 'رصيد افتتاحي', count_gain: 'زيادة جرد',
  issue: 'صرف مخزون', damage: 'إتلاف', shortage: 'تسوية نقص', amend: 'تعديل كمية', writedown: 'انخفاض قيمة', estimate: 'تكلفة تقديرية', source_return: 'مرتجع مصدر' };
const SAL_LABEL: Record<string, string> = { invoice: 'فاتورة مبيعات', delivery: 'تسليم مبيعات', dispatch: 'صرف مبيعات', sample: 'عينة', return: 'مرتجع مبيعات', dispatch_return: 'مرتجع صرف' };
export async function stockMovement(tx: Tx, c: Ctx, r: { from?: string; to?: string; item_id?: number | null; category_id?: number | null; warehouse_id?: number | null }) {
  const from = isDay(r.from) ? r.from : yearStart(), to = isDay(r.to) ? r.to : today();
  const wh = r.warehouse_id ?? null;
  const places = new Map((await warehouseNames(tx, c)).map((w) => [w.id as number, w.name as string]));
  const where = (id: number) => (id === 0 ? 'بالطريق' : places.get(id) ?? `مستودع ${id}`);
  const out: any[] = [];
  let qin = 0n, qout = 0n, vin = 0n, vout = 0n;
  const items = await stockItems(tx, c, { item_id: r.item_id, category_id: r.category_id });
  for (const it of items) {
    const { events } = await replay(tx, c, it.id, to);
    const shown = events.filter((e) => e.date != null && e.date >= from && (wh == null || e.warehouse_id === wh));
    const docs = await eventDocs(tx, c, shown.map((e) => e.id));
    for (const e of shown) {
      const into = e.qty > 0n;
      if (into) { qin += e.qty; vin += e.delta; } else { qout += e.qty; vout += e.delta; }
      out.push({ key: `e${e.id}`, date: e.date, seq: e.seq, doc: docs.get(e.id) ?? { label: EVENT_LABEL[e.kind] ?? e.kind, number: null, source: null, id: null },
        item_id: it.id, code: it.code, name: it.name_ar, category: it.category, to: into ? where(e.warehouse_id) : null, from: into ? null : where(e.warehouse_id),
        qty: qt(e.qty), cost: toStr(e.delta), average: toStr(e.after.average), on_hand: qt(e.after.quantity), valuation: toStr(e.after.value) });
    }
    // transfer documents: metres change place, the value and the average do not
    const { rows: moves } = await tx.query(
      `select t.id, t.number, t.status, t.from_warehouse_id, t.to_warehouse_id, t.sent_date::text as sent, t.received_date::text as received, l->>'metres' as metres
       from stock_transfers t cross join lateral jsonb_array_elements(t.lines) l
       where t.company_id = $1 and (l->>'item_id')::int = $2 and t.status in ('sent','received')`, [c.companyId, it.id]);
    for (const m of moves) {
      const q = q4(m.metres);
      const legs: { date: string; fromId: number; toId: number }[] = [];
      if (m.sent && m.received && m.sent === m.received) legs.push({ date: m.sent, fromId: m.from_warehouse_id, toId: m.to_warehouse_id });
      else {
        if (m.sent) legs.push({ date: m.sent, fromId: m.from_warehouse_id, toId: 0 });
        if (m.received) legs.push({ date: m.received, fromId: 0, toId: m.to_warehouse_id });
      }
      for (const g of legs) {
        if (g.date < from || g.date > to) continue;
        if (wh != null && g.fromId !== wh && g.toId !== wh) continue;
        const last = [...events].filter((e) => e.date != null && e.date <= g.date).pop();
        const st = last?.after ?? emptyCost();
        out.push({ key: `t${m.id}-${g.date}-${g.toId}`, date: g.date, seq: last?.seq ?? 0, doc: { label: 'نقل المخزون', number: String(m.number), source: 'transfer', id: m.id },
          item_id: it.id, code: it.code, name: it.name_ar, category: it.category, to: where(g.toId), from: where(g.fromId),
          qty: qt(q), cost: '0.00', average: toStr(st.average), on_hand: qt(st.quantity), valuation: toStr(st.value) });
      }
    }
  }
  out.sort((a, b) => (a.date === b.date ? (a.code === b.code ? a.seq - b.seq : String(a.code).localeCompare(String(b.code))) : a.date < b.date ? -1 : 1));
  return { from, to, company: await companyHead(tx, c), rows: out, totals: { qty_in: qt(qin), qty_out: qt(qout), cost_in: toStr(vin), cost_out: toStr(vout) },
    options: { warehouses: [...places].map(([id, name]) => ({ id, name })), categories: await categoryOptions(tx, c),
      items: (await stockItems(tx, c, {})).map((i) => ({ id: i.id, code: i.code, name: i.name_ar })) } };
}
// the business document behind each stock event: a purchasing document, a sales issue (delivery, direct sale, sample),
// a customer return, or the purchasing document of a roll move
async function eventDocs(tx: Tx, c: Ctx, ids: number[]) {
  const out = new Map<number, any>();
  if (!ids.length) return out;
  const { rows: pur } = await tx.query(
    `select k.event_id, d.id, d.kind, d.number, d.external_ref from pur_document_links k join pur_documents d on d.id = k.document_id
     where k.company_id = $1 and k.event_id = any($2::int[])
     union all
     select m.event_id, d.id, d.kind, d.number, d.external_ref from roll_moves m join pur_documents d on d.id = m.document_id
     where m.company_id = $1 and m.event_id = any($2::int[])`, [c.companyId, ids]);
  for (const x of pur) if (!out.has(x.event_id)) out.set(x.event_id, { label: PUR_LABEL[x.kind] ?? x.kind, number: x.external_ref ?? String(x.number), source: 'pur', id: x.id, kind: x.kind });
  const { rows: sal } = await tx.query(
    `select s.event_id, d.id, d.kind, d.number from sales_issue_lines s join sal_documents d on d.id = s.document_id where s.company_id = $1 and s.event_id = any($2::int[])`, [c.companyId, ids]);
  for (const x of sal) if (!out.has(x.event_id)) out.set(x.event_id, { label: SAL_LABEL[x.kind] ?? x.kind, number: String(x.number), source: 'sal', id: x.id, kind: x.kind });
  const { rows: ret } = await tx.query(
    `select r.event_id, x.id, x.reference from sales_return_lines r join sales_returns x on x.id = r.return_id where r.company_id = $1 and r.event_id = any($2::int[])`, [c.companyId, ids]);
  for (const x of ret) if (!out.has(x.event_id)) out.set(x.event_id, { label: 'مرتجع مبيعات', number: x.reference, source: 'return', id: x.id, kind: 'return' });
  return out;
}

// ================================================================ 7. تقرير السندات (receipts_report)
// Every receipt and payment voucher: مرجع السند، النوع (عميل / مورد)، جهة الاتصال، المستندات المرتبطة، تاريخ السند،
// تاريخ التخصيص، المبلغ، المبلغ المتبقي (the part not yet allocated: an advance or an unapplied receipt)، نوع العملية
// (قبض / صرف)، الموقع (branch)، المشروع (cost centre)، منشئ السند، الحالة (مستعمل / مستعمل جزئيًا / غير مستعمل / ملغى).
// Sources: customer receipts, advances and refunds (sales engine), supplier payments, advances and refunds (purchasing
// engine), and the older voucher screen.
export type VoucherOpts = { reference?: string; contact_type?: string; party_ids?: number[]; linked?: string; from?: string; to?: string; kind?: string; branch_id?: number | null };
export async function cashVouchers(tx: Tx, c: Ctx, r: VoucherOpts) {
  const from = isDay(r.from) ? r.from : null, to = isDay(r.to) ? r.to : null;
  const P = [c.companyId, from, to, r.branch_id ?? null];
  const { rows } = await tx.query(
    `with v as (
       select 'sal' as src, d.id, d.kind as doc_kind, 'RCV-' || d.number as reference, 'customer' as ctype, d.party_id, p.name as party, d.date, d.branch_id, d.created_by,
         null::text as project, null::text as creator_name, 'receipt' as kind,
         (select coalesce(sum(x.amount) filter (where x.status = 'confirmed'), 0) from sal_payments x where x.document_id = d.id)::bigint as amount,
         (select coalesce(sum(x.reversed) filter (where x.status = 'confirmed'), 0) from sal_payments x where x.document_id = d.id)::bigint as reversed,
         (select coalesce(sum(o.remaining_base + o.vat_remaining), 0) from sal_open o where o.document_id = d.id and o.kind = 'advance')::bigint as remaining,
         array(select distinct t.number::text from sales_allocations a join sal_documents t on t.id = a.target_document_id
           where (a.source_document_id = d.id or (a.document_id = d.id and a.source_kind = 'receipt')) and a.amount > a.reversed) as linked,
         (select max(a.created_at)::date from sales_allocations a where a.source_document_id = d.id or (a.document_id = d.id and a.source_kind = 'receipt')) as alloc_date
       from sal_documents d left join parties p on p.id = d.party_id
       where d.company_id = $1 and d.kind = 'collection'
       union all
       select 'sal', d.id, d.kind, 'ADV-' || d.number, 'customer', d.party_id, p.name, d.date, d.branch_id, d.created_by, null, null, 'receipt',
         round(coalesce(nullif(d.payload->>'gross', '')::numeric, 0) * 100)::bigint, 0::bigint,
         (select coalesce(sum(o.remaining_base + o.vat_remaining), 0) from sal_open o where o.document_id = d.id and o.kind = 'advance')::bigint,
         array(select distinct t.number::text from sales_allocations a join sal_documents t on t.id = a.target_document_id where a.source_document_id = d.id and a.amount > a.reversed),
         (select max(a.created_at)::date from sales_allocations a where a.source_document_id = d.id)
       from sal_documents d left join parties p on p.id = d.party_id
       where d.company_id = $1 and d.kind = 'advance'
       union all
       select 'sal', d.id, d.kind, 'RFD-' || d.number, 'customer', d.party_id, p.name, d.date, d.branch_id, d.created_by, null, null, 'payment',
         round(coalesce(nullif(d.payload->>'amount', '')::numeric, 0) * 100)::bigint, 0::bigint, 0::bigint,
         array(select s.number::text from sal_documents s where s.id = nullif(d.payload->>'source_document_id', '')::int), d.date
       from sal_documents d left join parties p on p.id = d.party_id
       where d.company_id = $1 and d.kind = 'refund'
       union all
       select 'pur', d.id, d.kind, coalesce(d.external_ref, case d.kind when 'payment' then 'PAY-' when 'supplier_advance' then 'SADV-' else 'SRF-' end || d.number), 'supplier', d.party_id,
         coalesce(d.supplier_snapshot->>'name', p.name), d.date, d.branch_id, d.created_by, null, null,
         case when d.kind in ('payment','supplier_advance') then 'payment' else 'receipt' end,
         (select round(coalesce(sum(case when d.kind in ('payment','supplier_advance') then l.debit else l.credit end), 0) * 100) from journal_lines l
           where l.entry_id = d.entry_id and l.party_id = d.party_id)::bigint,
         case when d.state = 'reversed' then 1 else 0 end::bigint,
         case when d.kind = 'supplier_advance' then (select coalesce(sum(s.carrying_base), 0) from supplier_open s where s.document_id = d.id and s.kind = 'advance') else 0 end::bigint,
         case when d.kind = 'supplier_advance'
           then array(select distinct coalesce(t.external_ref, t.number::text) from supplier_open s join lot_ledger g on g.lot_id = s.id join pur_documents t on t.id = g.document_id
                      where s.document_id = d.id and s.kind = 'advance' and g.document_id <> d.id)
           else array(select distinct coalesce(t.external_ref, t.number::text) from lot_ledger g join supplier_open s on s.id = g.lot_id join pur_documents t on t.id = s.document_id
                      where g.document_id = d.id and s.document_id <> d.id) end,
         case when d.kind = 'supplier_advance'
           then (select max(g.date) from supplier_open s join lot_ledger g on g.lot_id = s.id where s.document_id = d.id and s.kind = 'advance' and g.document_id <> d.id)
           else d.date end
       from pur_documents d left join parties p on p.id = d.party_id
       where d.company_id = $1 and d.kind in ('payment','supplier_advance','advance_cancel','credit_collect')
       union all
       select 'voucher', v.id, v.kind, case v.kind when 'receipt' then 'RV-' else 'PV-' end || v.number,
         coalesce((select p.kind from voucher_lines l join parties p on p.id = l.party_id where l.voucher_id = v.id order by l.id limit 1), 'other'),
         (select l.party_id from voucher_lines l where l.voucher_id = v.id and l.party_id is not null order by l.id limit 1),
         coalesce((select p.name from voucher_lines l join parties p on p.id = l.party_id where l.voucher_id = v.id order by l.id limit 1), v.counterparty),
         v.date, v.branch_id, v.created_by, cc.name, v.created_by_name, v.kind, v.total, case when v.status = 'voided' then v.total else 0 end, 0::bigint, '{}'::text[], v.date
       from vouchers v left join cost_centers cc on cc.id = v.cost_center_id
       where v.company_id = $1
     )
     select v.*, v.date::text as date, v.alloc_date::text as alloc_date, b.name as branch, coalesce(v.creator_name, u.full_name) as creator
     from v left join branches b on b.id = v.branch_id left join users u on u.id = v.created_by
     where ($2::date is null or v.date >= $2) and ($3::date is null or v.date <= $3) and ($4::int is null or v.branch_id = $4)
     order by v.date desc, v.id desc`, P);
  const ref = (r.reference ?? '').trim().toLowerCase(), linked = (r.linked ?? '').trim().toLowerCase();
  const parties = new Set(r.party_ids ?? []);
  const kept = rows.filter((x) => (!ref || String(x.reference).toLowerCase().includes(ref))
    && (!r.contact_type || x.ctype === r.contact_type) && (!parties.size || parties.has(x.party_id))
    && (!linked || (x.linked ?? []).some((l: string) => String(l).toLowerCase().includes(linked)))
    && (!r.kind || x.kind === r.kind));
  let tr = 0n, tp = 0n, tl = 0n;
  const out = kept.map((x) => {
    const amount = BigInt(x.amount), remaining = BigInt(x.remaining);
    const voided = BigInt(x.reversed) > 0n && (x.src !== 'sal' || BigInt(x.reversed) >= amount);
    const status = voided ? 'cancelled' : remaining <= 0n ? 'used' : remaining >= amount ? 'unused' : 'partial';
    if (!voided) { if (x.kind === 'receipt') tr += amount; else tp += amount; tl += remaining > 0n ? remaining : 0n; }
    return { key: `${x.src}:${x.id}`, source: x.src, id: x.id, doc_kind: x.doc_kind, reference: x.reference, contact_type: x.ctype, party_id: x.party_id, party: x.party ?? '—',
      linked: x.linked ?? [], date: x.date, alloc_date: x.alloc_date, amount: toStr(amount), remaining: toStr(remaining > 0n ? remaining : 0n), kind: x.kind,
      branch: x.branch ?? null, project: x.project ?? null, creator: x.creator ?? null, status };
  });
  const seen = new Map<number, string>();
  for (const x of rows) if (x.party_id && !seen.has(x.party_id)) seen.set(x.party_id, x.party);
  return { company: await companyHead(tx, c), rows: out, totals: { receipts: toStr(tr), payments: toStr(tp), remaining: toStr(tl), count: out.length },
    options: { parties: [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar')) } };
}

// ================================================================ 8. تقرير عمليات المستخدمين (activity_dashboard)
// The company's action log: التاريخ، المستخدم، المستند، العملية (إنشاء / تعديل / حذف / استيراد)، التفاصيل. Filters: the
// document type, the user, the operation and a period; read a page at a time. For the company's manager, as the audit log.
const DOC_LABEL: Record<string, string> = {
  journal_entry: 'قيد', draft: 'مسودة قيد', 'invoice:sale': 'فاتورة مبيعات', 'invoice:sale_return': 'مرتجع مبيعات', 'invoice:purchase': 'فاتورة مشتريات',
  'invoice:purchase_return': 'مرتجع مشتريات', 'voucher:receipt': 'سند قبض', 'voucher:payment': 'سند صرف', item: 'المنتجات والتكاليف', item_category: 'صنف المنتج',
  unit: 'وحدة القياس', party: 'الجهة', customer: 'الجهة', supplier: 'الجهة', purchase_order: 'أمر شراء', sales_quote: 'عرض سعر', sales_order: 'أمر بيع',
  shipment: 'شحنة', stock_transfer: 'نقل المخزون', stock_count: 'جرد المخزون', fiscal_year: 'السنة المالية', period: 'الفترة المالية', account: 'حساب',
  branch: 'المواقع', warehouse: 'المواقع', cost_centers: 'مشروع', sales_reps: 'مندوب مبيعات', company: 'الإعدادات العامة', membership: 'مستخدمين',
  invitation: 'مستخدمين', tax_definition: 'الضريبة', currency: 'العملات', attachment: 'المرفقات', review_cycle: 'دورة مراجعة', adjustment_batch: 'دفعة تسويات',
  closing_run: 'إقفال', report_snapshot: 'نسخة تقرير', pur_draft: 'مسودة مشتريات',
  'pur.invoice': 'فاتورة مشتريات', 'pur.receipt': 'استلام مخزون', 'pur.payment': 'سند صرف', 'pur.supplier_advance': 'سند صرف — دفعة مقدمة', 'pur.supplier_return': 'مرتجع مشتريات',
  'pur.opening_stock': 'رصيد مخزون افتتاحي', 'pur.opening_payable': 'رصيد مورد افتتاحي', 'pur.cash_cost': 'مصروفات', 'pur.issue': 'صرف مخزون', 'pur.count_gain': 'جرد المخزون',
  'pur.transfer_send': 'نقل المخزون', 'pur.transfer_receive': 'نقل المخزون', 'pur.supplier_credit_note': 'إشعار دائن', 'pur.supplier_debit_note': 'إشعار مدين', 'pur.customs': 'بيان جمركي',
  'sales.invoice': 'فاتورة مبيعات', 'sales.collection': 'سند قبض', 'sales.advance': 'سند قبض — دفعة مقدمة', 'sales.refund': 'سند صرف — رد للعميل', 'sales.credit_note': 'إشعار دائن',
  'sales.debit_note': 'إشعار مدين', 'sales.return': 'مرتجع مبيعات', 'sales.delivery': 'تسليم مبيعات', 'sales.allocation': 'تخصيص', 'sales.apply': 'تخصيص', 'sales.void': 'حذف فاتورة',
};
const OP_LABEL: Record<string, string> = { create: 'إنشاء', update: 'تعديل', delete: 'حذف', import: 'استيراد' };
const DOC_SQL = `case when a.entity in ('sal_document','pur_document') or a.entity is null then a.action else a.entity end`;
const OP_SQL = `case when a.action ~* 'import' then 'import'
  when a.action ~* '(^|[._])(delete|void|cancel|cancel_remainder|remove|reverse|reversal|deactivate)' then 'delete'
  when a.action ~* '(^|[._])(create|post|add|seed|accept|open|apply)$' or a.action ~* '^(pur|sales)\\.' then 'create'
  else 'update' end`;
export function activityDocLabel(doc: string) {
  if (DOC_LABEL[doc]) return DOC_LABEL[doc];
  const head = doc.split(/[.:]/)[0];
  return DOC_LABEL[head] ?? doc;
}
export async function userActivity(tx: Tx, c: Ctx, r: { doc?: string; user_id?: number | null; op?: string; from?: string; to?: string; page?: unknown; page_size?: unknown }) {
  if (!isManager(c)) fail('هذا التقرير لمدير الشركة', 403);
  // the document filter names a document type; several logged kinds can share one name («نقل المخزون»)
  const { rows: docs } = await tx.query(`select distinct ${DOC_SQL} as doc from audit_log a where a.company_id = $1`, [c.companyId]);
  const kinds = docs.map((d) => d.doc as string).filter(Boolean);
  const wanted = r.doc ? kinds.filter((d) => d === r.doc || activityDocLabel(d) === r.doc) : null;
  const sql = `select * from (select a.id, a.at, a.user_id, a.user_name, a.via, a.action, a.entity, a.entity_id, a.reason, a.after, ${DOC_SQL} as doc, ${OP_SQL} as op
      from audit_log a where a.company_id = $1) x
    where ($2::text[] is null or x.doc = any($2)) and ($3::int is null or x.user_id = $3) and ($4::text is null or x.op = $4)
      and ($5::date is null or (x.at at time zone 'Asia/Riyadh')::date >= $5) and ($6::date is null or (x.at at time zone 'Asia/Riyadh')::date <= $6)
    order by x.id desc`;
  const page = await pageQuery(tx, sql, [c.companyId, wanted, r.user_id ?? null, r.op && OP_LABEL[r.op] ? r.op : null, isDay(r.from) ? r.from : null, isDay(r.to) ? r.to : null],
    r.page === undefined || r.page === null || r.page === '' ? { page: 1, page_size: 200 } : r);
  const rows = page.rows.map((x: any) => {
    const after = x.after ?? {};
    const ref = after.number ?? after.reference ?? after.code ?? after.name ?? null;
    const details = [ref != null ? `رقم ${ref}` : x.entity_id != null ? `#${x.entity_id}` : null, x.reason, x.via === 'ai' ? 'عبر المحاسب الذكي' : null].filter(Boolean).join(' — ');
    return { id: x.id, at: x.at, user_id: x.user_id, user: x.user_name, doc: x.doc, doc_label: activityDocLabel(x.doc ?? ''), op: x.op, op_label: OP_LABEL[x.op] ?? x.op, action: x.action, details };
  });
  const { rows: users } = await tx.query('select distinct user_id as id, user_name as name from audit_log where company_id = $1 and user_id is not null order by user_name', [c.companyId]);
  const names = [...new Set(kinds.map(activityDocLabel))].sort((a, b) => a.localeCompare(b, 'ar'));
  return { ...page, rows, options: { users, docs: names.map((label) => ({ value: label, label })),
    ops: Object.entries(OP_LABEL).map(([value, label]) => ({ value, label })) } };
}

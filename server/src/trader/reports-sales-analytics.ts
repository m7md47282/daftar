// Sales and product analytics, Qoyod parity (2026-11-22; docs/workflows/qoyod-reports-parity-sales-analytics.md):
//   invoiceMargin       «تفاصيل الفاتورة وتقرير هامش الربح»: each invoice line with its revenue before VAT, COGS and margin
//   productTrend        «تقرير مبيعات / مشتريات المنتجات»: quantity per product per period
//   countTrend          «العملاء الجدد» / «الفواتير الجديدة»: a count per period
//   productSalesShare   «حصص مبيعات المنتجات»: each product's share of the quantity sold between two dates
//   productCostMargin   «تقرير تكلفة وهوامش المنتج»: card prices against the moving average cost
// Read only. Sales come from the sales engine (deleted invoices out) and from the older invoice screens, as the VAT
// return reads them; a foreign invoice is taken in riyals at its own booked rate. Money is integer halalas inside and
// two-place text out; the stock engine keeps metres at four places (QTY).
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { branchScope, hasGrant } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { text, QTY, averageOf } from './purchase-math.ts';
import { stepBack } from './reports.ts';

const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const todayRiyadh = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
const num = (v: unknown) => (v == null || String(v).trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const dayBefore = (d: string) => { const [y, m, x] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, x - 1)).toISOString().slice(0, 10); };
// a quantity as plain text, at most four places, no trailing zeros
const q4 = (n: number) => { const r = Math.round(n * 10000) / 10000; return (Object.is(r, -0) ? 0 : r).toString(); };
const pct = (part: number, whole: number) => (whole === 0 ? null : (Math.round((part / whole) * 10000) / 100).toFixed(2));
const h = (n: number) => text(BigInt(Math.round(n)));

function requireView(c: Ctx) {
  if (!hasGrant(c, 'view') && !hasGrant(c, 'fabric') && !hasGrant(c, 'invoice')) fail('لا تملك صلاحية عرض التقارير', 403);
}
// an employee tied to a branch always sees that branch; the owner may narrow to one
const branchOf = (c: Ctx, asked: unknown) => { const s = branchScope(c); return s === 'all' ? num(asked) : s; };

async function header(tx: Tx, c: Ctx, categoryId: number | null) {
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  const { rows: categories } = await tx.query('select id, name from item_categories where company_id = $1 order by name', [c.companyId]);
  const category = categoryId ? categories.find((k: any) => k.id === categoryId)?.name ?? null : null;
  return { company: { name: co?.name ?? '', vat_number: co?.vat_number ?? null }, categories, category };
}

// ---------------------------------------------------------------- periods of the trend reports

export type TrendOpts = { date?: string; compare?: string | null; periods?: unknown; branch_id?: unknown; category_id?: unknown };
// Without a comparison: one column, everything up to the date. With a unit and N periods: the date and N earlier dates
// one unit apart (the aging report's stepping); each column is the unit that ends on its date. Oldest first.
export function trendColumns(date: string, compare: string | null | undefined, periods: unknown) {
  const unit = ['week', 'month', 'quarter', 'year'].includes(String(compare)) ? String(compare) : null;
  if (!unit) return { unit: null, columns: [{ at: date, after: '0001-01-01' }] };
  const n = Math.min(Math.max(Math.floor(Number(periods) || 1), 1), 13);
  const at = (k: number) => (k === 0 ? date : stepBack(date, unit, k));
  const columns = Array.from({ length: n + 1 }, (_, k) => ({ at: at(k), after: at(k + 1) })).reverse();
  return { unit, columns };
}

// quantity per item per column: sales by invoice date, purchases by invoice date. Fabric in metres.
async function quantities(tx: Tx, c: Ctx, side: 'sales' | 'purchases', cols: { at: string; after: string }[], branch: number | null, category: number | null) {
  const last = cols.reduce((m, x) => (x.at > m ? x.at : m), cols[0].at);
  const P = [c.companyId, cols.map((x) => x.at), cols.map((x) => x.after), last, branch, category];
  const source = side === 'sales'
    ? `select l.item_id, d.date,
         case when l.kind = 'fabric' then coalesce(l.metres::numeric / ${QTY}, l.base_metres, l.contract_qty) else l.contract_qty end as qty
       from sales_invoice_lines l join sal_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.date <= $4 and ($5::int is null or d.branch_id = $5)
         and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       union all
       select il.item_id, i.date, il.qty_milli::numeric * il.factor_milli / 1000000
       from invoice_lines il join invoices i on i.id = il.invoice_id
       where i.company_id = $1 and i.kind = 'sale' and i.date <= $4 and ($5::int is null or i.branch_id = $5)`
    // goods by their metres (a roll-priced line with no metres by its roll count); a service cost line naming a service
    // card counts 1, the invoice keeping no service quantity; direct and shared costs are not products
    : `select coalesce(l.item_id, nullif(l.item_snapshot->>'service_id', '')::int) as item_id, d.date,
         case when l.kind = 'goods' then case when l.metres > 0 then l.metres::numeric / ${QTY} else l.rolls end else 1 end as qty
       from purchasing_document_lines l join pur_documents d on d.id = l.document_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state <> 'reversed' and d.date <= $4 and ($5::int is null or d.branch_id = $5)
         and (l.kind = 'goods' or (l.kind in ('shared','ineligible') and coalesce(l.item_snapshot->>'service_id', '') <> ''))
       union all
       select il.item_id, i.date, il.qty_milli::numeric * il.factor_milli / 1000000
       from invoice_lines il join invoices i on i.id = il.invoice_id
       where i.company_id = $1 and i.kind = 'purchase' and i.date <= $4 and ($5::int is null or i.branch_id = $5)`;
  const { rows } = await tx.query(
    `with p(at, after) as (select * from unnest($2::date[], $3::date[])), q as (${source})
     select q.item_id, p.at::text as at, sum(q.qty)::text as qty
     from q join p on q.date <= p.at and q.date > p.after join items i on i.id = q.item_id
     where ($6::int is null or i.category_id = $6) group by 1, 2`, P);
  return rows as { item_id: number; at: string; qty: string }[];
}

async function itemsOf(tx: Tx, c: Ctx, ids: number[]) {
  if (!ids.length) return new Map<number, any>();
  const { rows } = await tx.query(
    `select i.id, i.code, i.name_ar, i.kind, case when i.kind = 'service' then coalesce(i.service_unit, 'خدمة') else coalesce(nullif(i.base_unit, ''), 'متر') end as unit
     from items i where i.company_id = $1 and i.id = any($2::int[])`, [c.companyId, ids]);
  return new Map<number, any>(rows.map((r: any) => [r.id, r]));
}

// ---------------------------------------------------------------- تقرير مبيعات / مشتريات المنتجات

export async function productTrend(tx: Tx, c: Ctx, side: 'sales' | 'purchases', r: TrendOpts) {
  requireView(c);
  if (side !== 'sales' && side !== 'purchases') fail('نوع التقرير: مبيعات أو مشتريات', 400);
  const date = isDay(r.date) ? r.date : todayRiyadh();
  const category = num(r.category_id), branch = branchOf(c, r.branch_id);
  const { unit, columns } = trendColumns(date, r.compare, r.periods);
  const found = await quantities(tx, c, side, columns, branch, category);
  const items = await itemsOf(tx, c, [...new Set(found.map((x) => x.item_id))]);
  const by = new Map<number, number[]>();
  for (const x of found) {
    const v = by.get(x.item_id) ?? columns.map(() => 0);
    v[columns.findIndex((k) => k.at === x.at)] += Number(x.qty);
    by.set(x.item_id, v);
  }
  const rows = [...by.entries()].filter(([, v]) => v.some((n) => n !== 0)).map(([id, v]) => {
    const it = items.get(id);
    return { item_id: id, code: it?.code ?? '', name: it?.name_ar ?? '', kind: it?.kind ?? 'fabric', unit: it?.unit ?? '', values: v.map(q4), total: q4(v.reduce((s, n) => s + n, 0)), _last: v[v.length - 1] };
  }).sort((a, b) => b._last - a._last || Number(b.total) - Number(a.total) || a.name.localeCompare(b.name, 'ar')).map(({ _last, ...x }) => x);
  return { side, date, compare: unit, columns: columns.map((x) => x.at), rows, ...(await header(tx, c, category)) };
}

// ---------------------------------------------------------------- العملاء الجدد / الفواتير الجديدة

export async function countTrend(tx: Tx, c: Ctx, what: 'customers' | 'invoices', r: TrendOpts) {
  requireView(c);
  const date = isDay(r.date) ? r.date : todayRiyadh();
  const branch = branchOf(c, r.branch_id);
  const { unit, columns } = trendColumns(date, r.compare, r.periods);
  const P = [c.companyId, columns.map((x) => x.at), columns.map((x) => x.after), branch];
  const source = what === 'customers'
    // a customer card belongs to the period it was created in (Riyadh time); a branch sees its own and the open ones
    ? `select (p.created_at at time zone 'Asia/Riyadh')::date as date from parties p
       where p.company_id = $1 and p.kind = 'customer' and ($4::int is null or p.branch_id is null or p.branch_id = $4)`
    : `select d.date from sal_documents d where d.company_id = $1 and d.kind = 'invoice' and ($4::int is null or d.branch_id = $4)
         and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       union all
       select i.date from invoices i where i.company_id = $1 and i.kind = 'sale' and ($4::int is null or i.branch_id = $4)`;
  const { rows } = await tx.query(
    `with p(at, after) as (select * from unnest($2::date[], $3::date[])), q as (${source})
     select p.at::text as at, count(q.date)::int as n from p left join q on q.date <= p.at and q.date > p.after group by 1`, P);
  const at = new Map(rows.map((x: any) => [String(x.at).slice(0, 10), Number(x.n)]));
  const { company } = await header(tx, c, null);
  return { what, date, compare: unit, series: what === 'customers' ? 'إضافة عميل' : 'فواتير المبيعات', columns: columns.map((x) => x.at),
    values: columns.map((x) => at.get(x.at) ?? 0), company };
}

// ---------------------------------------------------------------- حصص مبيعات المنتجات

export async function productSalesShare(tx: Tx, c: Ctx, r: { from?: string; to?: string; category_id?: unknown; branch_id?: unknown }) {
  requireView(c);
  const today = todayRiyadh();
  const from = isDay(r.from) ? r.from : today.slice(0, 8) + '01';
  const to = isDay(r.to) ? r.to : (() => { const [y, m] = today.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); })();
  if (from > to) fail('تاريخ البداية بعد تاريخ النهاية', 400, { field: 'from' });
  const category = num(r.category_id), branch = branchOf(c, r.branch_id);
  const found = await quantities(tx, c, 'sales', [{ at: to, after: dayBefore(from) }], branch, category);
  const items = await itemsOf(tx, c, found.map((x) => x.item_id));
  const total = found.reduce((s, x) => s + Number(x.qty), 0);
  const rows = found.filter((x) => Number(x.qty) !== 0).map((x) => {
    const it = items.get(x.item_id);
    return { item_id: x.item_id, code: it?.code ?? '', name: it?.name_ar ?? '', unit: it?.unit ?? '', qty: q4(Number(x.qty)), share: pct(Number(x.qty), total) };
  }).sort((a, b) => Number(b.qty) - Number(a.qty) || a.name.localeCompare(b.name, 'ar'));
  return { from, to, rows, total: q4(total), ...(await header(tx, c, category)) };
}

// ---------------------------------------------------------------- تفاصيل الفاتورة وتقرير هامش الربح

export async function invoiceMargin(tx: Tx, c: Ctx, r: { from?: string; to?: string; number?: string; customer?: string; branch_id?: unknown }) {
  requireView(c);
  const from = isDay(r.from) ? r.from : null, to = isDay(r.to) ? r.to : null;
  const number = String(r.number ?? '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g, '') || null;
  const customer = String(r.customer ?? '').trim() || null;
  const P = [c.companyId, from, to, branchOf(c, r.branch_id), number, customer];
  // the line's own issue (direct, or the delivery it bills) and, for a line billed before delivery, its deliveries'
  // issues; returned cost on those issues comes off. Notes: credits (incl. from returns) less sales debit notes.
  const { rows } = await tx.query(
    `with issues as (
       select l.id as line_id, s.id as issue_id from sales_invoice_lines l join sales_issue_lines s on s.id = l.issue_line_id where l.company_id = $1
       union
       select dl.invoice_line_id, dl.issue_line_id from sales_delivery_lines dl where dl.company_id = $1 and dl.invoice_line_id is not null
     )
     select 'engine' as source, d.id as doc_id, d.number::text as number, d.date::text as date, coalesce(p.name, d.payload->'customer'->>'name', '') as customer,
       l.line_no, l.kind, l.item_id, coalesce(l.item_snapshot->>'name_ar', i.name_ar) as item_name,
       l.contract_qty::text as qty, coalesce(l.unit_snapshot->>'name_ar', l.unit_snapshot->'unit'->>'name_ar', case when l.kind = 'service' then i.service_unit end, '') as unit,
       l.price::text as price, (l.discount + l.header_share)::text as discount, l.tax_inclusive as inclusive, coalesce(l.tax_snapshot->>'rate', '0') as rate,
       l.net::text as net,
       (l.credited_net - coalesce((select sum(n.net) from sales_note_lines n join sal_documents nd on nd.id = n.document_id
          where n.invoice_line_id = l.id and nd.kind = 'debit_note'), 0))::text as adjust,
       coalesce(nullif(d.payload->>'gross_sar_h', '')::numeric / nullif(nullif(d.payload->>'gross_h', '')::numeric, 0), 1)::text as fx,
       coalesce((select sum(s.covered_cost + s.pending_cost) from sales_issue_lines s where s.id in (select issue_id from issues where line_id = l.id)), 0)::text as issued,
       coalesce((select sum(x.actual_cost + x.pending_cost) from sales_return_lines x where x.issue_line_id in (select issue_id from issues where line_id = l.id)), 0)::text as returned
     from sales_invoice_lines l join sal_documents d on d.id = l.document_id left join parties p on p.id = d.party_id left join items i on i.id = l.item_id
     where d.company_id = $1 and d.kind = 'invoice' and ($2::date is null or d.date >= $2) and ($3::date is null or d.date <= $3) and ($4::int is null or d.branch_id = $4)
       and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       and ($5::text is null or d.number::text = $5) and ($6::text is null or coalesce(p.name, d.payload->'customer'->>'name', '') ilike '%' || $6 || '%')
     union all
     -- the older invoice screens: the line's cost as booked; a return of the same item on that invoice comes off its first line
     select 'legacy', i.id, i.number::text, i.date::text, i.party_name, il.line_no, 'fabric', il.item_id, il.item_name,
       (il.qty_milli::numeric / 1000)::text, il.unit_name, il.price::text, il.discount::text, false, (il.vat_rate_bp::numeric / 100)::text, il.net::text,
       coalesce(ret.net, 0)::text, '1', il.cost::text, coalesce(ret.cost, 0)::text
     from invoice_lines il join invoices i on i.id = il.invoice_id
     left join lateral (select sum(rl.net) as net, sum(rl.cost) as cost from invoice_lines rl join invoices rv on rv.id = rl.invoice_id
       where rv.company_id = i.company_id and rv.kind = 'sale_return' and rv.original_invoice_id = i.id and rl.item_id = il.item_id
         and il.line_no = (select min(f.line_no) from invoice_lines f where f.invoice_id = i.id and f.item_id = il.item_id)) ret on true
     where i.company_id = $1 and i.kind = 'sale' and ($2::date is null or i.date >= $2) and ($3::date is null or i.date <= $3) and ($4::int is null or i.branch_id = $4)
       and ($5::text is null or i.number::text = $5) and ($6::text is null or i.party_name ilike '%' || $6 || '%')
     order by 4, 1, 2, 6`, P);
  const out = rows.map((x: any) => {
    const fx = Number(x.fx), bp = Math.round(Number(x.rate) * 100), qty = Number(x.qty);
    const exVat = (v: number) => (x.inclusive ? (v * 10000) / (10000 + bp) : v);
    const unitPrice = exVat(Number(x.price)) * fx, discount = exVat(Number(x.discount)) * fx;
    const revenue = Math.round(Number(x.net) * fx), adjust = Math.round(Number(x.adjust) * fx);
    const cogs = Number(x.issued) - Number(x.returned), netRevenue = revenue - adjust, margin = netRevenue - cogs;
    const gross = qty * unitPrice;
    return {
      key: `${x.source}:${x.doc_id}:${x.line_no}`, source: x.source, invoice_id: x.doc_id, number: x.number, date: x.date.slice(0, 10), customer: x.customer,
      line_no: x.line_no, kind: x.kind, item_id: x.item_id, item_name: x.item_name, qty: q4(qty), unit: x.unit,
      unit_price: h(unitPrice), discount_pct: pct(discount, gross) ?? '0.00', discount: h(discount), revenue: text(BigInt(revenue)), adjustments: text(BigInt(adjust)),
      net_revenue: text(BigInt(netRevenue)), cogs: text(BigInt(cogs)), margin: text(BigInt(margin)), margin_pct: pct(margin, netRevenue),
      invoice_margin: null as string | null, _m: margin,
    };
  });
  // «إجمالي هامش الربح / الفاتورة» on the invoice's first line, over all its lines
  const per = new Map<string, number>();
  for (const x of out) per.set(`${x.source}:${x.invoice_id}`, (per.get(`${x.source}:${x.invoice_id}`) ?? 0) + x._m);
  const seen = new Set<string>();
  for (const x of out) { const k = `${x.source}:${x.invoice_id}`; if (!seen.has(k)) { seen.add(k); x.invoice_margin = text(BigInt(per.get(k)!)); } }
  const sum = (k: 'revenue' | 'adjustments' | 'net_revenue' | 'cogs' | 'margin') => out.reduce((s, x) => s + BigInt(Math.round(Number(x[k]) * 100)), 0n);
  const totals = { invoices: per.size, lines: out.length, revenue: text(sum('revenue')), adjustments: text(sum('adjustments')), net_revenue: text(sum('net_revenue')),
    cogs: text(sum('cogs')), margin: text(sum('margin')), margin_pct: pct(Number(sum('margin')), Number(sum('net_revenue'))) };
  return { from, to, rows: out.map(({ _m, ...x }) => x), totals, ...(await header(tx, c, null)) };
}

// ---------------------------------------------------------------- تقرير تكلفة وهوامش المنتج

export async function productCostMargin(tx: Tx, c: Ctx, r: { type?: string; category_id?: unknown; q?: string; warehouse_id?: unknown; tier?: string; branch_id?: unknown }) {
  requireView(c);
  const today = todayRiyadh();
  const type = r.type === 'service' || r.type === 'product' ? r.type : null;
  const category = num(r.category_id), warehouse = num(r.warehouse_id), branch = branchOf(c, r.branch_id);
  const tier = r.tier === 'wholesale' ? 'wholesale' : 'retail';
  const term = String(r.q ?? '').trim() || null;
  const { rows } = await tx.query(
    `select i.id, i.code, i.kind, i.name_ar, coalesce(k.name, nullif(i.category, '')) as category, i.service_unit, coalesce(nullif(i.base_unit, ''), 'متر') as base_unit,
       v.qty::text as vqty, v.value::text as vvalue, v.average::text as vaverage, v.last_actual::text as vlast,
       i.total_qty_milli::text as legacy_qty, i.stock_value::text as legacy_value,
       pp.purchase_price::text as purchase, pp.purchase_includes_tax as purchase_inc, pp.retail_price::text as retail, pp.wholesale_price::text as wholesale, pp.sale_includes_tax as sale_inc,
       i.service_purchase_price::text as s_purchase, i.service_purchase_includes_tax as s_purchase_inc, i.service_sale_price::text as s_sale, i.service_sale_includes_tax as s_sale_inc,
       (select tv.rate from tax_definition_versions tv where tv.definition_id = i.purchase_tax_id and tv.effective_from <= $2 order by tv.effective_from desc limit 1)::text as prate,
       (select tv.rate from tax_definition_versions tv where tv.definition_id = i.sale_tax_id and tv.effective_from <= $2 order by tv.effective_from desc limit 1)::text as srate
     from items i left join item_categories k on k.id = i.category_id
     left join item_valuations v on v.item_id = i.id and v.company_id = i.company_id
     left join lateral (select p.* from item_prices p join units u on u.id = p.unit_id where p.item_id = i.id and p.company_id = i.company_id and u.key = 'metre' limit 1) pp on true
     where i.company_id = $1 and ($3::text is null or (case when i.kind = 'service' then 'service' else 'product' end) = $3)
       and ($4::int is null or i.category_id = $4) and ($5::text is null or i.name_ar ilike '%' || $5 || '%' or i.code ilike '%' || $5 || '%')
     order by i.code`, [c.companyId, today, type, category, term]);
  // where each product is held: the engine's places, or the older screens' stock for an item the engine never held
  const { rows: places } = await tx.query(
    `select sp.item_id, sp.warehouse_id, w.name, w.branch_id, (sp.qty::numeric / ${QTY})::text as qty from stock_places sp join warehouses w on w.id = sp.warehouse_id
     where sp.company_id = $1 and sp.qty <> 0
     union all
     select s.item_id, s.warehouse_id, w.name, w.branch_id, (s.qty_milli::numeric / 1000)::text from item_stock s join warehouses w on w.id = s.warehouse_id
     where s.company_id = $1 and s.qty_milli <> 0
       and not exists (select 1 from stock_places sp where sp.company_id = $1 and sp.item_id = s.item_id and sp.qty <> 0)
     order by 1, 2`, [c.companyId]);
  const placesOf = new Map<number, any[]>();
  for (const p of places) { const a = placesOf.get(p.item_id) ?? []; a.push(p); placesOf.set(p.item_id, a); }
  // a card price with and without VAT, by whether the card says it includes VAT
  const both = (price: string | null, inc: boolean, rate: string | null) => {
    if (price == null) return { gross: null as number | null, net: null as number | null };
    const p = Number(price), bp = Math.round(Number(rate ?? 0) * 100);
    return inc ? { gross: p, net: Math.round((p * 10000) / (10000 + bp)) } : { gross: Math.round((p * (10000 + bp)) / 10000), net: p };
  };
  const out: any[] = [];
  for (const i of rows) {
    const service = i.kind === 'service';
    const buy = service ? both(i.s_purchase, i.s_purchase_inc, i.prate) : both(i.purchase, !!i.purchase_inc, i.prate);
    const sell = service ? both(i.s_sale, i.s_sale_inc, i.srate) : both(tier === 'wholesale' ? i.wholesale : i.retail, !!i.sale_inc, i.srate);
    // one moving average per item, per metre; with nothing in stock the last average (or last actual cost) stays shown
    let avg: number | null = null;
    if (!service) {
      const vq = BigInt(i.vqty ?? 0), vv = BigInt(i.vvalue ?? 0);
      if (vq > 0n) avg = Number(averageOf(vv, vq));
      else if (BigInt(i.vaverage ?? 0) > 0n) avg = Number(i.vaverage);
      else if (BigInt(i.vlast ?? 0) > 0n) avg = Number(i.vlast);
      else if (i.vqty == null && BigInt(i.legacy_qty ?? 0) > 0n) avg = Math.round((Number(i.legacy_value) * 1000) / Number(i.legacy_qty));
    }
    const margin = avg != null && sell.net != null ? sell.net - avg : null;
    const base = {
      item_id: i.id, code: i.code, type: service ? 'service' : 'product', type_label: service ? 'خدمة' : 'منتج', name: i.name_ar, category: i.category ?? '',
      unit: service ? i.service_unit ?? 'خدمة' : i.base_unit,
      purchase_price: buy.gross == null ? null : h(buy.gross), net_purchase_price: buy.net == null ? null : h(buy.net),
      average_cost: avg == null ? null : h(avg), sale_price: sell.gross == null ? null : h(sell.gross), net_sale_price: sell.net == null ? null : h(sell.net),
      margin: margin == null ? null : h(margin), margin_pct: margin == null ? null : pct(margin, sell.net!),
    };
    const held = service ? [] : (placesOf.get(i.id) ?? []).filter((p) => branch == null || p.branch_id === branch);
    const shown = warehouse == null ? held : held.filter((p) => p.warehouse_id === warehouse);
    if (warehouse != null && !shown.length) continue;
    if (!shown.length) out.push({ ...base, key: `${i.id}:`, warehouse_id: null, location: '', qty: '0' });
    for (const p of shown) out.push({ ...base, key: `${i.id}:${p.warehouse_id}`, warehouse_id: p.warehouse_id, location: p.name, qty: q4(Number(p.qty)) });
  }
  const { rows: warehouses } = await tx.query('select id, name from warehouses where company_id = $1 and ($2::int is null or branch_id = $2) order by id', [c.companyId, branch]);
  return { tier, rows: out, warehouses, ...(await header(tx, c, category)) };
}

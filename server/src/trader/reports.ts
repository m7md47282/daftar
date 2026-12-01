import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { INVOICE_LABEL } from '../core/types.ts';
import { today } from '../core/audit.ts';
import { fail } from '../core/errors.ts';
import { sar, qty, fromDb, toStr } from '../core/money.ts';
import { stockAsOf } from './purchasing.ts';
import { QTY } from './purchase-math.ts';

type R = { from?: string; to?: string; branch_id?: number | null };
const yearStart = () => today().slice(0, 4) + '-01-01';

// تقرير القيمة المضافة — from the tax documents themselves
// The VAT return (2026-11-19), from every engine that posts tax: the older invoices, the sales engine (invoices less
// deleted ones, credit and debit notes) and the purchasing engine (invoice lines and header tax less reversed invoices;
// returns, supplier credit and debit notes). Split as the authority's form: standard, zero-rated, exempt, out of scope,
// with credit/debit notes as the «التعديل» column. Amounts in halalas until shaped.
// Qoyod parity (2026-11-22): each sales row splits its «التعديل» into credit notes and sales debit notes; the form ends
// as the authority's does — the period's net, less the VAT credit carried forward from earlier periods (≥ 0), plus the
// corrections from earlier periods (−5000..5000) — «صافي القيمة المستحقة (أو المستردة)». Both inputs default to 0.
export async function vatReport(tx: Tx, c: Ctx, r: R & { carried?: string | number | null; correction?: string | number | null }) {
  const from = r.from ?? yearStart(), to = r.to ?? today();
  const P = [c.companyId, from, to, r.branch_id ?? null];
  type Row = { side: 'sales' | 'purchases'; part: 'doc' | 'adj'; cat: string; n: string; base: string; vat: string; nk?: string };
  const amountOf = (v: unknown, label: string) => {
    if (v == null || v === '') return 0;
    const x = Number(v);
    if (!Number.isFinite(x)) fail(`${label} رقم غير صالح`, 400, { field: label });
    return Math.round(x * 100);
  };
  const carried = amountOf(r.carried, 'carried'), correction = amountOf(r.correction, 'correction');
  if (carried < 0) fail('الضريبة المرحّلة من الفترات السابقة لا تكون سالبة', 400, { field: 'carried' });
  if (correction < -500000 || correction > 500000) fail('التصحيحات من الفترات السابقة بين -5000 و5000', 400, { field: 'correction' });
  const { rows: legacy } = await tx.query(
    `select case when kind in ('sale','sale_return') then 'sales' else 'purchases' end as side, case when kind like '%return' then 'adj' else 'doc' end as part,
       case when vat > 0 then 'S' else 'Z' end as cat, count(*)::text as n,
       coalesce(sum(case when kind like '%return' then -(subtotal - discount) else subtotal - discount end), 0)::text as base,
       coalesce(sum(case when kind like '%return' then -vat else vat end), 0)::text as vat
     from invoices where company_id = $1 and date between $2 and $3 and ($4::int is null or branch_id = $4) group by 1, 2, 3`, P);
  // sales invoices in riyals (a foreign invoice by its own booked rate), deleted ones out
  const { rows: sales } = await tx.query(
    `select 'sales' as side, 'doc' as part, coalesce(l.tax_snapshot->>'category', case when l.vat > 0 then 'S' else 'Z' end) as cat, count(distinct d.id)::text as n,
       coalesce(sum(round(l.net * coalesce(nullif(d.payload->>'gross_sar_h','')::numeric / nullif(nullif(d.payload->>'gross_h','')::numeric, 0), 1))), 0)::bigint::text as base,
       coalesce(sum(round(l.vat * coalesce(nullif(d.payload->>'gross_sar_h','')::numeric / nullif(nullif(d.payload->>'gross_h','')::numeric, 0), 1))), 0)::bigint::text as vat
     from sales_invoice_lines l join sal_documents d on d.id = l.document_id
     where d.company_id = $1 and d.kind = 'invoice' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
       and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id) group by 3`, P);
  const { rows: notes } = await tx.query(
    `select 'sales' as side, 'adj' as part, coalesce(il.tax_snapshot->>'category', rl.tax_snapshot->>'category', case when n.vat > 0 then 'S' else 'Z' end) as cat, count(distinct d.id)::text as n, d.kind as nk,
       coalesce(sum(case when d.kind = 'credit_note' then -n.net else n.net end), 0)::text as base,
       coalesce(sum(case when d.kind = 'credit_note' then -n.vat else n.vat end), 0)::text as vat
     from sales_note_lines n join sal_documents d on d.id = n.document_id
     left join sales_invoice_lines il on il.id = n.invoice_line_id
     left join sales_return_lines r on r.id = n.return_line_id left join sales_invoice_lines rl on rl.id = r.invoice_line_id
     where d.company_id = $1 and d.kind in ('credit_note','debit_note') and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4) group by 3, d.kind`, P);
  // purchase invoices: their lines and any header tax (customs/import VAT), a reversed invoice out with its reversal
  const { rows: purchases } = await tx.query(
    `with live as (select id from pur_documents where company_id = $1 and kind = 'invoice' and state <> 'reversed' and date between $2 and $3 and ($4::int is null or branch_id = $4))
     select 'purchases' as side, 'doc' as part, cat, count(distinct doc)::text as n, sum(base)::text as base, sum(vat)::text as vat from (
       select l.document_id as doc, coalesce(l.tax_snapshot->>'category', case when l.tax_base > 0 then 'S' else 'Z' end) as cat, l.net_base - l.discount_base as base, l.tax_base as vat
         from purchasing_document_lines l join live on live.id = l.document_id
       union all
       select t.document_id, case when t.kind = 'import_vat' then 'I' when t.kind = 'reverse_charge' then 'R' else 'S' end, t.taxable_base, t.amount_base
         from document_tax_components t join live on live.id = t.document_id where t.line_id is null and t.kind in ('vat','import_vat','reverse_charge')
     ) x group by cat`, P);
  const { rows: corrections } = await tx.query(
    `select 'purchases' as side, 'adj' as part, case when sum(c.tax_base) <> 0 then 'S' else 'Z' end as cat, count(distinct c.document_id)::text as n,
       coalesce(sum(case when c.kind = 'debit_note' then c.net_base else -c.net_base end), 0)::text as base,
       coalesce(sum(case when c.kind = 'debit_note' then c.tax_base else -c.tax_base end), 0)::text as vat
     from pur_source_corrections c join pur_documents d on d.id = c.document_id
     where c.company_id = $1 and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)`, P).catch(() => ({ rows: [] as any[] }));
  const all = [...legacy, ...sales, ...notes, ...purchases, ...corrections.filter((x: any) => Number(x.n) > 0)] as Row[];
  const sum = (f: (x: Row) => boolean, k: 'base' | 'vat' | 'n') => all.filter(f).reduce((s, x) => s + Number(x[k]), 0);
  const CATS: Record<string, [string, string]> = {
    S: ['الخاضعة للنسبة الأساسية (15%)', 'المشتريات الخاضعة للنسبة الأساسية (15%)'], Z: ['الخاضعة للنسبة الصفرية', 'المشتريات الخاضعة للنسبة الصفرية'],
    E: ['المعفاة', 'المشتريات المعفاة'], O: ['خارج نطاق الضريبة', 'خارج نطاق الضريبة'], I: ['', 'الاستيراد الخاضع للضريبة (المدفوعة في الجمارك)'], R: ['', 'الاستيراد الخاضع للاحتساب العكسي'],
  };
  const block = (side: 'sales' | 'purchases') => {
    const order = side === 'sales' ? ['S', 'Z', 'E', 'O'] : ['S', 'I', 'R', 'Z', 'E', 'O'];
    return order.map((cat) => {
      const doc = (x: Row) => x.side === side && x.cat === cat && x.part === 'doc', adj = (x: Row) => x.side === side && x.cat === cat && x.part === 'adj';
      return { category: cat, label: CATS[cat][side === 'sales' ? 0 : 1], count: sum(doc, 'n'), amount: sar(sum(doc, 'base')), adjustment: sar(sum(adj, 'base')),
        vat: sar(sum(doc, 'vat') + sum(adj, 'vat')), adjustment_count: sum(adj, 'n'),
        ...(side === 'sales' ? { credit_notes: sar(sum((x) => adj(x) && x.nk === 'credit_note', 'base')), debit_notes: sar(sum((x) => adj(x) && x.nk === 'debit_note', 'base')),
          other_adjustment: sar(sum((x) => adj(x) && !x.nk, 'base')) } : {}) };
    }).filter((x) => x.category === 'S' || x.category === 'Z' || x.category === 'E' || x.count || x.adjustment_count);
  };
  const outDocVat = sum((x) => x.side === 'sales' && x.part === 'doc', 'vat'), outAdjVat = sum((x) => x.side === 'sales' && x.part === 'adj', 'vat');
  const inDocVat = sum((x) => x.side === 'purchases' && x.part === 'doc', 'vat'), inAdjVat = sum((x) => x.side === 'purchases' && x.part === 'adj', 'vat');
  const outVat = outDocVat + outAdjVat, inVat = inDocVat + inAdjVat;
  const part = (side: string, p: string) => ({ count: sum((x) => x.side === side && x.part === p, 'n'), taxable: sar(Math.abs(sum((x) => x.side === side && x.part === p, 'base'))),
    vat: sar(Math.abs(sum((x) => x.side === side && x.part === p, 'vat'))) });
  return { from, to,
    // the summary the screens and assistant already read
    sales: part('sales', 'doc'), sales_returns: part('sales', 'adj'), purchases: part('purchases', 'doc'), purchase_returns: part('purchases', 'adj'),
    output_vat: sar(outVat), input_vat: sar(inVat), net_vat_due: sar(outVat - inVat),
    // the authority's form
    return: { sales: block('sales'), purchases: block('purchases'), output_vat: sar(outVat), input_vat: sar(inVat), net: sar(outVat - inVat),
      carried_forward: sar(carried), corrections: sar(correction), net_due: sar(outVat - inVat - carried + correction) },
    company: await companyTax(tx, c) };
}
async function companyTax(tx: Tx, c: Ctx) {
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  return { name: co?.name ?? '', vat_number: co?.vat_number ?? null };
}

export async function stockReport(tx: Tx, c: Ctx, r: { branch_id?: number; warehouse_id?: number; q?: string; to?: string }) {
  const to = r.to && /^\d{4}-\d{2}-\d{2}$/.test(r.to) ? r.to : null;
  if (to && to < today()) return stockReportAsOf(tx, c, { ...r, to });
  const { rows } = await tx.query(
    `select i.id, i.code, i.name_ar, i.category, i.base_unit, w.name as warehouse_name, b.name as branch_name, s.qty_milli,
       (case when i.total_qty_milli > 0 then i.stock_value::numeric / i.total_qty_milli else 0 end)::float8 as unit_cost_per_milli, i.reorder_level_milli
     from item_stock s join items i on i.id = s.item_id join warehouses w on w.id = s.warehouse_id join branches b on b.id = s.branch_id
     where s.company_id = $1 and ($2::int is null or s.branch_id = $2) and ($3::int is null or s.warehouse_id = $3) and ($4 = '' or i.code = $4 or i.name_ar ilike '%' || $4 || '%')
     order by i.code, w.id`, [c.companyId, r.branch_id ?? null, r.warehouse_id ?? null, (r.q ?? '').trim()]);
  const lines = rows.map((x) => {
    const value = Math.round(x.qty_milli * x.unit_cost_per_milli);
    return { item_id: x.id, code: x.code, name: x.name_ar, category: x.category, unit: x.base_unit, branch_name: x.branch_name, warehouse_name: x.warehouse_name,
      qty: qty(x.qty_milli), avg_cost: sar(x.unit_cost_per_milli * 1000), value: sar(value), below_reorder: x.reorder_level_milli != null && x.qty_milli <= x.reorder_level_milli };
  });
  return { lines, total_value: Math.round(lines.reduce((s, l) => s + l.value * 100, 0)) / 100 };
}

// «أرصدة المخزون» as of an earlier day: each item is replayed from its stock events dated up to that day (quantity,
// value and average together), and its metres per warehouse are today's less every change dated after it. An item with
// no movement by then does not appear (retest 2026-11-19: EDGE26-A showed today's 20 m / 240 on the day before its first
// movement).
async function stockReportAsOf(tx: Tx, c: Ctx, r: { branch_id?: number; warehouse_id?: number; q?: string; to: string }) {
  const { rows: items } = await tx.query(
    `select i.id, i.code, i.name_ar, i.category, i.base_unit, i.reorder_level_milli from items i
     where i.company_id = $1 and ($2 = '' or i.code = $2 or i.name_ar ilike '%' || $2 || '%')
       and exists (select 1 from stock_events e join stock_event_dates d on d.event_id = e.id where e.company_id = i.company_id and e.item_id = i.id and d.date <= $3::date)
     order by i.code`, [c.companyId, (r.q ?? '').trim(), r.to]);
  const { rows: whs } = await tx.query('select w.id, w.name, w.branch_id, b.name as branch_name from warehouses w join branches b on b.id = w.branch_id where w.company_id = $1', [c.companyId]);
  const where = new Map(whs.map((w) => [w.id as number, w]));
  const lines: any[] = [];
  for (const it of items) {
    const then = await stockAsOf(tx, c, it.id, r.to);
    const total = then.state.quantity;
    const average = total > 0n ? Number(then.state.value) * Number(QTY) / Number(total) : 0;
    for (const p of then.places) {
      const w = where.get(p.warehouse_id);
      if (!w) continue; // owned metres still on the road are not in a warehouse
      if (r.branch_id != null && w.branch_id !== r.branch_id) continue;
      if (r.warehouse_id != null && w.id !== r.warehouse_id) continue;
      const milli = Number(p.qty * 1000n / QTY);
      lines.push({ item_id: it.id, code: it.code, name: it.name_ar, category: it.category, unit: it.base_unit, branch_name: w.branch_name, warehouse_name: w.name,
        qty: qty(milli), avg_cost: sar(Math.round(average)), value: sar(Number(then.values.get(p.warehouse_id) ?? 0n)),
        below_reorder: it.reorder_level_milli != null && milli <= it.reorder_level_milli });
    }
  }
  return { lines, total_value: Math.round(lines.reduce((s, l) => s + l.value * 100, 0)) / 100, as_of: r.to };
}

export async function itemMovement(tx: Tx, c: Ctx, itemId: number, r: R) {
  const from = r.from ?? yearStart(), to = r.to ?? today();
  const { rows } = await tx.query(
    `select v.date, v.kind, v.number, v.party_name, l.unit_name, l.qty_milli, l.free_qty_milli, l.factor_milli, l.price, w.name as warehouse_name
     from invoice_lines l join invoices v on v.id = l.invoice_id join warehouses w on w.id = l.warehouse_id
     where l.company_id = $1 and l.item_id = $2 and v.date between $3 and $4 and ($5::int is null or v.branch_id = $5) order by v.date, v.id`, [c.companyId, itemId, from, to, r.branch_id ?? null]);
  return rows.map((x) => {
    const base = ((x.qty_milli + x.free_qty_milli) * x.factor_milli) / 1e6;
    const out = x.kind === 'sale' || x.kind === 'purchase_return';
    return { date: x.date, doc: `${INVOICE_LABEL[x.kind as keyof typeof INVOICE_LABEL]} ${x.number}`, party: x.party_name, warehouse: x.warehouse_name,
      unit: x.unit_name, qty: qty(x.qty_milli), price: sar(x.price), in: out ? 0 : base, out: out ? base : 0 };
  });
}

export async function dashboard(tx: Tx, c: Ctx, r: { branch_id?: number | null }) {
  const t = today(), m = t.slice(0, 8) + '01';
  const q = async (from: string) => {
    const { rows } = await tx.query(
      `select kind, coalesce(sum(total),0) as total, coalesce(sum(subtotal - discount - cost_total),0) as margin, count(*) as n from invoices
       where company_id = $1 and date between $2 and $3 and ($4::int is null or branch_id = $4) group by kind`, [c.companyId, from, t, r.branch_id ?? null]);
    const g = (k: string) => rows.find((x) => x.kind === k) ?? { total: 0, margin: 0, n: 0 };
    return { sales: sar(g('sale').total - g('sale_return').total), purchases: sar(g('purchase').total - g('purchase_return').total),
      gross_margin: sar(g('sale').margin - g('sale_return').margin), invoices: Number(g('sale').n) };
  };
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const p = co.pack_accounts ?? {};
  const bal = async (sql: string, params: unknown[]) => fromDb((await tx.query(sql, params)).rows[0].v);
  const cash = p.cash_group ? await bal(
    `select coalesce(sum(jl.debit - jl.credit),0)::text as v from journal_lines jl join accounts a on a.id = jl.account_id
     where jl.company_id = $1 and a.parent_id = $2 and ($3::int is null or jl.branch_id = $3)`, [c.companyId, p.cash_group, r.branch_id ?? null]) : 0n;
  // Local and foreign customers together; each line sits on one account, so nothing is counted twice.
  const receivables = [p.customers, p.customers_foreign].filter(Boolean);
  const recv = receivables.length ? await bal(
    `select coalesce(sum(debit - credit),0)::text as v from journal_lines where company_id = $1 and account_id = any($2::int[]) and ($3::int is null or branch_id = $3)`, [c.companyId, receivables, r.branch_id ?? null]) : 0n;
  return { today: await q(t), month: await q(m), cash: Number(toStr(cash)), receivables: Number(toStr(recv)) };
}

// حساب المتاجرة: stops at gross profit. Cost comes from the linked cost-of-sales account, not from a guessed margin.
export async function tradingAccount(tx: Tx, c: Ctx, r: R) {
  const from = r.from ?? yearStart(), to = r.to ?? today();
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const p = co.pack_accounts ?? {};
  const missing: string[] = [];
  if (!p.sales) missing.push('مبيعات الأقمشة');
  if (!p.cogs) missing.push('تكلفة الأقمشة المباعة');
  const move = async (id?: number) => {
    if (!id) return 0n;
    const { rows: [x] } = await tx.query(
      `select coalesce(sum(debit - credit),0)::text as v from journal_lines
       where company_id = $1 and account_id = $2 and date between $3 and $4 and purpose <> 'closing'
         and ($5::int is null or branch_id = $5)`,
      [c.companyId, id, from, to, r.branch_id ?? null]);
    return fromDb(x.v);
  };
  const sales = -(await move(p.sales));
  const returns = (await move(p.sales_returns)) + (await move(p.allowances));
  const net = sales - returns;
  const cogs = await move(p.cogs);
  const gross = missing.length ? null : net - cogs;
  const num = (h: bigint) => Number(toStr(h));
  return {
    from, to, missing,
    sales: num(sales), returns: num(returns), net_sales: num(net),
    cogs: p.cogs ? num(cogs) : null,
    gross_profit: gross === null ? null : num(gross),
    margin: gross === null || net === 0n ? null : Number(gross * 10000n / net) / 100,
    inventory_movement: p.inventory ? num(await move(p.inventory)) : null,
  };
}

// ---------------------------------------------------------------- receivables / payables aging (2026-11-19)
// Every customer (or supplier) with a balance, aged by due date in the usual buckets. The total is the party's ledger
// balance (every engine, opening balances included); the buckets age the open invoices the new cycles track
// (sal_open 'ar' by its due date; supplier_open payables by the invoice's due date, else its date). What the open
// invoices do not explain — advances and credits not yet applied, older-screen invoices, opening balances — shows in
// «غير موزع» so the row still adds up to the ledger.
// Qoyod parity (2026-11-22, «أعمار ديون العملاء / الموردين» and «تقرير أعمار الديون»): the balance is the ledger as of
// the chosen date (lines dated after it and documents issued after it are left out); kind 'all' lists customers and
// suppliers together, each row marked with its kind; `detail` adds each row's open documents with their age; `compare`
// (week, month, quarter, year) with `periods` adds the party's ledger balance at that many earlier dates.
const BUCKETS = ['current', 'd30', 'd60', 'd90', 'over90'] as const;
export type AgingOpts = { kind?: string; date?: string; branch_id?: number | null; detail?: boolean; compare?: string | null; periods?: number | null };
const isDay = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
// the date `k` steps of `unit` before `d` (a month or more keeps the day, clamped to the month's end)
export function stepBack(d: string, unit: string, k: number) {
  const [y, m, day] = d.split('-').map(Number);
  if (unit === 'week') return new Date(Date.UTC(y, m - 1, day - 7 * k)).toISOString().slice(0, 10);
  const months = unit === 'year' ? 12 * k : unit === 'quarter' ? 3 * k : k;
  const first = new Date(Date.UTC(y, m - 1 - months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, last))).toISOString().slice(0, 10);
}
export async function agingReport(tx: Tx, c: Ctx, r: AgingOpts): Promise<any> {
  if (r.kind === 'all') {
    const cu = await agingReport(tx, c, { ...r, kind: 'customer' }), su = await agingReport(tx, c, { ...r, kind: 'supplier' });
    const rows = [...cu.rows.map((x: any) => ({ ...x, kind: 'customer' })), ...su.rows.map((x: any) => ({ ...x, kind: 'supplier' }))];
    return { kind: 'all', date: cu.date, columns: cu.columns, rows, totals: null, totals_by_kind: { customer: cu.totals, supplier: su.totals } };
  }
  const kind = r.kind === 'supplier' ? 'supplier' : 'customer';
  const asOf = isDay(r.date) ? r.date : today();
  const branch = r.branch_id ?? null;
  const { rows: parties } = await tx.query(
    `select p.id, p.name, p.phone, p.scope, p.reference, coalesce(sum(jl.debit - jl.credit), 0)::text as balance
     from parties p left join journal_lines jl on jl.party_id = p.id and jl.company_id = p.company_id
       and ($3::int is null or jl.branch_id = $3) and jl.date <= $4::date
     where p.company_id = $1 and p.kind = $2 group by p.id order by p.name`, [c.companyId, kind, branch, asOf]);
  const { rows: items } = kind === 'customer'
    ? await tx.query(
      `select o.party_id, o.remaining_base::text as amount, coalesce(o.due_date, d.date)::text as due, d.number, d.kind as doc_kind, d.date::text as date
       from sal_open o join sal_documents d on d.id = o.document_id
       where o.company_id = $1 and o.kind = 'ar' and o.remaining_base > 0 and ($2::int is null or d.branch_id = $2) and d.date <= $3::date`, [c.companyId, branch, asOf])
    : await tx.query(
      `select o.party_id, o.carrying_base::text as amount, coalesce(d.due_date, d.date)::text as due, d.number, d.external_ref, d.kind as doc_kind, d.date::text as date
       from supplier_open o join pur_documents d on d.id = o.document_id
       where o.company_id = $1 and o.kind = 'payable' and o.carrying_base > 0 and ($2::int is null or d.branch_id = $2) and d.date <= $3::date`, [c.companyId, branch, asOf]);
  const ms = (d: string) => Date.parse(d.slice(0, 10) + 'T00:00:00Z');
  const lateOf = (due: string) => Math.floor((ms(asOf) - ms(due)) / 86400000);
  const bucketOf = (due: string) => {
    const late = lateOf(due);
    return late <= 0 ? 'current' : late <= 30 ? 'd30' : late <= 60 ? 'd60' : late <= 90 ? 'd90' : 'over90';
  };
  type Doc = { number: string; date: string; due: string; days_late: number; bucket: string; amount: string; source: string };
  const per = new Map<number, { b: Record<string, bigint>; oldest: string | null; count: number; docs: Doc[] }>();
  const docOf = (number: string, date: string, due: string, amount: bigint, source: string): Doc =>
    ({ number, date: date.slice(0, 10), due: due.slice(0, 10), days_late: Math.max(0, lateOf(due)), bucket: bucketOf(due), amount: toStr(amount), source });
  for (const it of items) {
    const row = per.get(it.party_id) ?? { b: Object.fromEntries(BUCKETS.map((k) => [k, 0n])), oldest: null, count: 0, docs: [] };
    row.b[bucketOf(it.due)] += BigInt(it.amount);
    row.count++;
    if (!row.oldest || it.due < row.oldest) row.oldest = it.due.slice(0, 10);
    if (r.detail) row.docs.push(docOf(it.external_ref || String(it.number), it.date, it.due, BigInt(it.amount), it.doc_kind === 'debit_note' ? 'debit_note' : 'invoice'));
    per.set(it.party_id, row);
  }
  // older-screen invoices keep no open-item record: what the ledger still owes beyond the tracked invoices is laid on
  // the party's latest older invoices first (payments are taken to have settled the oldest), each aged from its date
  // plus the party's credit days; what is still unexplained stays «غير موزع» (opening balances, advances)
  const { rows: legacy } = await tx.query(
    `select i.party_id, i.number, (i.total - i.paid)::text as amount, (i.date + coalesce(p.credit_days, 0))::text as due, i.date::text as date
     from invoices i join parties p on p.id = i.party_id
     where i.company_id = $1 and i.kind = $2 and i.total > i.paid and ($3::int is null or i.branch_id = $3) and i.date <= $4::date
     order by i.party_id, i.date desc, i.id desc`, [c.companyId, kind === 'customer' ? 'sale' : 'purchase', branch, asOf]);
  const legacyOf = new Map<number, { number: string; amount: bigint; due: string; date: string }[]>();
  for (const l of legacy) { const a = legacyOf.get(l.party_id) ?? []; a.push({ number: String(l.number), amount: BigInt(l.amount), due: l.due, date: l.date }); legacyOf.set(l.party_id, a); }
  // «مقارنة بـ»: the ledger balance at each earlier date
  const unit = ['week', 'month', 'quarter', 'year'].includes(String(r.compare)) ? String(r.compare) : null;
  const n = unit ? Math.min(Math.max(Number(r.periods) || 1, 1), 12) : 0;
  const columns = [asOf, ...Array.from({ length: n }, (_, i) => stepBack(asOf, unit!, i + 1))];
  const history = new Map<string, bigint>();
  if (n) {
    const { rows: h } = await tx.query(
      `select jl.party_id, d.at::text as at, sum(jl.debit - jl.credit)::text as v
       from unnest($3::date[]) d(at) join journal_lines jl on jl.company_id = $1 and jl.date <= d.at and ($4::int is null or jl.branch_id = $4)
       join parties p on p.id = jl.party_id and p.kind = $2 group by 1, 2`, [c.companyId, kind, columns.slice(1), branch]);
    for (const x of h) history.set(`${x.party_id}|${String(x.at).slice(0, 10)}`, fromDb(x.v));
  }
  const sign = kind === 'customer' ? 1n : -1n;
  const totals: Record<string, bigint> = Object.fromEntries([...BUCKETS, 'other', 'balance'].map((k) => [k, 0n]));
  const colTotals = columns.map(() => 0n);
  const out = [];
  for (const p of parties) {
    const balance = fromDb(p.balance) * sign;
    const o = per.get(p.id);
    const past = columns.slice(1).map((d) => (history.get(`${p.id}|${d}`) ?? 0n) * sign);
    if (balance === 0n && !o && past.every((v) => v === 0n)) continue;
    const b = o ? { ...o.b } : Object.fromEntries(BUCKETS.map((k) => [k, 0n]));
    let count = o?.count ?? 0, oldest = o?.oldest ?? null;
    const docs = o ? [...o.docs] : [];
    let left = balance - BUCKETS.reduce((s, k) => s + b[k], 0n);
    for (const l of legacyOf.get(p.id) ?? []) {
      if (left <= 0n) break;
      const take = l.amount < left ? l.amount : left;
      b[bucketOf(l.due)] += take; left -= take; count++;
      if (!oldest || l.due < oldest) oldest = l.due.slice(0, 10);
      if (r.detail) docs.push(docOf(l.number, l.date, l.due, take, 'legacy'));
    }
    const other = left;
    for (const k of BUCKETS) totals[k] += b[k];
    totals.other += other; totals.balance += balance;
    const at = [balance, ...past];
    at.forEach((v, i) => { colTotals[i] += v; });
    const overdue = b.d30 + b.d60 + b.d90 + b.over90;
    out.push({ id: p.id, name: p.name, phone: p.phone, scope: p.scope, reference: p.reference ?? null, open_invoices: count, oldest_due: oldest,
      ...Object.fromEntries(BUCKETS.map((k) => [k, toStr(b[k])])), other: toStr(other), overdue: toStr(overdue), balance: toStr(balance),
      ...(n ? { at: at.map(toStr) } : {}),
      ...(r.detail ? { documents: docs.sort((x, y) => x.due.localeCompare(y.due) || x.number.localeCompare(y.number)) } : {}) });
  }
  out.sort((a, b) => Number(BigInt(b.overdue.replace('.', '')) - BigInt(a.overdue.replace('.', ''))) || a.name.localeCompare(b.name, 'ar'));
  return { kind, date: asOf, columns, rows: out, totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, toStr(v)])),
    ...(n ? { column_totals: colTotals.map(toStr) } : {}) };
}

// ---------------------------------------------------------------- dues by customer / supplier (2026-11-22)
// Qoyod «حسابات العملاء المدينون» (ar_by_customers) and «حسابات الموردين الدائنين» (ap_by_vendors): each party's net
// due as of a date, split into what makes it up — open invoices, open sales debit notes, open credit notes, receipts
// (or payments) not applied yet — and the rest of the ledger balance (opening balances, manual journal lines, older
// screens' documents beyond their open amount) as «أرصدة وقيود أخرى», so the row always adds up to the ledger balance.
// Amounts are positive as the column reads; the net is what the customer owes us (or we owe the supplier).
export async function partyDues(tx: Tx, c: Ctx, r: { kind?: string; date?: string; branch_id?: number | null; only_due?: boolean }) {
  const kind = r.kind === 'supplier' ? 'supplier' : 'customer';
  const asOf = isDay(r.date) ? r.date : today();
  const branch = r.branch_id ?? null;
  const { rows: parties } = await tx.query(
    `select p.id, p.name, p.reference, coalesce(nullif(p.trade_name, ''), p.billing->>'legalName', p.name) as legal_name, p.phone, p.email,
       coalesce(sum(jl.debit - jl.credit), 0)::text as balance
     from parties p left join journal_lines jl on jl.party_id = p.id and jl.company_id = p.company_id
       and ($3::int is null or jl.branch_id = $3) and jl.date <= $4::date
     where p.company_id = $1 and p.kind = $2 group by p.id order by p.name`, [c.companyId, kind, branch, asOf]);
  // open items by the column they belong to (halalas)
  const { rows: open } = kind === 'customer'
    ? await tx.query(
      `select o.party_id, case when o.kind = 'ar' and d.kind = 'debit_note' then 'debit_notes' when o.kind = 'ar' then 'invoices'
          when o.kind = 'credit' then 'credit_notes' else 'unapplied' end as col,
          sum(o.remaining_base + case when o.kind in ('advance','credit') then o.vat_remaining else 0 end)::text as v
       from sal_open o join sal_documents d on d.id = o.document_id
       where o.company_id = $1 and o.kind in ('ar','credit','advance') and ($2::int is null or d.branch_id = $2) and d.date <= $3::date
       group by 1, 2
       union all
       select i.party_id, 'invoices', sum(i.total - i.paid)::text from invoices i
       where i.company_id = $1 and i.kind = 'sale' and i.total > i.paid and ($2::int is null or i.branch_id = $2) and i.date <= $3::date group by 1`, [c.companyId, branch, asOf])
    : await tx.query(
      `select o.party_id, case when o.kind = 'payable' then 'invoices' when o.kind = 'credit' then 'debit_notes' else 'unapplied' end as col,
          sum(o.carrying_base)::text as v
       from supplier_open o left join pur_documents d on d.id = o.document_id
       where o.company_id = $1 and ($2::int is null or d.branch_id = $2) and (d.id is null or d.date <= $3::date)
       group by 1, 2
       union all
       select i.party_id, 'invoices', sum(i.total - i.paid)::text from invoices i
       where i.company_id = $1 and i.kind = 'purchase' and i.total > i.paid and ($2::int is null or i.branch_id = $2) and i.date <= $3::date group by 1`, [c.companyId, branch, asOf]);
  const cols = kind === 'customer' ? ['invoices', 'debit_notes', 'credit_notes', 'unapplied'] as const : ['invoices', 'debit_notes', 'unapplied'] as const;
  // which way each column moves the net due
  const SIGN: Record<string, bigint> = kind === 'customer' ? { invoices: 1n, debit_notes: 1n, credit_notes: -1n, unapplied: -1n } : { invoices: 1n, debit_notes: -1n, unapplied: -1n };
  const by = new Map<number, Record<string, bigint>>();
  for (const o of open) { const m = by.get(o.party_id) ?? {}; m[o.col] = (m[o.col] ?? 0n) + BigInt(o.v); by.set(o.party_id, m); }
  const sign = kind === 'customer' ? 1n : -1n;
  const totals: Record<string, bigint> = Object.fromEntries([...cols, 'other', 'net'].map((k) => [k, 0n]));
  const rows = [];
  for (const p of parties) {
    const m = by.get(p.id) ?? {};
    const net = fromDb(p.balance) * sign;
    const explained = cols.reduce((s, k) => s + (m[k] ?? 0n) * SIGN[k], 0n);
    const other = net - explained;
    if (r.only_due && net <= 0n) continue;
    for (const k of cols) totals[k] += m[k] ?? 0n;
    totals.other += other; totals.net += net;
    rows.push({ id: p.id, name: p.name, reference: p.reference ?? null, legal_name: p.legal_name, phone: p.phone, email: p.email,
      ...Object.fromEntries(cols.map((k) => [k, toStr(m[k] ?? 0n)])), other: toStr(other), net: toStr(net) });
  }
  return { kind, date: asOf, columns: cols, rows, totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, toStr(v)])) };
}

// ---------------------------------------------------------------- tax invoice registers (2026-11-22)
// Qoyod «تقرير فواتير المبيعات الضريبية» (invoice_taxes) and «تقرير فواتير المشتريات الضريبية» (bill_taxes): every
// tax invoice of the period, one row each, with the party's tax number, issue and due dates, and the amounts before
// tax, the tax and after tax in riyals (a foreign sales invoice by its own booked rate, as the VAT return reads it).
// Both engines and the older screens; deleted sales invoices and reversed purchase invoices are out. The sales register
// can leave out invoices to government buyers, invoices with a return, and invoices a credit note was raised against.
export type TaxInvoiceOpts = { side?: string; from?: string; to?: string; branch_id?: number | null;
  exclude_government?: boolean; exclude_returned?: boolean; exclude_credited?: boolean };
export async function taxInvoices(tx: Tx, c: Ctx, r: TaxInvoiceOpts) {
  const side = r.side === 'purchases' ? 'purchases' : 'sales';
  const from = isDay(r.from) ? r.from : yearStart(), to = isDay(r.to) ? r.to : today();
  const P = [c.companyId, from, to, r.branch_id ?? null];
  const { rows } = side === 'sales'
    ? await tx.query(
      `select * from (
         select 'sales' as source, d.id, d.number::text as reference, coalesce(d.payload->>'ref', '') as description, p.name as party, p.reference as party_ref,
           coalesce(nullif(d.payload->'billing'->>'taxNumber', ''), p.vat_number) as party_vat, d.date::text as date,
           coalesce(nullif(d.payload->>'due_date', ''), d.date::text) as due_date,
           (select coalesce(sum(round(l.net * f.k)), 0) from sales_invoice_lines l where l.document_id = d.id)::bigint::text as base,
           (select coalesce(sum(round(l.vat * f.k)), 0) from sales_invoice_lines l where l.document_id = d.id)::bigint::text as vat,
           coalesce(nullif(d.payload->'billing'->>'entityType', ''), p.billing->>'entityType', '') = 'government' as government,
           (exists (select 1 from sales_returns x where x.invoice_document_id = d.id)
             or exists (select 1 from sales_return_lines x join sales_invoice_lines il on il.id = x.invoice_line_id where il.document_id = d.id)) as returned,
           (exists (select 1 from sal_documents n where n.company_id = d.company_id and n.kind = 'credit_note' and n.payload->>'invoice_id' = d.id::text)
             or exists (select 1 from sales_note_lines nl join sal_documents n on n.id = nl.document_id join sales_invoice_lines il on il.id = nl.invoice_line_id
                        where il.document_id = d.id and n.kind = 'credit_note')) as credited
         from sal_documents d left join parties p on p.id = d.party_id
         cross join lateral (select coalesce(nullif(d.payload->>'gross_sar_h', '')::numeric / nullif(nullif(d.payload->>'gross_h', '')::numeric, 0), 1) as k) f
         where d.company_id = $1 and d.kind = 'invoice' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
           and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
         union all
         select 'legacy', i.id, i.number::text, coalesce(i.notes, ''), i.party_name, p.reference, coalesce(i.party_vat, p.vat_number), i.date::text,
           (i.date + coalesce(p.credit_days, 0))::text, (i.subtotal - i.discount)::text, i.vat::text,
           coalesce(p.billing->>'entityType', '') = 'government',
           exists (select 1 from invoices x where x.original_invoice_id = i.id and x.kind = 'sale_return'), false
         from invoices i left join parties p on p.id = i.party_id
         where i.company_id = $1 and i.kind = 'sale' and i.date between $2 and $3 and ($4::int is null or i.branch_id = $4)
       ) x order by date, reference`, P)
    : await tx.query(
      `select * from (
         select 'purchases' as source, d.id, coalesce(d.external_ref, d.number::text) as reference, coalesce(d.payload->>'notes', '') as description,
           coalesce(d.supplier_snapshot->>'name', p.name) as party, p.reference as party_ref, coalesce(nullif(d.supplier_snapshot->>'vat_number', ''), p.vat_number) as party_vat,
           coalesce(d.issue_date, d.date)::text as date, coalesce(d.due_date, d.date)::text as due_date,
           ((select coalesce(sum(l.net_base - l.discount_base), 0) from purchasing_document_lines l where l.document_id = d.id)
             + (select coalesce(sum(t.taxable_base), 0) from document_tax_components t where t.document_id = d.id and t.line_id is null and t.kind in ('vat','import_vat','reverse_charge')))::text as base,
           ((select coalesce(sum(l.tax_base), 0) from purchasing_document_lines l where l.document_id = d.id)
             + (select coalesce(sum(t.amount_base), 0) from document_tax_components t where t.document_id = d.id and t.line_id is null and t.kind in ('vat','import_vat','reverse_charge')))::text as vat,
           false as government, false as returned, false as credited, d.date as sort_date
         from pur_documents d left join parties p on p.id = d.party_id
         where d.company_id = $1 and d.kind = 'invoice' and d.state <> 'reversed' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
         union all
         select 'legacy', i.id, coalesce(nullif(i.ref, ''), i.number::text), coalesce(i.notes, ''), i.party_name, p.reference, coalesce(i.party_vat, p.vat_number), i.date::text,
           (i.date + coalesce(p.credit_days, 0))::text, (i.subtotal - i.discount)::text, i.vat::text, false, false, false, i.date
         from invoices i left join parties p on p.id = i.party_id
         where i.company_id = $1 and i.kind = 'purchase' and i.date between $2 and $3 and ($4::int is null or i.branch_id = $4)
       ) x order by sort_date, reference`, P);
  const kept = rows.filter((x: any) => !(r.exclude_government && x.government) && !(r.exclude_returned && x.returned) && !(r.exclude_credited && x.credited));
  let tb = 0n, tv = 0n;
  const out = kept.map((x: any) => {
    const base = BigInt(x.base), vat = BigInt(x.vat);
    tb += base; tv += vat;
    return { source: x.source, id: x.id, reference: x.reference, description: x.description, party: x.party, party_ref: x.party_ref ?? null, party_vat: x.party_vat ?? null,
      date: String(x.date).slice(0, 10), due_date: String(x.due_date).slice(0, 10), base: toStr(base), vat: toStr(vat), total: toStr(base + vat),
      ...(side === 'sales' ? { government: !!x.government, returned: !!x.returned, credited: !!x.credited } : {}) };
  });
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  return { side, from, to, company: { name: co?.name ?? '', vat_number: co?.vat_number ?? null }, rows: out,
    totals: { count: out.length, base: toStr(tb), vat: toStr(tv), total: toStr(tb + tv) } };
}

// ---------------------------------------------------------------- tax journal (2026-11-22)
// Qoyod «دفتر اليومية الضريبية» (tax_journal_entries): one row per tax document of the period — the VAT it books as
// a debit (input: purchase invoices, sales credit notes, supplier debit notes) or a credit (output: sales invoices,
// sales debit notes, purchase returns and supplier credit notes), then the same document by rate: «المعدل القياسي» is
// the signed standard-rated VAT (credit − debit), «ضريبة صفرية» and «معفى» the signed amounts at zero rate and exempt.
// The documents and amounts are exactly the VAT return's, so the net here equals the return's net for the same period.
export async function taxJournal(tx: Tx, c: Ctx, r: R & { type?: string | null }) {
  const from = isDay(r.from) ? r.from : yearStart(), to = isDay(r.to) ? r.to : today();
  const P = [c.companyId, from, to, r.branch_id ?? null];
  // per document and category: side (+1 output / −1 input), signed base and VAT in halalas
  const { rows } = await tx.query(
    `with parts as (
       select 'legacy:' || i.id as key, i.kind as type, i.number::text as number, i.date, coalesce(e.description, i.notes, i.party_name) as description, i.entry_id,
         case when i.vat > 0 then 'S' else 'Z' end as cat,
         case when i.kind in ('sale','purchase_return') then 1 else -1 end * (i.subtotal - i.discount) as base,
         case when i.kind in ('sale','purchase_return') then 1 else -1 end * i.vat as vat
       from invoices i left join journal_entries e on e.id = i.entry_id
       where i.company_id = $1 and i.date between $2 and $3 and ($4::int is null or i.branch_id = $4)
       union all
       select 'sal:' || d.id, 'sales_invoice', d.number::text, d.date, e.description, d.entry_id,
         coalesce(l.tax_snapshot->>'category', case when l.vat > 0 then 'S' else 'Z' end),
         round(l.net * coalesce(nullif(d.payload->>'gross_sar_h','')::numeric / nullif(nullif(d.payload->>'gross_h','')::numeric, 0), 1)),
         round(l.vat * coalesce(nullif(d.payload->>'gross_sar_h','')::numeric / nullif(nullif(d.payload->>'gross_h','')::numeric, 0), 1))
       from sales_invoice_lines l join sal_documents d on d.id = l.document_id left join journal_entries e on e.id = d.entry_id
       where d.company_id = $1 and d.kind = 'invoice' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
         and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       union all
       select 'sal:' || d.id, 'sales_' || d.kind, d.number::text, d.date, e.description, d.entry_id,
         coalesce(il.tax_snapshot->>'category', rl.tax_snapshot->>'category', case when n.vat > 0 then 'S' else 'Z' end),
         case when d.kind = 'credit_note' then -n.net else n.net end, case when d.kind = 'credit_note' then -n.vat else n.vat end
       from sales_note_lines n join sal_documents d on d.id = n.document_id left join journal_entries e on e.id = d.entry_id
         left join sales_invoice_lines il on il.id = n.invoice_line_id
         left join sales_return_lines rr on rr.id = n.return_line_id left join sales_invoice_lines rl on rl.id = rr.invoice_line_id
       where d.company_id = $1 and d.kind in ('credit_note','debit_note') and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
       union all
       select 'pur:' || d.id, 'purchase_invoice', coalesce(d.external_ref, d.number::text), d.date, e.description, d.entry_id,
         coalesce(l.tax_snapshot->>'category', case when l.tax_base > 0 then 'S' else 'Z' end), -(l.net_base - l.discount_base), -l.tax_base
       from purchasing_document_lines l join pur_documents d on d.id = l.document_id left join journal_entries e on e.id = d.entry_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state <> 'reversed' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
       union all
       select 'pur:' || d.id, 'purchase_invoice', coalesce(d.external_ref, d.number::text), d.date, e.description, d.entry_id, 'S', -t.taxable_base, -t.amount_base
       from document_tax_components t join pur_documents d on d.id = t.document_id left join journal_entries e on e.id = d.entry_id
       where d.company_id = $1 and d.kind = 'invoice' and d.state <> 'reversed' and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
         and t.line_id is null and t.kind in ('vat','import_vat','reverse_charge')
       union all
       select 'pur:' || d.id, 'purchase_' || x.kind, coalesce(d.external_ref, d.number::text), d.date, e.description, d.entry_id,
         case when x.tax_base <> 0 then 'S' else 'Z' end,
         case when x.kind = 'debit_note' then -x.net_base else x.net_base end, case when x.kind = 'debit_note' then -x.tax_base else x.tax_base end
       from pur_source_corrections x join pur_documents d on d.id = x.document_id left join journal_entries e on e.id = d.entry_id
       where x.company_id = $1 and d.date between $2 and $3 and ($4::int is null or d.branch_id = $4)
     )
     select key, type, number, date::text as date, max(coalesce(description, '')) as description, max(entry_id) as entry_id,
       coalesce(sum(vat) filter (where vat > 0), 0)::bigint::text as cr, coalesce(-sum(vat) filter (where vat < 0), 0)::bigint::text as dr,
       coalesce(sum(vat) filter (where cat not in ('Z','E','O')), 0)::bigint::text as standard,
       coalesce(sum(base) filter (where cat = 'Z'), 0)::bigint::text as zero, coalesce(sum(base) filter (where cat = 'E'), 0)::bigint::text as exempt
     from parts group by key, type, number, date order by date, key`, P);
  const LABEL: Record<string, string> = {
    sale: 'فاتورة مبيعات', sale_return: 'مرتجع مبيعات', purchase: 'فاتورة مشتريات', purchase_return: 'مرتجع مشتريات',
    sales_invoice: 'فاتورة مبيعات', sales_credit_note: 'إشعار دائن', sales_debit_note: 'إشعار مدين للمبيعات',
    purchase_invoice: 'فاتورة مشتريات', purchase_credit_note: 'إشعار دائن من المورد', purchase_debit_note: 'إشعار مدين للمورد',
  };
  // type filter: sales side (invoices and notes) or purchases side
  const SALES = new Set(['sale', 'sale_return', 'sales_invoice', 'sales_credit_note', 'sales_debit_note']);
  const shown = rows.filter((x: any) => !r.type || (r.type === 'sales' ? SALES.has(x.type) : r.type === 'purchases' ? !SALES.has(x.type) : x.type === r.type));
  const ids = [...new Set(shown.map((x: any) => x.entry_id).filter((x: any) => x != null))];
  const numbers = new Map<number, number>();
  if (ids.length) for (const e of (await tx.query('select id, number from journal_entries where company_id = $1 and id = any($2::int[])', [c.companyId, ids])).rows) numbers.set(e.id, e.number);
  let td = 0n, tc = 0n;
  const out = shown.map((x: any) => {
    const dr = BigInt(x.dr ?? 0), cr = BigInt(x.cr ?? 0);
    td += dr; tc += cr;
    return { key: x.key, type: x.type, type_label: LABEL[x.type] ?? x.type, number: x.number, date: x.date.slice(0, 10), description: x.description,
      entry_id: x.entry_id, entry_number: numbers.get(x.entry_id) ?? null, debit: toStr(dr), credit: toStr(cr), standard: toStr(BigInt(x.standard)), zero: toStr(BigInt(x.zero)), exempt: toStr(BigInt(x.exempt)) };
  });
  return { from, to, rows: out, totals: { count: out.length, debit: toStr(td), credit: toStr(tc), net: toStr(tc - td) } };
}

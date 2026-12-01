import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { INVOICE_LABEL, branchScope, hasGrant, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { fromDb, mulDiv, parseAmount, qty, sar, toStr } from '../core/money.ts';
import { commandObject, optionalId, optionalText, resolveBranch } from '../core/command-validation.ts';
import { ability, financial, manual, physical, turnoverCoverage, uniformMargin } from './purchase-math.ts';
import { cap } from '../core/paging.ts';

// A shipment groups many invoices (the goods, then freight, customs, clearance …); an invoice sits in at most
// one shipment. The shipment shows the total of its invoices as its costs. It is open when created and is closed
// once all its costs are in; a closed shipment takes no more invoices until it is reopened. Nothing here posts a
// journal entry, moves stock or changes an item's average cost.

const STATUSES = ['open', 'closed'] as const;
type Direction = 'sale' | 'purchase';
const SALE_KINDS = new Set(['sale', 'sale_return']);
const PURCHASE_KINDS = new Set(['purchase', 'purchase_return']);

const CREATE_FIELDS = ['direction', 'date', 'status', 'party_id', 'invoice_id', 'branch_id', 'carrier', 'tracking_no', 'from_place', 'to_place', 'notes'] as const;
const UPDATE_FIELDS = ['date', 'status', 'party_id', 'branch_id', 'carrier', 'tracking_no', 'from_place', 'to_place', 'notes'] as const;
const LINK_FIELDS = ['invoice_id', 'invoice_ids', 'invoice_kind', 'invoice_number'] as const;
const UNLINK_FIELDS = ['invoice_id'] as const;

const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10));
const amount = (h: bigint) => ({ value: sar(Number(h)), exact: toStr(h) });

function readCargo(c: Ctx) {
  if (!hasGrant(c, 'view') && !hasGrant(c, 'invoice')) fail('لا تملك صلاحية عرض الشحنات', 403);
}
function writeCargo(c: Ctx) {
  requireOp(c, 'invoice');
}

export function invoiceMatchesDirection(direction: string, kind: string) {
  if (direction === 'sale') return SALE_KINDS.has(kind);
  if (direction === 'purchase') return PURCHASE_KINDS.has(kind);
  return false;
}
const wrongDirection = (direction: string) => fail(direction === 'sale'
  ? 'شحنة المبيعات تضم فواتير مبيعات أو مرتجع مبيعات فقط'
  : 'شحنة المشتريات تضم فواتير مشتريات أو مرتجع مشتريات فقط');

function asDirection(value: unknown): Direction {
  if (value !== 'sale' && value !== 'purchase') fail('اتجاه الشحنة: مبيعات أو مشتريات');
  return value;
}
function asStatus(value: unknown, fallback: (typeof STATUSES)[number] = 'open') {
  if (value === undefined || value === null || value === '') return fallback;
  if (!(STATUSES as readonly string[]).includes(String(value))) fail('حالة الشحنة غير معروفة');
  return value as (typeof STATUSES)[number];
}
function textOrNull(value: unknown, label: string, max = 500) {
  optionalText(value, max, label);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// A return lowers the shipment's total.
const SIGNED = (col: string) => `case when i.kind like '%\\_return' escape '\\' then -i.${col} else i.${col} end`;

function present(row: any) {
  const net = BigInt(row._net ?? 0), vat = BigInt(row._vat ?? 0);
  return {
    id: row.id,
    direction: row.direction,
    number: row.number,
    date: day(row.date),
    status: row.status,
    party_id: row.party_id,
    party_name: row.party_name ?? null,
    branch_id: row.branch_id,
    carrier: row.carrier,
    tracking_no: row.tracking_no,
    from_place: row.from_place,
    to_place: row.to_place,
    notes: row.notes,
    created_at: row.created_at,
    invoice_count: Number(row.invoice_count ?? 0),
    costs_net: amount(net).value, costs_net_exact: amount(net).exact,
    costs_vat: amount(vat).value, costs_vat_exact: amount(vat).exact,
    costs_total: amount(net + vat).value, costs_total_exact: amount(net + vat).exact,
    accounting_effect: false,
  };
}

const SELECT = `
  select s.*, p.name as party_name,
    coalesce(t.n, 0) as invoice_count, coalesce(t.net, 0)::text as _net, coalesce(t.vat, 0)::text as _vat
  from cargo_shipments s
  left join parties p on p.id = s.party_id
  left join lateral (
    select count(*) as n, sum(${SIGNED('subtotal')} - ${SIGNED('discount')}) as net, sum(${SIGNED('vat')}) as vat
    from cargo_shipment_invoices l join invoices i on i.id = l.invoice_id
    where l.shipment_id = s.id
  ) t on true`;

async function one(tx: Tx, c: Ctx, id: number) {
  const scope = branchScope(c);
  const { rows } = await tx.query(
    `${SELECT} where s.id = $1 and s.company_id = $2 and ($3::int is null or s.branch_id is null or s.branch_id = $3)`,
    [id, c.companyId, scope === 'all' ? null : scope]);
  if (!rows.length) fail('الشحنة غير موجودة', 404);
  return rows[0];
}

async function partyOk(tx: Tx, c: Ctx, direction: Direction, partyId: number | null) {
  if (!partyId) return;
  const { rows } = await tx.query('select kind from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
  if (!rows.length) fail('الطرف غير موجود');
  if (direction === 'sale' && rows[0].kind !== 'customer') fail('شحنة المبيعات ترتبط بعميل');
  if (direction === 'purchase' && rows[0].kind !== 'supplier') fail('شحنة المشتريات ترتبط بمورد');
}

async function invoiceRow(tx: Tx, c: Ctx, id: number) {
  const { rows } = await tx.query(
    'select id, kind, number, party_id, branch_id from invoices where id = $1 and company_id = $2',
    [id, c.companyId]);
  if (!rows.length) fail('الفاتورة غير موجودة');
  const scope = branchScope(c);
  if (scope !== 'all' && rows[0].branch_id !== scope) fail('لا تملك صلاحية على فرع هذه الفاتورة', 403);
  return rows[0];
}

async function invoicesOf(tx: Tx, shipmentId: number) {
  const { rows } = await tx.query(
    `select i.id, i.kind, i.number, i.date, i.party_name, (${SIGNED('subtotal')} - ${SIGNED('discount')})::text as _net, (${SIGNED('vat')})::text as _vat
     from cargo_shipment_invoices l join invoices i on i.id = l.invoice_id
     where l.shipment_id = $1 order by i.date, i.kind, i.number`, [shipmentId]);
  return rows.map((r) => {
    const net = BigInt(r._net), vat = BigInt(r._vat);
    return {
      id: r.id, kind: r.kind, label: INVOICE_LABEL[r.kind as keyof typeof INVOICE_LABEL], number: r.number, date: day(r.date), party_name: r.party_name,
      net: amount(net).value, net_exact: amount(net).exact, vat: amount(vat).value, vat_exact: amount(vat).exact,
      total: amount(net + vat).value, total_exact: amount(net + vat).exact,
    };
  });
}

// Puts an invoice in a shipment, moving it out of any other shipment it was in.
async function attach(tx: Tx, c: Ctx, shipment: any, invoiceId: number) {
  if (shipment.status === 'closed') fail(`الشحنة ${shipment.number} مغلقة؛ أعد فتحها لإضافة فاتورة`);
  const invoice = await invoiceRow(tx, c, invoiceId);
  if (!invoiceMatchesDirection(shipment.direction, invoice.kind)) wrongDirection(shipment.direction);
  const { rows: [before] } = await tx.query(
    'select l.shipment_id, s.number, s.status from cargo_shipment_invoices l join cargo_shipments s on s.id = l.shipment_id where l.invoice_id = $1',
    [invoice.id]);
  if (before?.shipment_id === shipment.id) return;
  if (before && before.status === 'closed') fail(`الفاتورة ضمن الشحنة ${before.number} المغلقة؛ أعد فتحها أولاً`);
  await tx.query(
    `insert into cargo_shipment_invoices(company_id, shipment_id, invoice_id, linked_by) values ($1,$2,$3,$4)
     on conflict (invoice_id) do update set shipment_id = excluded.shipment_id, linked_by = excluded.linked_by, linked_at = now()`,
    [c.companyId, shipment.id, invoice.id, c.userId]);
  await audit(tx, c, 'cargo.link', 'cargo_shipment', shipment.id, {
    before: { invoice_id: invoice.id, shipment_id: before?.shipment_id ?? null },
    after: { invoice_id: invoice.id, shipment_id: shipment.id, accounting_effect: false },
  });
}

export async function listCargo(tx: Tx, c: Ctx, q: { direction?: string; status?: string; invoice_id?: number; party_id?: number }) {
  readCargo(c);
  const scope = branchScope(c);
  const direction = q.direction ? asDirection(q.direction) : null;
  const status = q.status ? asStatus(q.status) : null;
  optionalId(q.party_id, 'الطرف');
  const { rows } = await tx.query(
    `${SELECT}
     where s.company_id = $1
       and ($2::text is null or s.direction = $2)
       and ($3::text is null or s.status = $3)
       and ($4::int is null or exists (select 1 from cargo_shipment_invoices l where l.shipment_id = s.id and l.invoice_id = $4))
       and ($5::int is null or s.branch_id is null or s.branch_id = $5)
       and ($6::int is null or s.party_id is null or s.party_id = $6)
     order by s.date desc, s.number desc
     limit ${cap(300)}`,
    [c.companyId, direction, status, q.invoice_id ?? null, scope === 'all' ? null : scope, q.party_id ?? null]);
  return rows.map(present);
}

export async function getCargo(tx: Tx, c: Ctx, id: number) {
  readCargo(c);
  const row = await one(tx, c, id);
  return { ...present(row), invoices: await invoicesOf(tx, row.id) };
}

// The invoices this shipment can take. One already in another open shipment is
// listed with that shipment's number, because adding it here moves it.
export async function listCargoCandidates(
  tx: Tx, c: Ctx, id: number,
  q: { q?: string; from?: string; to?: string; kind?: string; party_id?: number },
) {
  readCargo(c);
  const shipment = await one(tx, c, id);
  const allowed = [...(shipment.direction === 'sale' ? SALE_KINDS : PURCHASE_KINDS)];
  if (q.kind) {
    if (!invoiceMatchesDirection(shipment.direction, q.kind)) wrongDirection(shipment.direction);
    allowed.length = 0;
    allowed.push(q.kind);
  }
  if (q.from && !isDate(q.from)) fail('تاريخ البداية غير صالح');
  if (q.to && !isDate(q.to)) fail('تاريخ النهاية غير صالح');
  optionalId(q.party_id, 'الطرف');
  const term = (q.q ?? '').trim();
  const scope = branchScope(c);
  const { rows } = await tx.query(
    `select i.id, i.kind, i.number, i.date, i.party_name, i.party_id,
       (${SIGNED('subtotal')} - ${SIGNED('discount')})::text as _net, (${SIGNED('vat')})::text as _vat,
       l.shipment_id, s.number as shipment_number, s.status as shipment_status
     from invoices i
     left join cargo_shipment_invoices l on l.invoice_id = i.id
     left join cargo_shipments s on s.id = l.shipment_id
     where i.company_id = $1
       and i.kind = any($2::text[])
       and (l.shipment_id is null or l.shipment_id <> $3)
       and ($4::int is null or i.branch_id = $4)
       and ($5::date is null or i.date >= $5)
       and ($6::date is null or i.date <= $6)
       and ($7::int is null or i.party_id = $7)
       and ($8::text is null or i.number::text = $8 or i.party_name ilike '%' || $8 || '%' or i.ref ilike '%' || $8 || '%')
     order by i.date desc, i.number desc
     limit 100`,
    [c.companyId, allowed, shipment.id, scope === 'all' ? null : scope,
      q.from || null, q.to || null, q.party_id ?? null, term || null]);
  return rows.map((r) => {
    const net = BigInt(r._net), vat = BigInt(r._vat);
    return {
      id: r.id, kind: r.kind, label: INVOICE_LABEL[r.kind as keyof typeof INVOICE_LABEL],
      number: r.number, date: day(r.date), party_id: r.party_id, party_name: r.party_name,
      net: amount(net).value, net_exact: amount(net).exact,
      vat: amount(vat).value, vat_exact: amount(vat).exact,
      total: amount(net + vat).value, total_exact: amount(net + vat).exact,
      shipment_id: r.shipment_id ?? null, shipment_number: r.shipment_number ?? null,
      shipment_status: r.shipment_status ?? null,
      accounting_effect: false,
    };
  });
}

async function nextNumber(tx: Tx, c: Ctx, direction: Direction) {
  const { rows } = await tx.query(
    'select coalesce(max(number), 0) + 1 as n from cargo_shipments where company_id = $1 and direction = $2',
    [c.companyId, direction]);
  return Number(rows[0].n);
}

export async function createCargo(tx: Tx, c: Ctx, input: any) {
  writeCargo(c);
  commandObject(input, CREATE_FIELDS, 'الشحنة');
  const direction = asDirection(input.direction);
  const date = input.date ?? today();
  if (!isDate(date)) fail('تاريخ الشحنة غير صالح');
  const status = asStatus(input.status, 'open');
  optionalId(input.party_id, 'الطرف');
  optionalId(input.invoice_id, 'الفاتورة');
  const branchId = await resolveBranch(tx, c, input.branch_id ?? null);
  const partyId = input.party_id ?? null;
  await partyOk(tx, c, direction, partyId);
  const number = await nextNumber(tx, c, direction);
  const { rows } = await tx.query(
    `insert into cargo_shipments(company_id, direction, number, date, status, party_id, branch_id, carrier, tracking_no, from_place, to_place, notes, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
    [c.companyId, direction, number, date, status, partyId, branchId,
      textOrNull(input.carrier, 'الناقل'), textOrNull(input.tracking_no, 'رقم التتبع'),
      textOrNull(input.from_place, 'من'), textOrNull(input.to_place, 'إلى'), textOrNull(input.notes, 'الملاحظات', 2000), c.userId]);
  await audit(tx, c, 'cargo.create', 'cargo_shipment', rows[0].id, {
    after: { number, direction, accounting_effect: false },
  });
  if (input.invoice_id) await attach(tx, c, { id: rows[0].id, number, direction, status: 'open' }, Number(input.invoice_id));
  return getCargo(tx, c, rows[0].id);
}

export async function updateCargo(tx: Tx, c: Ctx, id: number, input: any) {
  writeCargo(c);
  commandObject(input, UPDATE_FIELDS, 'الشحنة');
  const current = await one(tx, c, id);
  const date = input.date ?? day(current.date);
  if (!isDate(date)) fail('تاريخ الشحنة غير صالح');
  const status = input.status === undefined ? current.status : asStatus(input.status);
  optionalId(input.party_id, 'الطرف');
  const partyId = input.party_id === undefined ? current.party_id : input.party_id;
  await partyOk(tx, c, current.direction, partyId);
  const branchId = input.branch_id === undefined ? current.branch_id : await resolveBranch(tx, c, input.branch_id);
  await tx.query(
    `update cargo_shipments set date=$3, status=$4, party_id=$5, branch_id=$6, carrier=$7, tracking_no=$8, from_place=$9, to_place=$10, notes=$11
     where id=$1 and company_id=$2`,
    [id, c.companyId, date, status, partyId, branchId,
      input.carrier === undefined ? current.carrier : textOrNull(input.carrier, 'الناقل'),
      input.tracking_no === undefined ? current.tracking_no : textOrNull(input.tracking_no, 'رقم التتبع'),
      input.from_place === undefined ? current.from_place : textOrNull(input.from_place, 'من'),
      input.to_place === undefined ? current.to_place : textOrNull(input.to_place, 'إلى'),
      input.notes === undefined ? current.notes : textOrNull(input.notes, 'الملاحظات', 2000)]);
  await audit(tx, c, 'cargo.update', 'cargo_shipment', id, {
    before: { status: current.status },
    after: { status, accounting_effect: false },
  });
  return getCargo(tx, c, id);
}

export async function linkCargo(tx: Tx, c: Ctx, id: number, input: any) {
  writeCargo(c);
  commandObject(input, LINK_FIELDS, 'ربط الشحنة');
  const current = await one(tx, c, id);
  optionalId(input.invoice_id, 'الفاتورة');
  optionalId(input.invoice_number, 'رقم الفاتورة');
  optionalText(input.invoice_kind, 40, 'نوع الفاتورة');
  const chosen: number[] = [];
  if (input.invoice_ids !== undefined) {
    if (!Array.isArray(input.invoice_ids) || !input.invoice_ids.length) fail('حدد الفواتير');
    if (input.invoice_ids.length > 100) fail('أضف حتى 100 فاتورة في المرة الواحدة');
    for (const one of input.invoice_ids) {
      optionalId(one, 'الفاتورة');
      if (!one) fail('حدد الفواتير');
      chosen.push(Number(one));
    }
  } else if (input.invoice_id) {
    chosen.push(Number(input.invoice_id));
  } else if (input.invoice_kind || input.invoice_number) {
    if (!input.invoice_kind || !input.invoice_number) fail('حدد نوع الفاتورة ورقمها');
    const { rows } = await tx.query(
      'select id from invoices where company_id = $1 and kind = $2 and number = $3',
      [c.companyId, input.invoice_kind, Number(input.invoice_number)]);
    if (!rows.length) fail('الفاتورة غير موجودة');
    chosen.push(rows[0].id);
  } else fail('حدد الفاتورة');
  for (const invoiceId of new Set(chosen)) await attach(tx, c, current, invoiceId);
  return getCargo(tx, c, id);
}

export async function unlinkCargo(tx: Tx, c: Ctx, id: number, input: any) {
  writeCargo(c);
  commandObject(input, UNLINK_FIELDS, 'فك ربط الشحنة');
  const current = await one(tx, c, id);
  optionalId(input.invoice_id, 'الفاتورة');
  if (!input.invoice_id) fail('حدد الفاتورة');
  if (current.status === 'closed') fail(`الشحنة ${current.number} مغلقة؛ أعد فتحها لإخراج فاتورة`);
  const { rowCount } = await tx.query('delete from cargo_shipment_invoices where shipment_id = $1 and invoice_id = $2',
    [current.id, Number(input.invoice_id)]);
  if (!rowCount) fail('الفاتورة ليست ضمن هذه الشحنة');
  await audit(tx, c, 'cargo.unlink', 'cargo_shipment', id, {
    before: { invoice_id: Number(input.invoice_id) },
    after: { invoice_id: null, accounting_effect: false },
  });
  return getCargo(tx, c, id);
}

// The six methods over the shipment's own invoices. Nothing here posts: it shows
// what each method would charge each item, so one of them can be chosen knowingly.
const COSTS_FIELDS = ['shared_invoice_ids', 'manual', 'revenue', 'clearance_qty', 'buy', 'clear_price'] as const;

const METHOD_LABELS: Record<string, string> = {
  financial: 'التوزيع المالي', metres: 'التوزيع المادي بالأمتار', ability: 'القدرة على التحمل',
  margin: 'توحيد هامش الربح', manual: 'التوزيع اليدوي', turnover: 'التصريف المتوقع (تخطيط)',
};

function methodOutcome(
  method: string,
  basis: { direct: Record<string, bigint>; measure: Record<string, bigint>; revenue: Record<string, bigint> },
  shared: bigint,
  extra: { manual?: Record<string, string>; clearance_qty?: unknown; buy?: unknown; clear_price?: unknown },
) {
  const run = (): Map<string, bigint> => {
    if (shared === 0n) return new Map(Object.keys(basis.direct).map((k) => [k, 0n]));
    if (method === 'financial') return financial(basis.direct, shared);
    if (method === 'metres') return physical(basis.measure, shared);
    if (method === 'ability') return ability(basis.revenue, basis.direct, shared);
    if (method === 'margin') return uniformMargin(basis.revenue, basis.direct, shared);
    if (method === 'manual') {
      const chosen: Record<string, bigint> = {};
      for (const key of Object.keys(basis.direct)) chosen[key] = fromDb(String(extra.manual?.[key] ?? '0'));
      return manual(chosen, shared);
    }
    return turnoverCoverage({
      shared,
      clearance: [{
        qty: fromDb(String(extra.clearance_qty ?? '0')),
        buy: fromDb(String(extra.buy ?? '0')),
        clearPrice: fromDb(String(extra.clear_price ?? '0')),
      }],
      regularValue: basis.revenue,
    }).shares;
  };
  try {
    return { shares: run(), reason: null as string | null };
  } catch (e) {
    return { shares: null, reason: (e as Error).message };
  }
}

export async function cargoCosts(tx: Tx, c: Ctx, id: number, input: any) {
  readCargo(c);
  commandObject(input ?? {}, COSTS_FIELDS, 'تكاليف الشحنة');
  const shipment = await one(tx, c, id);
  if (shipment.direction !== 'purchase') fail('توزيع التكاليف يخص شحنات المشتريات');
  const invoices = await invoicesOf(tx, shipment.id);
  if (!invoices.length) fail('اربط فواتير بالشحنة قبل عرض تكاليفها');
  const marked = new Set<number>();
  for (const one of input?.shared_invoice_ids ?? []) {
    optionalId(one, 'فاتورة التكلفة المشتركة');
    if (!invoices.some((i) => i.id === Number(one))) fail('فاتورة التكلفة المشتركة ليست ضمن هذه الشحنة');
    marked.add(Number(one));
  }
  const goodsIds = invoices.filter((i) => !marked.has(i.id)).map((i) => i.id);
  if (!goodsIds.length) fail('اترك فاتورة بضاعة واحدة على الأقل لتستفيد من التكلفة المشتركة');
  const shared = invoices.filter((i) => marked.has(i.id)).reduce((s, i) => s + fromDb(i.net_exact), 0n);

  const { rows: lines } = await tx.query(
    `select l.item_id, l.item_code, l.item_name, l.qty_milli, l.free_qty_milli, l.factor_milli, l.net,
       (i.kind like '%\\_return' escape '\\') as is_return
     from invoice_lines l join invoices i on i.id = l.invoice_id
     where l.company_id = $1 and l.invoice_id = any($2::int[]) order by l.item_code, l.id`,
    [c.companyId, goodsIds]);
  if (!lines.length) fail('لا توجد بنود بضاعة على فواتير هذه الشحنة');

  const asked = new Map<string, bigint>();
  for (const row of input?.revenue ?? []) {
    optionalId(row?.item_id, 'الصنف');
    asked.set(String(row.item_id), parseAmount(row.amount, 'البيع المرجعي') ?? 0n);
  }
  const items = new Map<string, { item_id: number; item_code: string; item_name: string; measure: bigint; direct: bigint }>();
  for (const l of lines) {
    const key = String(l.item_id);
    const sign = l.is_return ? -1n : 1n;
    const row = items.get(key) ?? { item_id: l.item_id, item_code: l.item_code, item_name: l.item_name, measure: 0n, direct: 0n };
    row.measure += sign * BigInt(mulDiv(Number(l.qty_milli) + Number(l.free_qty_milli), Number(l.factor_milli), 1000));
    row.direct += sign * BigInt(l.net);
    items.set(key, row);
  }
  const keys = [...items.keys()];
  const basis = {
    direct: Object.fromEntries(keys.map((k) => [k, items.get(k)!.direct])),
    measure: Object.fromEntries(keys.map((k) => [k, items.get(k)!.measure])),
    revenue: Object.fromEntries(keys.map((k) => [k, asked.get(k) ?? 0n])),
  };

  const methods = Object.keys(METHOD_LABELS).map((method) => {
    const outcome = methodOutcome(method, basis, shared, input ?? {});
    return {
      id: method, label: METHOD_LABELS[method], planning_only: method === 'turnover',
      reason: outcome.reason,
      shares: outcome.shares ? keys.map((k) => {
        const row = items.get(k)!;
        const share = outcome.shares!.get(k) ?? 0n;
        const landed = row.direct + share;
        return {
          item_id: row.item_id, share: amount(share).value, share_exact: amount(share).exact,
          landed: amount(landed).value, landed_exact: amount(landed).exact,
          unit_cost_exact: row.measure > 0n ? toStr(BigInt(mulDiv(Number(landed), 1000, Number(row.measure)))) : null,
        };
      }) : null,
    };
  });

  return {
    shipment_id: shipment.id, number: shipment.number, status: shipment.status,
    shared: amount(shared).value, shared_exact: amount(shared).exact,
    sources: invoices.map((i) => ({ ...i, role: marked.has(i.id) ? 'shared' : 'goods' })),
    items: keys.map((k) => {
      const row = items.get(k)!;
      return {
        item_id: row.item_id, item_code: row.item_code, item_name: row.item_name,
        measure: qty(Number(row.measure)), direct: amount(row.direct).value, direct_exact: amount(row.direct).exact,
        revenue: amount(asked.get(k) ?? 0n).value,
      };
    }),
    methods,
    accounting_effect: false,
  };
}

export async function deleteCargo(tx: Tx, c: Ctx, id: number) {
  writeCargo(c);
  const current = await one(tx, c, id);
  await tx.query('delete from cargo_shipments where id = $1 and company_id = $2', [id, c.companyId]);
  await audit(tx, c, 'cargo.delete', 'cargo_shipment', id, {
    before: { number: current.number, direction: current.direction, invoice_count: Number(current.invoice_count) },
    after: { accounting_effect: false },
  });
  return { ok: true, accounting_effect: false };
}

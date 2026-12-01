// Read-only stock and roll screens of the fix ledger 2026-10-22 (B12–B16, B18): the roll register and a roll's card,
// roll lengths against the item's stock, a shipment's cost sources and where each share went, the stock valuation,
// and the payment-provider rights a card settlement clears. Nothing here posts, moves a quantity or creates a roll.
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { qtyText, text, roundRatio, QTY } from './purchase-math.ts';
import { cap } from '../core/paging.ts';

const num = (v: unknown) => (v == null || String(v).trim() === '' ? null : Number(v));
const big = (v: unknown) => BigInt(String(v ?? '0'));
const day = (v: unknown) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

// ---------------------------------------------------------------- B12 the roll register and one roll's card

export async function rollRegister(tx: Tx, c: Ctx, q: { q?: string; item_id?: unknown; warehouse_id?: unknown; branch_id?: unknown; status?: string; shipment_id?: unknown } = {}) {
  requireOp(c, 'fabric');
  const text_ = String(q.q ?? '').trim();
  const { rows } = await tx.query(
    `select r.id, r.barcode, r.supplier_roll_no, r.status, r.item_id, i.code as item_code, i.name_ar as item_name, r.shipment_id, s.number as shipment_number,
       r.warehouse_id, w.name as warehouse_name, w.branch_id, r.original_length::text, r.remaining_length::text,
       (select e.roll_id from roll_events e where e.new_roll_id = r.id order by e.id limit 1) as parent_id,
       (select coalesce(sum(x.metres - x.used - x.released), 0) from sales_reservation_rolls x where x.roll_id = r.id and x.metres - x.used - x.released > 0)::text as reserved
     from rolls r join items i on i.id = r.item_id left join shipments s on s.id = r.shipment_id left join warehouses w on w.id = r.warehouse_id
     where r.company_id = $1 and ($2::text = '' or r.barcode ilike '%' || $2 || '%' or r.supplier_roll_no ilike '%' || $2 || '%' or i.code ilike '%' || $2 || '%' or i.name_ar ilike '%' || $2 || '%')
       and ($3::int is null or r.item_id = $3) and ($4::int is null or r.warehouse_id = $4) and ($5::int is null or w.branch_id = $5)
       and ($6::text is null or r.status = $6) and ($7::int is null or r.shipment_id = $7)
     order by r.id desc limit ${cap(500)}`,
    [c.companyId, text_, num(q.item_id), num(q.warehouse_id), num(q.branch_id), q.status?.trim() || null, num(q.shipment_id)]);
  return rows.map(shapeRoll);
}

function shapeRoll(r: any) {
  const owned = big(r.remaining_length), reserved = big(r.reserved);
  const held = r.status === 'quarantine' ? owned : 0n;
  const free = r.status === 'available' && owned > reserved ? owned - reserved : 0n;
  return { ...r, original_length: qtyText(big(r.original_length)), remaining_length: qtyText(owned), reserved: qtyText(reserved), held: qtyText(held), available: qtyText(free) };
}

export async function rollCard(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [r] } = await tx.query(
    `select r.*, r.original_length::text, r.remaining_length::text, i.code as item_code, i.name_ar as item_name, s.number as shipment_number, w.name as warehouse_name, w.branch_id,
       (select e.roll_id from roll_events e where e.new_roll_id = r.id order by e.id limit 1) as parent_id,
       (select coalesce(sum(x.metres - x.used - x.released), 0) from sales_reservation_rolls x where x.roll_id = r.id and x.metres - x.used - x.released > 0)::text as reserved
     from rolls r join items i on i.id = r.item_id left join shipments s on s.id = r.shipment_id left join warehouses w on w.id = r.warehouse_id
     where r.id = $1 and r.company_id = $2`, [id, c.companyId]);
  if (!r) fail('اللفة غير موجودة', 404);
  // each move with the document that made it: a purchasing document, a sales issue, or the roll's own events
  const { rows: moves } = await tx.query(
    `select m.id, m.qty::text, m.reason, m.event_id, e.kind as event_kind,
       coalesce(pd.id, lk.document_id) as pur_document_id, coalesce(pd.kind, lpd.kind) as pur_kind, coalesce(pd.number, lpd.number) as pur_number,
       si.document_id as sal_document_id, sd.kind as sal_kind, sd.number as sal_number, si.source_type
     from roll_moves m left join stock_events e on e.id = m.event_id
     left join pur_documents pd on pd.id = m.document_id
     left join lateral (select k.document_id from pur_document_links k where (k.event_id = m.event_id and m.event_id is not null) or k.roll_id = m.roll_id and m.reason = 'receipt' order by k.document_id limit 1) lk on true
     left join pur_documents lpd on lpd.id = lk.document_id
     left join sales_issue_lines si on si.event_id = m.event_id and m.event_id is not null
     left join sal_documents sd on sd.id = si.document_id
     where m.roll_id = $1 order by m.id`, [id]);
  const { rows: events } = await tx.query(
    `select e.id, e.kind, e.metres::text, e.from_status, e.to_status, e.new_roll_id, e.reason, e.created_at, u.full_name as by_name
     from roll_events e left join users u on u.id = e.created_by where e.roll_id = $1 or e.new_roll_id = $1 order by e.id`, [id]);
  const { rows: reservations } = await tx.query(
    `select x.reservation_id, s.reference, p.name as party_name, x.metres::text, x.used::text, x.released::text
     from sales_reservation_rolls x join sales_reservations s on s.id = x.reservation_id left join parties p on p.id = s.party_id where x.roll_id = $1 order by x.id`, [id]);
  const { rows: children } = await tx.query(`select r.id, r.barcode, r.remaining_length::text, r.status from roll_events e join rolls r on r.id = e.new_roll_id where e.roll_id = $1 order by r.id`, [id]);
  return {
    roll: shapeRoll(r),
    moves: moves.map((m) => ({ ...m, qty: qtyText(big(m.qty)) })),
    events: events.map((e) => ({ ...e, metres: qtyText(big(e.metres)) })),
    reservations: reservations.map((x) => ({ ...x, metres: qtyText(big(x.metres)), used: qtyText(big(x.used)), released: qtyText(big(x.released)) })),
    children: children.map((x) => ({ ...x, remaining_length: qtyText(big(x.remaining_length)) })),
  };
}

// ---------------------------------------------------------------- B13 roll lengths against the item's stock

// Per item and warehouse: each roll's length counted once and split by state (available, held, reserved, free), beside
// the item's own stock for that place. A difference is shown, never closed here (the repair is the manager's).
export async function rollBalances(tx: Tx, c: Ctx, q: { item_id?: unknown; warehouse_id?: unknown; branch_id?: unknown; status?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `with r as (
       select r.item_id, coalesce(r.warehouse_id, 0) as warehouse_id, r.status, r.remaining_length as len,
         (select coalesce(sum(x.metres - x.used - x.released), 0) from sales_reservation_rolls x where x.roll_id = r.id and x.metres - x.used - x.released > 0) as reserved
       from rolls r where r.company_id = $1 and r.remaining_length > 0 and ($5::text is null or r.status = $5)
     ), places as (
       select item_id, warehouse_id from r union select item_id, warehouse_id from stock_places where company_id = $1 and qty <> 0
     )
     select p.item_id, i.code, i.name_ar, p.warehouse_id, coalesce(w.name, 'بالطريق (مملوك)') as warehouse_name, w.branch_id,
       coalesce((select sum(len) from r where r.item_id = p.item_id and r.warehouse_id = p.warehouse_id), 0)::text as rolls,
       coalesce((select sum(len) from r where r.item_id = p.item_id and r.warehouse_id = p.warehouse_id and r.status = 'quarantine'), 0)::text as held,
       coalesce((select sum(least(reserved, len)) from r where r.item_id = p.item_id and r.warehouse_id = p.warehouse_id and r.status = 'available'), 0)::text as reserved,
       coalesce((select count(*) from r where r.item_id = p.item_id and r.warehouse_id = p.warehouse_id), 0)::int as roll_count,
       coalesce((select qty from stock_places sp where sp.company_id = $1 and sp.item_id = p.item_id and sp.warehouse_id = p.warehouse_id), 0)::text as stock
     from places p join items i on i.id = p.item_id left join warehouses w on w.id = p.warehouse_id
     where ($2::int is null or p.item_id = $2) and ($3::int is null or p.warehouse_id = $3) and ($4::int is null or w.branch_id = $4)
     order by i.code, p.warehouse_id`, [c.companyId, num(q.item_id), num(q.warehouse_id), num(q.branch_id), q.status?.trim() || null]);
  const out = rows.map((r) => {
    const rolls = big(r.rolls), held = big(r.held), reserved = big(r.reserved), stock = big(r.stock);
    const free = rolls - held - reserved;
    return { item_id: r.item_id, code: r.code, name: r.name_ar, warehouse_id: r.warehouse_id, warehouse_name: r.warehouse_name, branch_id: r.branch_id, roll_count: r.roll_count,
      rolls: qtyText(rolls), held: qtyText(held), reserved: qtyText(reserved), free: qtyText(free > 0n ? free : 0n), stock: qtyText(stock),
      difference: qtyText(rolls - stock), in_step: rolls === stock };
  });
  return { rows: out, out_of_step: out.filter((r) => !r.in_step).length };
}

// ---------------------------------------------------------------- B14 / B18 a shipment's cost sources and their fate

export async function costSources(tx: Tx, c: Ctx, q: { shipment_id?: unknown }) {
  requireOp(c, 'fabric');
  const shipmentId = num(q.shipment_id);
  if (!shipmentId) fail('اختر الشحنة', 400, { field: 'shipment_id' });
  const { rows: [ship] } = await tx.query('select id, number, name, closed, ownership from shipments where id = $1 and company_id = $2', [shipmentId, c.companyId]);
  if (!ship) fail('الشحنة غير موجودة', 404);
  const { rows: sources } = await tx.query(
    `select s.id, s.kind, s.item_id, i.code as item_code, s.base_amount::text, s.metres::text, s.rolls, d.id as document_id, d.kind as doc_kind, d.number as doc_number,
       d.external_ref, d.currency, d.date, l.line_no, l.description, l.original_net::text as original_net, l.recoverable_ppm::text, e.number as entry_number
     from shipment_sources s join pur_documents d on d.id = s.document_id left join purchasing_document_lines l on l.id = s.line_id
     left join items i on i.id = s.item_id left join journal_entries e on e.id = d.entry_id
     where s.shipment_id = $1 order by s.id`, [shipmentId]);
  const { rows: [ver] } = await tx.query(
    `select id, method, label, plan, created_at from allocation_versions where shipment_id = $1 and status = 'approved' and not planning_only order by id desc limit 1`, [shipmentId]);
  const { rows: caps } = await tx.query(
    `select k.item_id, i.code, i.name_ar, k.metres::text, k.taken_metres::text, k.goods_base::text, k.shared_base::text, k.goods_taken::text, k.shared_taken::text
     from item_caps k join items i on i.id = k.item_id where k.shipment_id = $1 order by i.code`, [shipmentId]);
  // later costs and corrections as the replay placed them: stock, sold, still unreceived, returned
  const { rows: buckets } = await tx.query(
    `select item_id, bucket, sum(amount)::text as amount from source_cost_adjustments where shipment_id = $1 group by item_id, bucket`, [shipmentId]);
  // the shipment's rolls: what of its received metres is still on hand (the rest left by sale, return or loss)
  const { rows: onHand } = await tx.query(
    `select item_id, sum(original_length)::text as received, sum(remaining_length)::text as remaining from rolls where shipment_id = $1 and company_id = $2 group by item_id`, [shipmentId, c.companyId]);
  const items = caps.map((k) => {
    const landed = big(k.goods_base) + big(k.shared_base), received = big(k.goods_taken) + big(k.shared_taken);
    const roll = onHand.find((r) => r.item_id === k.item_id);
    const recM = roll ? big(roll.received) : 0n, remM = roll ? big(roll.remaining) : 0n;
    // by the shipment's own metres: received cost still standing in its rolls and the part that left
    const standing = recM > 0n ? roundRatio(received * remM, recM) : 0n;
    const b = (name: string) => big(buckets.find((x) => x.item_id === k.item_id && x.bucket === name)?.amount);
    return {
      item_id: k.item_id, code: k.code, name: k.name_ar, metres: qtyText(big(k.metres)), received_metres: qtyText(big(k.taken_metres)),
      landed: text(landed), goods: text(big(k.goods_base)), shared: text(big(k.shared_base)), received_cost: text(received), unreceived_cost: text(landed - received),
      on_hand_metres: qtyText(remM), standing_cost: text(standing), left_cost: text(received - standing),
      later: { stock: text(b('stock')), cogs: text(b('cogs')), unreceived: text(b('unreceived')), returned: text(b('return')), damage: text(b('damage')), rounding: text(b('rounding')) },
    };
  });
  const total = (k: 'landed' | 'received_cost' | 'unreceived_cost' | 'standing_cost' | 'left_cost') => text(items.reduce((t, i) => t + big(Math.round(Number(i[k]) * 100)), 0n));
  return {
    shipment: ship,
    sources: sources.map((s) => ({ ...s, base_amount: text(big(s.base_amount)), metres: qtyText(big(s.metres)), date: day(s.date),
      original_net: s.original_net == null ? null : text(big(s.original_net)), recoverable_pct: s.recoverable_ppm == null ? null : (Number(s.recoverable_ppm) / 10_000).toFixed(2) })),
    version: ver ? { id: ver.id, method: ver.method, label: ver.label, pools: ver.plan?.pools ?? null, by_source: ver.plan?.by_source ?? null, manual: ver.plan?.manual ?? null } : null,
    items,
    totals: { sources: text(sources.reduce((t, s) => t + big(s.base_amount), 0n)), landed: total('landed'), received: total('received_cost'), unreceived: total('unreceived_cost'),
      standing: total('standing_cost'), left: total('left_cost') },
    note: 'تقرير قراءة: الحصص من نسخة التوزيع المعتمدة؛ القائم والخارج من أمتار لفات الشحنة نفسها. لا يرحل قيدًا.',
  };
}

// ---------------------------------------------------------------- B15 stock valuation and average cost

export async function stockValuation(tx: Tx, c: Ctx, q: { item_id?: unknown; warehouse_id?: unknown; branch_id?: unknown; date?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select v.item_id, i.code, i.name_ar, v.qty::text, v.value::text, v.pending_qty::text, v.pending_value::text, coalesce(v.transit_value, 0)::text as transit_value
     from item_valuations v join items i on i.id = v.item_id
     where v.company_id = $1 and ($2::int is null or v.item_id = $2) and (v.qty <> 0 or v.value <> 0 or v.pending_qty <> 0) order by i.code`, [c.companyId, num(q.item_id)]);
  const { rows: places } = await tx.query(
    `select sp.item_id, sp.warehouse_id, coalesce(w.name, 'بالطريق (مملوك)') as warehouse_name, w.branch_id, sp.qty::text
     from stock_places sp left join warehouses w on w.id = sp.warehouse_id where sp.company_id = $1 and sp.qty <> 0 order by sp.item_id, sp.warehouse_id`, [c.companyId]);
  const wh = num(q.warehouse_id), br = num(q.branch_id);
  const out: any[] = [];
  for (const r of rows) {
    const qty = big(r.qty), value = big(r.value);
    const mine = places.filter((p) => p.item_id === r.item_id);
    const scoped = mine.filter((p) => (wh == null || p.warehouse_id === wh) && (br == null || p.branch_id === br));
    if ((wh != null || br != null) && !scoped.length) continue;
    // a place's value is its share of the item's value by metres (one average per item), the last place takes the rest
    let left = value, leftQ = qty;
    const split = mine.map((p, k) => {
      const pq = big(p.qty);
      const pv = k === mine.length - 1 ? left : (leftQ !== 0n ? roundRatio(left * pq, leftQ) : 0n);
      left -= pv; leftQ -= pq;
      return { warehouse_id: p.warehouse_id, warehouse_name: p.warehouse_name, branch_id: p.branch_id, qty: qtyText(pq), value: text(pv) };
    }).filter((p) => (wh == null || p.warehouse_id === wh) && (br == null || p.branch_id === br));
    out.push({
      item_id: r.item_id, code: r.code, name: r.name_ar, qty: qtyText(qty), value: text(value),
      // the average shown is value over quantity per metre; the value itself is never recomputed from it
      average: qty > 0n ? text(roundRatio(value * QTY, qty)) : null,
      pending_qty: qtyText(big(r.pending_qty)), pending_value: text(big(r.pending_value)), transit_value: text(big(r.transit_value)), places: split,
    });
  }
  const sum = (k: 'value' | 'pending_value' | 'transit_value') => text(out.reduce((t, r) => t + big(Math.round(Number(r[k]) * 100)), 0n));
  const date = q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : null;
  // the ledger beside it: inventory, owned goods in transit and the shipment clearing account, as of the date
  const { rows: gl } = await tx.query(
    `select d.code, coalesce(sum(l.debit - l.credit), 0)::text as balance from journal_lines l join account_definitions d on d.account_id = l.account_id and d.valid_to is null
     where l.company_id = $1 and d.code in ('11301','11303','11701') and ($2::date is null or l.date <= $2) group by d.code`, [c.companyId, date]);
  const ledger = Object.fromEntries(['11301', '11303', '11701'].map((k) => [k, gl.find((g) => g.code === k)?.balance ?? '0.00']));
  return { rows: out, totals: { value: sum('value'), pending_value: sum('pending_value'), transit_value: sum('transit_value') }, ledger, ledger_date: date,
    note: 'الكمية والقيمة المحفوظتان لكل صنف؛ المتوسط للعرض. المعلق بالسالب والبضاعة بالطريق مستقلان.' };
}

// ---------------------------------------------------------------- B16 payment-provider rights awaiting settlement

export async function providerRights(tx: Tx, c: Ctx, q: { party_id?: unknown; from?: string; to?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select p.id as payment_id, p.method, p.provider_ref, p.amount::text, p.settled::text, d.id as document_id, d.number, d.date, d.party_id, pt.name as party_name, e.number as entry_number,
       d.branch_id, b.name as branch_name
     from sal_payments p join sal_documents d on d.id = p.document_id left join parties pt on pt.id = d.party_id left join journal_entries e on e.id = d.entry_id
       left join branches b on b.id = d.branch_id
     where p.company_id = $1 and p.method in ('mada','card') and p.status = 'confirmed' and p.amount - p.settled - p.reversed > 0
       and ($2::int is null or d.party_id = $2) and ($3::date is null or d.date >= $3) and ($4::date is null or d.date <= $4)
     order by d.date, p.id`, [c.companyId, num(q.party_id), q.from || null, q.to || null]);
  return rows.map((r) => ({ ...r, date: day(r.date), amount: text(big(r.amount)), settled: text(big(r.settled)), open: text(big(r.amount) - big(r.settled)) }));
}

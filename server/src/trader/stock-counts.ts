// Stock count (جرد) and disposal (إتلاف) documents (2026-11-19), the Qoyod «جرد المخزون» / «إتلاف المخزون» flow.
// One document, one warehouse, many items. draft (nothing posts; editable) → «ترحيل» (posted, final) or «إلغاء» (draft only).
//   count:    each line carries the counted metres. At posting the system's metres in that warehouse are read and the
//             difference is booked: shortage → postIssue(kind 'damage') = Dr 52001 loss / Cr inventory at average cost;
//             overage → postCountGain = Dr inventory / Cr «زيادات جرد المخزون» at average cost. Equal lines post nothing.
//   disposal: each line carries the metres to remove (damaged, expired, samples) → postIssue(kind 'damage').
// A posted document is never edited: a wrong count is corrected by a new count.
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { postCountGain, postIssue } from './purchasing.ts';
import { QTY, qty, qtyText } from './purchase-math.ts';
import { cap } from '../core/paging.ts';

export type CountKind = 'count' | 'disposal';
const STATE: Record<string, string> = { draft: 'مسودة', posted: 'مرحّل', cancelled: 'ملغى' };
const KIND: Record<CountKind, string> = { count: 'جرد مخزون', disposal: 'إتلاف مخزون' };

const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);
const money = (h: bigint) => { const neg = h < 0n, a = neg ? -h : h; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };
const kindOf = (k: unknown): CountKind => (k === 'disposal' ? 'disposal' : 'count');

async function nextNumber(tx: Tx, c: Ctx, kind: CountKind) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`, [c.companyId, `stock_${kind}`]);
  return n.n as number;
}

async function warehouseOf(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('اختر المستودع', 400, { code: 'field_invalid', field: 'warehouse_id' });
  const { rows: [w] } = await tx.query('select id, name, branch_id from warehouses where id = $1 and company_id = $2', [n, c.companyId]);
  if (!w) fail('المستودع غير موجود', 404);
  return w;
}

// system metres, average cost (halalas per metre) and names of items at a warehouse
async function facts(tx: Tx, c: Ctx, warehouseId: number, itemIds: number[]) {
  if (!itemIds.length) return new Map<number, { code: string; name: string; system: bigint; average: bigint }>();
  const { rows } = await tx.query(
    `select i.id, i.code, i.name_ar, coalesce(p.qty, 0)::text as qty,
       coalesce(nullif(v.average, 0), v.last_actual, v.estimate, 0)::text as average
     from items i left join stock_places p on p.item_id = i.id and p.company_id = i.company_id and p.warehouse_id = $2
     left join item_valuations v on v.item_id = i.id and v.company_id = i.company_id
     where i.company_id = $1 and i.id = any($3::int[])`, [c.companyId, warehouseId, itemIds]);
  return new Map(rows.map((r) => [r.id as number, { code: r.code, name: r.name_ar, system: BigInt(r.qty), average: BigInt(r.average) }]));
}

function shapeLines(kind: CountKind, raw: unknown) {
  const ls = (Array.isArray(raw) ? raw : []).filter((l: any) => l && l.item_id);
  if (!ls.length) fail('أضف صنفًا واحدًا على الأقل', 400, { code: 'field_invalid', field: 'lines' });
  const seen = new Set<number>();
  return ls.map((l: any, i: number) => {
    const item = Number(l.item_id);
    if (!Number.isInteger(item) || item <= 0) fail(`السطر ${i + 1}: اختر الصنف`, 400, { code: 'field_invalid', field: `lines.${i}.item_id` });
    if (seen.has(item)) fail(`السطر ${i + 1}: الصنف مكرر في المستند`, 400, { code: 'field_invalid', field: `lines.${i}.item_id` });
    seen.add(item);
    const s = String(l.metres ?? '').trim();
    if (!/^\d+(\.\d{1,4})?$/.test(s)) fail(`السطر ${i + 1}: ${kind === 'count' ? 'الكمية المعدودة' : 'الكمية المتلفة'} رقم موجب حتى 4 منازل`, 400, { code: 'field_invalid', field: `lines.${i}.metres` });
    if (kind === 'disposal' && qty(s) <= 0n) fail(`السطر ${i + 1}: الكمية المتلفة أكبر من صفر`, 400, { code: 'field_invalid', field: `lines.${i}.metres` });
    const cost = String(l.unit_cost ?? '').trim();
    if (cost && !/^\d+(\.\d{1,2})?$/.test(cost)) fail(`السطر ${i + 1}: تكلفة المتر رقم موجب حتى منزلتين`, 400, { code: 'field_invalid', field: `lines.${i}.unit_cost` });
    return { item_id: item, metres: qtyText(qty(s)), unit_cost: cost || null, note: String(l.note ?? '').trim().slice(0, 300) || null };
  });
}

// what each line would post now: system metres, difference and its value at the average
function plan(kind: CountKind, lines: any[], f: Awaited<ReturnType<typeof facts>>) {
  return lines.map((l) => {
    const x = f.get(l.item_id);
    const system = x?.system ?? 0n, entered = qty(l.metres);
    const diff = kind === 'count' ? entered - system : -entered;
    const unit = diff > 0n && l.unit_cost ? BigInt(Math.round(Number(l.unit_cost) * 100)) : x?.average ?? 0n;
    const value = (diff < 0n ? -1n : 1n) * ((unit * (diff < 0n ? -diff : diff) + QTY / 2n) / QTY);
    return { ...l, item_code: x?.code, item_name: x?.name, system: qtyText(system), diff: qtyText(diff), average: money(x?.average ?? 0n), value: money(value),
      result: diff === 0n ? 'equal' : diff < 0n ? 'shortage' : 'overage', needs_cost: diff > 0n && unit <= 0n };
  });
}

export async function listCounts(tx: Tx, c: Ctx, q: { kind?: string; status?: string; q?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select s.*, w.name as warehouse_name, u.full_name as created_by_name from stock_counts s join warehouses w on w.id = s.warehouse_id
     left join users u on u.id = s.created_by
     where s.company_id = $1 and ($2::text is null or s.kind = $2) and ($3::text is null or s.status = $3)
       and ($4::text is null or s.number::text = $4 or s.reason ilike '%' || $4 || '%' or s.notes ilike '%' || $4 || '%')
     order by s.id desc limit ${cap(300)}`, [c.companyId, q.kind || null, q.status || null, q.q?.trim() || null]);
  return rows.map((s) => {
    const posted = (s.posted_lines as any[]) ?? [];
    const sum = (k: string) => money(posted.reduce((a, l) => a + BigInt(l[k] ?? '0'), 0n));
    return { id: s.id, kind: s.kind, kind_label: KIND[s.kind as CountKind], number: s.number, date: day(s.date), status: s.status, status_label: STATE[s.status],
      warehouse_name: s.warehouse_name, lines: (s.lines as any[]).length, reason: s.reason, created_by_name: s.created_by_name,
      loss: s.status === 'posted' ? sum('loss_h') : null, gain: s.status === 'posted' ? sum('gain_h') : null };
  });
}

export async function readCount(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [s] } = await tx.query(
    `select s.*, w.name as warehouse_name from stock_counts s join warehouses w on w.id = s.warehouse_id where s.id = $1 and s.company_id = $2`, [id, c.companyId]);
  if (!s) fail('المستند غير موجود', 404);
  const lines = s.lines as any[];
  const kind = s.kind as CountKind;
  const shaped = s.status === 'posted'
    ? (s.posted_lines as any[]).map((l) => ({ ...l, value: money(BigInt(l.gain_h ?? '0') - BigInt(l.loss_h ?? '0')) }))
    : plan(kind, lines, await facts(tx, c, s.warehouse_id, lines.map((l) => l.item_id)));
  const tot = (r: string) => shaped.filter((l: any) => l.result === r).reduce((a: bigint, l: any) => a + BigInt(String(l.value).replace('.', '').replace('-', '')), 0n);
  const why = (ok: boolean, m: string) => (ok ? null : m);
  return {
    count: { id: s.id, kind, kind_label: KIND[kind], number: s.number, date: day(s.date), status: s.status, status_label: STATE[s.status], warehouse_id: s.warehouse_id,
      warehouse_name: s.warehouse_name, reason: s.reason, notes: s.notes, posted_at: s.posted_at },
    lines: shaped,
    totals: { shortage: money(tot('shortage')), overage: money(tot('overage')), net: money(tot('overage') - tot('shortage')),
      shortage_lines: shaped.filter((l: any) => l.result === 'shortage').length, overage_lines: shaped.filter((l: any) => l.result === 'overage').length },
    can: { edit: why(s.status === 'draft', 'المستند مرحّل؛ صحّح بجرد جديد'), post: why(s.status === 'draft', 'رُحّل سابقًا'), cancel: why(s.status === 'draft', 'يلغى المستند وهو مسودة فقط') },
  };
}

export async function saveCount(tx: Tx, c: Ctx, input: any, id?: number) {
  requireOp(c, 'fabric');
  const kind = kindOf(input.kind);
  const date = isDate(input.date ?? '') ? String(input.date) : today();
  const wh = await warehouseOf(tx, c, input.warehouse_id);
  const lines = shapeLines(kind, input.lines);
  const reason = String(input.reason ?? '').trim().slice(0, 300) || null;
  const notes = String(input.notes ?? '').trim().slice(0, 1000) || null;
  let sid = id;
  if (id) {
    const { rows: [s] } = await tx.query('select status, kind from stock_counts where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!s) fail('المستند غير موجود', 404);
    if (s.status !== 'draft') fail('المستند مرحّل؛ لا يعدل', 409, { code: 'business_rule' });
    await tx.query('update stock_counts set date = $2, warehouse_id = $3, lines = $4, reason = $5, notes = $6 where id = $1',
      [id, date, wh.id, JSON.stringify(lines), reason, notes]);
  } else {
    const { rows: [s] } = await tx.query(
      `insert into stock_counts(company_id, kind, number, date, warehouse_id, lines, reason, notes, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [c.companyId, kind, await nextNumber(tx, c, kind), date, wh.id, JSON.stringify(lines), reason, notes, c.userId]);
    sid = s.id;
  }
  await audit(tx, c, id ? 'stock.count.update' : 'stock.count.create', 'stock_count', sid!, { after: { kind, warehouse: wh.id, lines: lines.length } });
  if (input.then === 'post') return postCount(tx, c, sid!);
  return readCount(tx, c, sid!);
}

async function lossOf(tx: Tx, c: Ctx, itemId: number) {
  const { rows: [v] } = await tx.query('select bucket_loss::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  return BigInt(v?.bucket_loss ?? '0');
}

// «ترحيل»: every line posts at once (one transaction); any refusal leaves the whole document a draft
export async function postCount(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [s] } = await tx.query('select * from stock_counts where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!s) fail('المستند غير موجود', 404);
  if (s.status !== 'draft') fail('رُحّل المستند سابقًا', 409, { code: 'business_rule' });
  const kind = s.kind as CountKind, date = day(s.date)!;
  const reason = s.reason || KIND[kind];
  const planned = plan(kind, s.lines as any[], await facts(tx, c, s.warehouse_id, (s.lines as any[]).map((l) => l.item_id)));
  const out: any[] = [];
  for (const [i, l] of planned.entries()) {
    const diff = qty(l.diff);
    const row: any = { item_id: l.item_id, item_code: l.item_code, item_name: l.item_name, metres: l.metres, system: l.system, diff: l.diff, result: l.result,
      loss_h: '0', gain_h: '0', document_id: null, entry_number: null, note: l.note };
    if (diff < 0n) {
      const before = await lossOf(tx, c, l.item_id);
      const r: any = await postIssue(tx, c, { date, item_id: l.item_id, warehouse_id: s.warehouse_id, metres: qtyText(-diff), kind: 'damage' } as any);
      row.loss_h = String((await lossOf(tx, c, l.item_id)) - before);
      row.document_id = r?.id ?? null; row.entry_number = r?.entry_number ?? null;
    } else if (diff > 0n) {
      if (l.needs_cost) fail(`السطر ${i + 1}: الصنف ${l.item_code} بلا متوسط تكلفة؛ أدخل تكلفة المتر للزيادة`, 400, { code: 'field_invalid', field: `lines.${i}.unit_cost` });
      const r: any = await postCountGain(tx, c, { date, item_id: l.item_id, warehouse_id: s.warehouse_id, metres: qtyText(diff), unit_cost: l.unit_cost, reason });
      row.gain_h = String(BigInt(String(r.cost).replace('.', '')));
      row.document_id = r?.id ?? null; row.entry_number = r?.entry_number ?? null;
    }
    out.push(row);
  }
  await tx.query(`update stock_counts set status = 'posted', posted_lines = $2, posted_at = now(), posted_by = $3 where id = $1`, [id, JSON.stringify(out), c.userId]);
  await audit(tx, c, 'stock.count.post', 'stock_count', id, { after: { kind, lines: out.length } });
  return readCount(tx, c, id);
}

export async function cancelCount(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [s] } = await tx.query('select status from stock_counts where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!s) fail('المستند غير موجود', 404);
  if (s.status !== 'draft') fail('يلغى المستند وهو مسودة فقط', 409, { code: 'business_rule' });
  await tx.query(`update stock_counts set status = 'cancelled' where id = $1`, [id]);
  await audit(tx, c, 'stock.count.cancel', 'stock_count', id, {});
  return readCount(tx, c, id);
}

// every active goods item with its metres at a warehouse and its average cost (halalas per metre as money text);
// «تحميل كل أصناف المستودع» takes the rows with metres, the count form reads the average of any item picked
export async function countSheet(tx: Tx, c: Ctx, warehouseId: number) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select i.id as item_id, i.code, i.name_ar, coalesce(p.qty, 0)::text as qty,
       coalesce(nullif(v.average, 0), v.last_actual, v.estimate, 0)::text as average
     from items i left join stock_places p on p.item_id = i.id and p.company_id = i.company_id and p.warehouse_id = $2
     left join item_valuations v on v.item_id = i.id and v.company_id = i.company_id
     where i.company_id = $1 and i.active and coalesce(i.kind, 'fabric') <> 'service' order by i.code`, [c.companyId, warehouseId]);
  return rows.map((r) => ({ item_id: r.item_id, code: r.code, name: r.name_ar, system: qtyText(BigInt(r.qty)), average: money(BigInt(r.average)) }));
}

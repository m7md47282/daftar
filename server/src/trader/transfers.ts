// Stock transfer documents (2026-11-19), the Qoyod flow: one document, many items, one warehouse to another.
// draft (nothing moves) → «إرسال» (the metres leave the source and wait on the road) → «استلام» (they reach the
// destination). «إرسال واستلام» does both in one step. Each step posts through the per-item transfer engine
// (postTransfer: rolls, average cost and the place accounts), and the document keeps what each step posted.
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate, today } from '../core/audit.ts';
import { postTransfer } from './purchasing.ts';
import { QTY, qty, qtyText } from './purchase-math.ts';
import { cap } from '../core/paging.ts';

const STATE: Record<string, string> = { draft: 'مسودة', sent: 'مُرسل — في الطريق', received: 'مُستلم', cancelled: 'ملغى' };

const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);

async function nextNumber(tx: Tx, c: Ctx) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,'stock_transfer',2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`, [c.companyId]);
  return n.n as number;
}

async function warehouseOf(tx: Tx, c: Ctx, id: unknown, label: string) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail(`اختر ${label}`, 400, { code: 'field_invalid' });
  const { rows: [w] } = await tx.query('select id, name, branch_id from warehouses where id = $1 and company_id = $2', [n, c.companyId]);
  if (!w) fail(`${label} غير موجود`, 404);
  return w;
}

// metres on hand of each item at a warehouse (stock_places), as text
async function onHand(tx: Tx, c: Ctx, warehouseId: number, itemIds: number[]) {
  if (!itemIds.length) return new Map<number, bigint>();
  const { rows } = await tx.query('select item_id, qty::text from stock_places where company_id = $1 and warehouse_id = $2 and item_id = any($3::int[])', [c.companyId, warehouseId, itemIds]);
  return new Map(rows.map((r) => [r.item_id as number, BigInt(r.qty)]));
}

function shapeLines(raw: unknown) {
  const ls = (Array.isArray(raw) ? raw : []).filter((l: any) => l && (l.item_id || l.metres));
  if (!ls.length) fail('أضف صنفًا واحدًا على الأقل', 400, { code: 'field_invalid', field: 'lines' });
  const seen = new Set<number>();
  return ls.map((l: any, i: number) => {
    const item = Number(l.item_id);
    if (!Number.isInteger(item) || item <= 0) fail(`السطر ${i + 1}: اختر الصنف`, 400, { code: 'field_invalid', field: `lines.${i}.item_id` });
    if (seen.has(item)) fail(`السطر ${i + 1}: الصنف مكرر في التحويل`, 400, { code: 'field_invalid', field: `lines.${i}.item_id` });
    seen.add(item);
    const s = String(l.metres ?? '').trim();
    if (!/^\d+(\.\d{1,4})?$/.test(s) || qty(s) <= 0n) fail(`السطر ${i + 1}: الكمية بالأمتار أكبر من صفر`, 400, { code: 'field_invalid', field: `lines.${i}.metres` });
    return { item_id: item, metres: qtyText(qty(s)), note: String(l.note ?? '').trim().slice(0, 300) || null };
  });
}

export async function listTransfers(tx: Tx, c: Ctx, q: { status?: string; q?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select t.*, f.name as from_name, w.name as to_name, u.full_name as created_by_name from stock_transfers t
     join warehouses f on f.id = t.from_warehouse_id join warehouses w on w.id = t.to_warehouse_id left join users u on u.id = t.created_by
     where t.company_id = $1 and ($2::text is null or t.status = $2) and ($3::text is null or t.number::text = $3 or t.notes ilike '%' || $3 || '%')
     order by t.id desc limit ${cap(300)}`, [c.companyId, q.status || null, q.q?.trim() || null]);
  return rows.map((t) => ({ id: t.id, number: t.number, date: day(t.date), status: t.status, status_label: STATE[t.status], from_name: t.from_name, to_name: t.to_name,
    lines: (t.lines as any[]).length, metres: qtyText((t.lines as any[]).reduce((s, l) => s + qty(l.metres), 0n)), notes: t.notes, created_by_name: t.created_by_name }));
}

export async function readTransfer(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [t] } = await tx.query(
    `select t.*, f.name as from_name, w.name as to_name from stock_transfers t join warehouses f on f.id = t.from_warehouse_id join warehouses w on w.id = t.to_warehouse_id
     where t.id = $1 and t.company_id = $2`, [id, c.companyId]);
  if (!t) fail('التحويل غير موجود', 404);
  const ids = (t.lines as any[]).map((l) => l.item_id);
  const { rows: items } = ids.length ? await tx.query('select id, code, name_ar from items where id = any($1::int[])', [ids]) : { rows: [] as any[] };
  const from = await onHand(tx, c, t.from_warehouse_id, ids), to = await onHand(tx, c, t.to_warehouse_id, ids);
  const why = (ok: boolean, m: string) => (ok ? null : m);
  return {
    transfer: { id: t.id, number: t.number, date: day(t.date), status: t.status, status_label: STATE[t.status], from_warehouse_id: t.from_warehouse_id, to_warehouse_id: t.to_warehouse_id,
      from_name: t.from_name, to_name: t.to_name, notes: t.notes, sent_date: day(t.sent_date), received_date: day(t.received_date), sent_docs: t.sent_docs, received_docs: t.received_docs },
    lines: (t.lines as any[]).map((l) => { const it = items.find((x) => x.id === l.item_id); return { ...l, item_code: it?.code, item_name: it?.name_ar,
      from_on_hand: qtyText(from.get(l.item_id) ?? 0n), to_on_hand: qtyText(to.get(l.item_id) ?? 0n) }; }),
    can: { edit: why(t.status === 'draft', 'التحويل أُرسل؛ لا يعدل'), send: why(t.status === 'draft', 'أُرسل سابقًا'), receive: why(t.status === 'sent', t.status === 'draft' ? 'أرسل التحويل أولًا' : 'اكتمل الاستلام'),
      cancel: why(t.status === 'draft', 'يلغى التحويل وهو مسودة فقط') },
  };
}

export async function saveTransfer(tx: Tx, c: Ctx, input: any, id?: number) {
  requireOp(c, 'fabric');
  const date = isDate(input.date ?? '') ? String(input.date) : today();
  const from = await warehouseOf(tx, c, input.from_warehouse_id, 'المستودع المصدر'), to = await warehouseOf(tx, c, input.to_warehouse_id, 'المستودع الوجهة');
  if (from.id === to.id) fail('اختر مستودعين مختلفين', 400, { code: 'field_invalid', field: 'to_warehouse_id' });
  const lines = shapeLines(input.lines);
  const notes = String(input.notes ?? '').trim().slice(0, 1000) || null;
  let tid = id;
  if (id) {
    const { rows: [t] } = await tx.query('select status from stock_transfers where id = $1 and company_id = $2 for update', [id, c.companyId]);
    if (!t) fail('التحويل غير موجود', 404);
    if (t.status !== 'draft') fail('التحويل أُرسل؛ لا يعدل', 409, { code: 'business_rule' });
    await tx.query('update stock_transfers set date = $2, from_warehouse_id = $3, to_warehouse_id = $4, lines = $5, notes = $6 where id = $1',
      [id, date, from.id, to.id, JSON.stringify(lines), notes]);
  } else {
    const { rows: [t] } = await tx.query(
      `insert into stock_transfers(company_id, number, date, from_warehouse_id, to_warehouse_id, lines, notes, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [c.companyId, await nextNumber(tx, c), date, from.id, to.id, JSON.stringify(lines), notes, c.userId]);
    tid = t.id;
  }
  await audit(tx, c, id ? 'stock.transfer.update' : 'stock.transfer.create', 'stock_transfer', tid!, { after: { from: from.id, to: to.id, lines: lines.length } });
  if (input.then === 'send' || input.then === 'send_receive') await sendTransfer(tx, c, tid!, { date, receive: input.then === 'send_receive' });
  return readTransfer(tx, c, tid!);
}

// «إرسال»: every line leaves the source for the road; refused line by line when the source lacks the metres
export async function sendTransfer(tx: Tx, c: Ctx, id: number, input: { date?: string; receive?: boolean } = {}) {
  requireOp(c, 'fabric');
  const { rows: [t] } = await tx.query('select * from stock_transfers where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!t) fail('التحويل غير موجود', 404);
  if (t.status !== 'draft') fail('أُرسل التحويل سابقًا', 409, { code: 'business_rule' });
  const date = isDate(input.date ?? '') ? String(input.date) : day(t.date)!;
  const have = await onHand(tx, c, t.from_warehouse_id, (t.lines as any[]).map((l) => l.item_id));
  for (const [i, l] of (t.lines as any[]).entries()) {
    const h = have.get(l.item_id) ?? 0n;
    if (qty(l.metres) > h) fail(`السطر ${i + 1}: المتاح في المستودع المصدر ${qtyText(h)} م فقط`, 409, { code: 'insufficient_remaining', field: `lines.${i}.metres` });
  }
  const docs: any[] = [];
  for (const l of t.lines as any[]) {
    const r: any = await postTransfer(tx, c, { date, item_id: l.item_id, warehouse_id: t.from_warehouse_id, metres: l.metres, action: 'send' } as any);
    docs.push({ item_id: l.item_id, id: r?.id ?? null, number: r?.number ?? null, entry_number: r?.entry_number ?? null });
  }
  await tx.query(`update stock_transfers set status = 'sent', sent_date = $2, sent_by = $3, sent_docs = $4 where id = $1`, [id, date, c.userId, JSON.stringify(docs)]);
  await audit(tx, c, 'stock.transfer.send', 'stock_transfer', id, { after: { date, lines: docs.length } });
  if (input.receive) return receiveTransfer(tx, c, id, { date });
  return readTransfer(tx, c, id);
}

// «استلام»: the sent metres arrive at the destination
export async function receiveTransfer(tx: Tx, c: Ctx, id: number, input: { date?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows: [t] } = await tx.query('select * from stock_transfers where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!t) fail('التحويل غير موجود', 404);
  if (t.status !== 'sent') fail(t.status === 'draft' ? 'أرسل التحويل أولًا' : 'استُلم التحويل سابقًا', 409, { code: 'business_rule' });
  const date = isDate(input.date ?? '') ? String(input.date) : today();
  if (date < day(t.sent_date)!) fail('تاريخ الاستلام لا يسبق تاريخ الإرسال', 400, { code: 'field_invalid', field: 'date' });
  const docs: any[] = [];
  for (const l of t.lines as any[]) {
    const r: any = await postTransfer(tx, c, { date, item_id: l.item_id, warehouse_id: t.to_warehouse_id, metres: l.metres, action: 'receive' } as any);
    docs.push({ item_id: l.item_id, id: r?.id ?? null, number: r?.number ?? null, entry_number: r?.entry_number ?? null });
  }
  await tx.query(`update stock_transfers set status = 'received', received_date = $2, received_by = $3, received_docs = $4 where id = $1`, [id, date, c.userId, JSON.stringify(docs)]);
  await audit(tx, c, 'stock.transfer.receive', 'stock_transfer', id, { after: { date, lines: docs.length } });
  return readTransfer(tx, c, id);
}

export async function cancelTransfer(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [t] } = await tx.query('select status from stock_transfers where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!t) fail('التحويل غير موجود', 404);
  if (t.status !== 'draft') fail('يلغى التحويل وهو مسودة فقط', 409, { code: 'business_rule' });
  await tx.query(`update stock_transfers set status = 'cancelled' where id = $1`, [id]);
  await audit(tx, c, 'stock.transfer.cancel', 'stock_transfer', id, {});
  return readTransfer(tx, c, id);
}

// the stock of items at a warehouse, for the transfer form's lines
export async function warehouseStock(tx: Tx, c: Ctx, warehouseId: number) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select p.item_id, p.qty::text, i.code, i.name_ar from stock_places p join items i on i.id = p.item_id where p.company_id = $1 and p.warehouse_id = $2 and p.qty > 0 order by i.code`,
    [c.companyId, warehouseId]);
  return rows.map((r) => ({ item_id: r.item_id, code: r.code, name: r.name_ar, metres: qtyText(BigInt(r.qty)) }));
}
void QTY;

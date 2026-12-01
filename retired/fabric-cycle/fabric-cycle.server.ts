// Fabric purchase and sales documents. Measurement is the shared math.
// Every amount is posted through the existing journal. The simple invoice path is unchanged.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate } from '../core/audit.ts';
import { postOwnedEntry } from '../core/journal.ts';
import { createAccount } from '../core/accounts.ts';
import { resolveBranch } from './invoices.ts';
import { partyControl, postingCode } from './control.ts';
import {
  ability, financial, manual, money, physical, text, turnoverPlan, uniformMargin,
} from './purchase-math.ts';
import {
  applyExit, billUnbilled, coverReceipt, customerAdvance, directSale, exitCost,
  invoiceAfterControl, invoiceBeforeControl, recognizeControl, type ItemCost,
} from './sales-math.ts';

type Line = { account_id: number; debit?: string; credit?: string; party_id?: number | null };
type Snap = {
  item_id: number; qty: string; value: string; average: string; last_actual: string | null;
  pending_qty: string; pending_value: string; estimate: string | null; version: number;
};

const amt = (value: unknown, label: string) => {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(`${label}: مبلغ أو كمية منزلتين عشريتين`);
  return money(s);
};
const asText = (n: bigint | null) => (n == null ? null : text(n));
const math = <T>(fn: () => T): T => {
  try { return fn(); }
  catch (e) { return fail(e instanceof Error ? e.message : 'تعذر حساب الحركة'); }
};

async function byCode(tx: Tx, c: Ctx, code: string) {
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`,
    [c.companyId, code]);
  if (!r) fail(`الحساب ${code} غير موجود كحساب ترحيل في دليل هذه الشركة`);
  return r.id as number;
}

// The default chart ships these result and receivable roles under their own codes; older charts get the account created on first use.
async function adopt(tx: Tx, c: Ctx, code: string, otherwise: () => Promise<number>) {
  return (await postingCode(tx, c, code)) ?? otherwise();
}

async function ensureCode(tx: Tx, c: Ctx, code: string, name: string, near: string, nature: 'debit' | 'credit', closing: 'temporary' | 'permanent') {
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null`,
    [c.companyId, code]);
  if (r) {
    const { rows: [leaf] } = await tx.query('select is_group from accounts where id = $1', [r.id]);
    if (leaf.is_group) fail(`الرمز ${code} حساب تجميعي ولا يقبل الترحيل`);
    return r.id as number;
  }
  if (!isManager(c)) fail(`أضف الحساب ${code} «${name}» من دليل الحسابات قبل هذا الترحيل`);
  const { rows: [parent] } = await tx.query(
    `select a.parent_id from accounts a
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2`, [c.companyId, near]);
  if (!parent?.parent_id) fail(`لا يوجد أب للحساب ${near} لإنشاء ${code}`);
  const { rows: [co] } = await tx.query('select chart_start_date from companies where id = $1', [c.companyId]);
  const created = await createAccount(tx, c, {
    parent_id: parent.parent_id, code, name, is_group: false, nature, closing, start_date: co.chart_start_date,
  });
  return created.id as number;
}

async function itemOf(tx: Tx, c: Ctx, input: { item_id?: number; item_code?: string }) {
  const { rows: [item] } = input.item_id
    ? await tx.query('select id, code, name_ar from items where id = $1 and company_id = $2 and active', [input.item_id, c.companyId])
    : await tx.query('select id, code, name_ar from items where code = $1 and company_id = $2 and active', [String(input.item_code ?? '').trim(), c.companyId]);
  if (!item) fail('الصنف غير موجود أو موقوف');
  return item as { id: number; code: string; name_ar: string };
}

async function loadVal(tx: Tx, companyId: number, itemId: number): Promise<Snap> {
  await tx.query('insert into item_valuations(company_id, item_id) values ($1,$2) on conflict do nothing', [companyId, itemId]);
  const { rows: [r] } = await tx.query(
    `select item_id, qty::text, value::text, average::text, last_actual::text, pending_qty::text, pending_value::text, estimate::text, version
     from item_valuations where company_id = $1 and item_id = $2 for update`, [companyId, itemId]);
  return r;
}

function stateOf(row: Snap): ItemCost {
  return {
    quantity: BigInt(row.qty), value: BigInt(row.value), average: BigInt(row.average),
    lastActual: row.last_actual == null ? null : BigInt(row.last_actual),
    pendingQty: BigInt(row.pending_qty), pendingValue: BigInt(row.pending_value),
  };
}

async function saveVal(tx: Tx, companyId: number, itemId: number, state: ItemCost) {
  await tx.query(
    `update item_valuations set qty = $3::bigint, value = $4::bigint, average = $5::bigint, last_actual = $6::bigint,
       pending_qty = $7::bigint, pending_value = $8::bigint
     where company_id = $1 and item_id = $2`,
    [companyId, itemId, state.quantity.toString(), state.value.toString(), state.average.toString(),
      state.lastActual == null ? null : state.lastActual.toString(), state.pendingQty.toString(), state.pendingValue.toString()]);
}

const kept = (...rows: (Line | null)[]) => rows.filter((l): l is Line => !!l);

function side(account_id: number, debit: bigint, credit: bigint, party_id?: number | null): Line | null {
  if (debit === 0n && credit === 0n) return null;
  if (debit < 0n || credit < 0n) fail('طرف القيد خرج سالبًا');
  const line: Line = { account_id };
  if (debit > 0n) line.debit = text(debit);
  if (credit > 0n) line.credit = text(credit);
  if (party_id) line.party_id = party_id;
  return line;
}

async function nextNumber(tx: Tx, c: Ctx, kind: string) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`,
    [c.companyId, `fab_${kind}`]);
  return n.n as number;
}

async function replay(tx: Tx, c: Ctx, requestId: string | null) {
  if (!requestId) return null;
  const { rows: [d] } = await tx.query('select * from fabric_documents where company_id = $1 and request_id = $2', [c.companyId, requestId]);
  return d ?? null;
}

async function postDoc(tx: Tx, c: Ctx, doc: {
  kind: string; date: string; branchId: number; partyId: number | null; requestId: string | null;
  description: string; lines: Line[]; payload: Record<string, unknown>; reversesId?: number;
}) {
  const number = await nextNumber(tx, c, doc.kind);
  const entry = await postOwnedEntry(tx, c, {
    date: doc.date, description: doc.description, purpose: 'normal', branch_id: doc.branchId,
    request_id: doc.requestId ? `fab:${doc.requestId}` : undefined,
    reference: `${doc.kind}:${number}`,
    lines: doc.lines.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
  }, { origin: 'invoice' });
  const { rows: [saved] } = await tx.query(
    `insert into fabric_documents(company_id, kind, number, date, branch_id, party_id, entry_id, reverses_id, request_id, payload, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id, kind, number, entry_id`,
    [c.companyId, doc.kind, number, doc.date, doc.branchId, doc.partyId, entry.id, doc.reversesId ?? null,
      doc.requestId, JSON.stringify({ ...doc.payload, journal: doc.lines }), c.userId]);
  await audit(tx, c, `fabric.${doc.kind}`, 'fabric_document', saved.id, { after: { number, entry_id: entry.id } });
  return { ...saved, entry_number: entry.number };
}

async function party(tx: Tx, c: Ctx, id: unknown, kind: 'supplier' | 'customer') {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail(kind === 'supplier' ? 'حدد المورد' : 'حدد العميل');
  const { rows } = await tx.query('select id from parties where id = $1 and company_id = $2 and kind = $3', [n, c.companyId, kind]);
  if (!rows.length) fail(kind === 'supplier' ? 'المورد غير موجود' : 'العميل غير موجود');
  return n;
}

function dated(input: { date?: string }) {
  if (!isDate(input.date ?? '')) fail('التاريخ المحاسبي غير صالح');
  return input.date as string;
}

export function previewAllocation(c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const method = String(input.method ?? '');
  const lines = Array.isArray(input.lines) ? input.lines : [];
  if (!lines.length) fail('أدخل بنود التوزيع');
  const shared = amt(input.shared ?? '0', 'التكلفة المشتركة');
  const direct: Record<string, bigint> = {};
  const metres: Record<string, bigint> = {};
  const rolls: Record<string, bigint> = {};
  const revenue: Record<string, bigint> = {};
  for (const line of lines) {
    const key = String(line.key ?? '').trim();
    if (!key) fail('لكل بند مفتاح');
    direct[key] = amt(line.direct ?? '0', key);
    metres[key] = amt(line.metres ?? '0', `أمتار ${key}`);
    rolls[key] = amt(line.rolls ?? '0', `لفات ${key}`);
    revenue[key] = amt(line.revenue ?? '0', `بيع ${key}`);
  }
  const shares = math(() => {
    if (shared === 0n) return new Map(Object.keys(direct).map((k) => [k, 0n]));
    if (method === 'financial') return financial(direct, shared);
    if (method === 'metres') return physical(metres, shared);
    if (method === 'rolls') return physical(rolls, shared);
    if (method === 'ability') return ability(revenue, direct, shared);
    if (method === 'margin') return uniformMargin(revenue, direct, shared);
    if (method === 'manual') {
      const chosen: Record<string, bigint> = {};
      for (const key of Object.keys(direct)) chosen[key] = amt(input.manual?.[key] ?? '0', `حصة ${key}`);
      return manual(chosen, shared);
    }
    if (method === 'turnover') {
      const plan = turnoverPlan({
        shared, clearanceQty: amt(input.clearance_qty ?? '0', 'كمية التصريف'),
        buy: amt(input.buy ?? '0', 'سعر الشراء'), clearPrice: amt(input.clear_price ?? '0', 'سعر التصريف'),
        regularValue: revenue,
      });
      return { plan, shares: plan.shares };
    }
    return fail('طريقة التوزيع غير معروفة');
  });
  if (method === 'turnover' && shares && 'plan' in shares) {
    const plan = shares as { plan: { shortage: bigint; coverage: bigint; actual: bigint }; shares: Map<string, bigint> };
    return {
      method, shared: text(shared), shortage: text(plan.plan.shortage), coverage: text(plan.plan.coverage), actual: text(plan.plan.actual),
      shares: [...plan.shares].map(([key, amount]) => ({ key, amount: text(amount) })),
      note: 'النقص التخطيطي لا يضاف إلى تكلفة المخزون',
    };
  }
  const map = shares as Map<string, bigint>;
  return { method, shared: text(shared), shares: [...map].map(([key, amount]) => ({ key, amount: text(amount) })) };
}

export async function setEstimate(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const item = await itemOf(tx, c, input);
  const row = await loadVal(tx, c.companyId, item.id);
  const version = Number(input.version ?? 0);
  if (version !== row.version) fail('تغيّرت بطاقة الصنف — أعد التحميل');
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('سبب تعديل التكلفة التقديرية مطلوب');
  const estimate = amt(input.estimate, 'التكلفة التقديرية للمتر');
  if (estimate <= 0n) fail('أكمل التكلفة التقديرية للمتر في بطاقة الصنف');
  await tx.query('update item_valuations set estimate = $3::bigint, version = version + 1 where company_id = $1 and item_id = $2',
    [c.companyId, item.id, estimate.toString()]);
  await audit(tx, c, 'fabric.estimate', 'item', item.id, {
    reason, before: { estimate: row.estimate, version: row.version }, after: { estimate: text(estimate), version: row.version + 1 },
  });
  return { item_id: item.id, estimate: text(estimate), version: row.version + 1, average: asText(BigInt(row.average)) };
}

export async function postShipment(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const again = await replay(tx, c, requestId);
  if (again) return again;
  const supplierId = await party(tx, c, input.party_id, 'supplier');
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  if (!linesIn.length) fail('أدخل بنود الشحنة');
  let goods = 0n;
  const stored = [];
  for (const line of linesIn) {
    const item = await itemOf(tx, c, line);
    const amount = amt(line.amount, item.name_ar);
    const metres = amt(line.metres ?? '0', `أمتار ${item.name_ar}`);
    goods += amount;
    stored.push({ item_id: item.id, code: item.code, metres: text(metres), amount: text(amount) });
  }
  const shared = amt(input.shared ?? '0', 'التكلفة المشتركة');
  const vat = amt(input.vat ?? '0', 'ضريبة المدخلات');
  const clearing = await byCode(tx, c, '11701');
  const suppliers = await partyControl(tx, c, supplierId);
  const inputVat = vat > 0n ? await byCode(tx, c, '11501') : 0;
  const journal = [
    side(clearing, goods + shared, 0n),
    vat > 0n ? side(inputVat, vat, 0n) : null,
    side(suppliers, 0n, goods + shared + vat, supplierId),
  ].filter((l): l is Line => !!l);
  return postDoc(tx, c, {
    kind: 'shipment', date, branchId, partyId: supplierId, requestId,
    description: 'فاتورة شحنة — تكلفة قيد التوزيع', lines: journal,
    payload: { lines: stored, shared: text(shared), vat: text(vat), note: 'لم تدخل الكمية في المتوسط' },
  });
}

export async function postReceipt(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const again = await replay(tx, c, requestId);
  if (again) return again;
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  if (!linesIn.length) fail('أدخل بنود الاستلام');
  const inventory = await byCode(tx, c, '11301');
  const clearing = await byCode(tx, c, '11701');
  const cogs = await byCode(tx, c, '51001');
  let invDebit = 0n, clearCredit = 0n, cogsDebit = 0n, pendingCredit = 0n, rounding = 0n, needPending = false, needRound = false;
  const before: Snap[] = [], after: Snap[] = [];
  for (const line of [...linesIn].sort((a, b) => Number(a.item_id ?? 0) - Number(b.item_id ?? 0))) {
    const item = await itemOf(tx, c, line);
    const row = await loadVal(tx, c.companyId, item.id);
    const qty = amt(line.metres, `أمتار ${item.name_ar}`);
    const cost = amt(line.cost, `تكلفة ${item.name_ar}`);
    const covered = math(() => coverReceipt(stateOf(row), qty, cost));
    const delta = covered.state.value - stateOf(row).value;
    invDebit += delta;
    clearCredit += cost;
    cogsDebit += covered.actualCogs;
    pendingCredit += covered.estimateReleased;
    rounding += covered.rounding;
    if (covered.estimateReleased > 0n || covered.actualCogs > 0n) needPending = true;
    if (covered.rounding !== 0n) needRound = true;
    await saveVal(tx, c.companyId, item.id, covered.state);
    before.push(row);
    after.push(await loadVal(tx, c.companyId, item.id));
  }
  const pending = needPending ? await adopt(tx, c, '51004', () => ensureCode(tx, c, '51092', 'تكلفة مباع تقديرية معلقة', '51001', 'debit', 'temporary')) : 0;
  const roundAcc = needRound ? await adopt(tx, c, '51005', () => ensureCode(tx, c, '51091', 'فروق تقريب تكلفة المخزون', '51001', 'debit', 'temporary')) : 0;
  const journal = [
    side(inventory, invDebit > 0n ? invDebit : 0n, invDebit < 0n ? -invDebit : 0n),
    side(cogs, cogsDebit, 0n),
    side(clearing, 0n, clearCredit),
    pendingCredit > 0n ? side(pending, 0n, pendingCredit) : null,
    rounding > 0n ? side(roundAcc, rounding, 0n) : null,
    rounding < 0n ? side(roundAcc, 0n, -rounding) : null,
  ].filter((l): l is Line => !!l);
  return postDoc(tx, c, {
    kind: 'receipt', date, branchId, partyId: null, requestId,
    description: 'استلام مالي للمخزون من حساب الشحنة', lines: journal,
    payload: { before, after },
  });
}

export async function postSale(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const again = await replay(tx, c, requestId);
  if (again) return again;
  const mode = String(input.mode ?? '');
  const customerId = mode === 'recognize' ? null : await party(tx, c, input.party_id, 'customer');
  const net = amt(input.net ?? '0', 'الصافي');
  const vat = amt(input.vat ?? '0', 'ضريبة المخرجات');
  const customers = customerId ? await partyControl(tx, c, customerId) : 0;
  const sales = await byCode(tx, c, '41001');
  const outputVat = await byCode(tx, c, '21401');
  const inventory = await byCode(tx, c, '11301');
  const cogsAcc = await byCode(tx, c, '51001');

  if (mode === 'bill') {
    const source = Number(input.source_id);
    const open = await lockOpen(tx, c, source);
    if (Number(open.party_id) !== customerId) fail('الفاتورة تأخذ العميل من مستند السيطرة');
    const gross = net + vat;
    if (gross <= 0n || gross > BigInt(open.remaining_gross)) fail('مبلغ الفوترة يتجاوز الإيراد غير المفوتر');
    const moved = billUnbilled(gross);
    const unbilled = await adopt(tx, c, '11202', () => ensureCode(tx, c, '11211', 'إيراد مسيطر عليه لم يفوتر', '11201', 'debit', 'permanent'));
    await tx.query('update fabric_open set remaining_gross = remaining_gross - $2::bigint where document_id = $1', [source, gross.toString()]);
    return postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: customerId, requestId,
      description: 'فوترة إيراد مسيطر عليه', lines: [side(customers, moved.customer, 0n, customerId)!, side(unbilled, 0n, moved.unbilled)!],
      payload: { mode, source_id: source },
    });
  }

  const item = await itemOf(tx, c, input);
  const metres = amt(input.metres, 'الأمتار');
  const row = await loadVal(tx, c.companyId, item.id);
  const card = row.estimate == null || BigInt(row.estimate) <= 0n ? null : BigInt(row.estimate);

  if (mode === 'before') {
    const bill = invoiceBeforeControl(net, vat);
    const deferred = await ensureCode(tx, c, '21311', 'مبيعات مفوترة لم تنتقل سيطرتها', '21301', 'credit', 'permanent');
    const saved = await postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: customerId, requestId,
      description: 'فاتورة قبل انتقال السيطرة',
      lines: kept(side(customers, bill.customer, 0n, customerId), side(deferred, 0n, bill.deferred), side(outputVat, 0n, bill.vat)),
      payload: { mode, item_id: item.id, metres: text(metres), net: text(net) },
    });
    await tx.query(
      `insert into fabric_open(document_id, company_id, item_id, remaining_net, remaining_gross, remaining_metres)
       values ($1,$2,$3,$4::bigint,0,$5::bigint)`,
      [saved.id, c.companyId, item.id, net.toString(), metres.toString()]);
    return saved;
  }

  if (mode === 'recognize') {
    const source = Number(input.source_id);
    const open = await lockOpen(tx, c, source);
    if (net <= 0n || net > BigInt(open.remaining_net) || metres > BigInt(open.remaining_metres)) fail('جزء السيطرة يتجاوز المتبقي من الفاتورة');
    const cost = await costLines(tx, c, item.id, metres, card, inventory, cogsAcc);
    const recognized = recognizeControl(net);
    const deferred = await ensureCode(tx, c, '21311', 'مبيعات مفوترة لم تنتقل سيطرتها', '21301', 'credit', 'permanent');
    await tx.query(
      'update fabric_open set remaining_net = remaining_net - $2::bigint, remaining_metres = remaining_metres - $3::bigint where document_id = $1',
      [source, net.toString(), metres.toString()]);
    return postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: open.party_id, requestId,
      description: 'انتقال سيطرة لجزء مفوتر',
      lines: kept(side(deferred, recognized.deferred, 0n), side(sales, 0n, recognized.sales), ...cost.lines),
      payload: { mode, source_id: source, before: cost.before, after: cost.after },
    });
  }

  const cost = await costLines(tx, c, item.id, metres, card, inventory, cogsAcc);
  if (mode === 'direct') {
    const bill = directSale(net, vat);
    return postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: customerId, requestId,
      description: 'بيع مع انتقال السيطرة',
      lines: kept(side(customers, bill.customer, 0n, customerId), side(sales, 0n, bill.sales), side(outputVat, 0n, bill.vat), ...cost.lines),
      payload: { mode, before: cost.before, after: cost.after },
    });
  }
  if (mode === 'after') {
    const bill = invoiceAfterControl(net, vat);
    const unbilled = await adopt(tx, c, '11202', () => ensureCode(tx, c, '11211', 'إيراد مسيطر عليه لم يفوتر', '11201', 'debit', 'permanent'));
    const saved = await postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: customerId, requestId,
      description: 'سيطرة قبل الفوترة',
      lines: kept(side(unbilled, bill.unbilled, 0n), side(sales, 0n, bill.sales), side(outputVat, 0n, bill.vat), ...cost.lines),
      payload: { mode, gross: text(bill.unbilled), before: cost.before, after: cost.after },
    });
    await tx.query(
      `insert into fabric_open(document_id, company_id, item_id, remaining_net, remaining_gross, remaining_metres)
       values ($1,$2,$3,0,$4::bigint,0)`,
      [saved.id, c.companyId, item.id, bill.unbilled.toString()]);
    return saved;
  }
  return fail('نوع البيع غير معروف');
}

async function lockOpen(tx: Tx, c: Ctx, id: number) {
  const { rows: [open] } = await tx.query(
    `select o.*, d.party_id from fabric_open o join fabric_documents d on d.id = o.document_id
     where o.document_id = $1 and o.company_id = $2 for update`, [id, c.companyId]);
  if (!open) fail('لا يوجد متبقٍ على هذا المستند');
  return open;
}

async function costLines(tx: Tx, c: Ctx, itemId: number, metres: bigint, card: bigint | null, inventory: number, cogsAcc: number) {
  const before = await loadVal(tx, c.companyId, itemId);
  const exit = math(() => exitCost(stateOf(before), metres, card));
  const next = math(() => applyExit(stateOf(before), metres, card));
  await saveVal(tx, c.companyId, itemId, next);
  const pending = exit.uncoveredCost > 0n
    ? await adopt(tx, c, '51004', () => ensureCode(tx, c, '51092', 'تكلفة مباع تقديرية معلقة', '51001', 'debit', 'temporary')) : 0;
  const lines = [
    side(cogsAcc, exit.coveredCost, 0n),
    exit.uncoveredCost > 0n ? side(pending, exit.uncoveredCost, 0n) : null,
    side(inventory, 0n, exit.coveredCost + exit.uncoveredCost),
  ].filter((l): l is Line => !!l);
  return { lines, before, after: await loadVal(tx, c.companyId, itemId), source: exit.source };
}

export async function postAdvance(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const again = await replay(tx, c, requestId);
  if (again) return again;
  const customerId = await party(tx, c, input.party_id, 'customer');
  const gross = amt(input.gross, 'الدفعة');
  const vat = amt(input.vat ?? '0', 'ضريبة الدفعة');
  if (vat > gross) fail('ضريبة الدفعة أكبر من الدفعة');
  const split = customerAdvance(gross, vat);
  const cash = await cashAccount(tx, c, input.cash_account_id);
  const advance = await byCode(tx, c, '21301');
  const outputVat = vat > 0n ? await byCode(tx, c, '21401') : 0;
  return postDoc(tx, c, {
    kind: 'advance', date, branchId, partyId: customerId, requestId,
    description: 'دفعة مقدمة من عميل',
    lines: [side(cash, split.bank, 0n)!, side(advance, 0n, split.advance, customerId)!, vat > 0n ? side(outputVat, 0n, split.vat)! : null].filter((l): l is Line => !!l),
    payload: { gross: text(gross), vat: text(vat), net: text(split.advance) },
  });
}

export async function postCollect(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const again = await replay(tx, c, requestId);
  if (again) return again;
  const customerId = await party(tx, c, input.party_id, 'customer');
  const amount = amt(input.amount, 'المحصل');
  if (amount <= 0n) fail('المحصل موجب');
  const cash = await cashAccount(tx, c, input.cash_account_id);
  const customers = await partyControl(tx, c, customerId);
  return postDoc(tx, c, {
    kind: 'collection', date, branchId, partyId: customerId, requestId,
    description: 'تحصيل عميل دون إعادة ترحيل البيع',
    lines: [side(cash, amount, 0n)!, side(customers, 0n, amount, customerId)!],
    payload: { amount: text(amount) },
  });
}

async function cashAccount(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد حساب الصندوق أو البنك');
  const { rows } = await tx.query('select id from accounts where id = $1 and company_id = $2 and deleted_at is null and not is_group', [n, c.companyId]);
  if (!rows.length) fail('حساب الصندوق أو البنك غير موجود');
  return n;
}

export async function reverseFabric(tx: Tx, c: Ctx, id: number, input: any) {
  requireOp(c, 'fabric');
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('سبب العكس مطلوب');
  const date = dated(input);
  const { rows: [doc] } = await tx.query('select * from fabric_documents where id = $1 and company_id = $2', [id, c.companyId]);
  if (!doc) fail('المستند غير موجود', 404);
  if (doc.kind === 'reversal') fail('مستند العكس لا يُعكس من هنا');
  const { rows: existing } = await tx.query('select id from fabric_documents where company_id = $1 and reverses_id = $2', [c.companyId, id]);
  if (existing.length) fail('المستند معكوس مسبقًا');
  const { rows: [open] } = await tx.query('select * from fabric_open where document_id = $1', [id]);
  if (open) {
    const originalNet = doc.payload?.net ? amt(doc.payload.net, 'الصافي') : 0n;
    const originalMetres = doc.payload?.metres ? amt(doc.payload.metres, 'الأمتار') : 0n;
    const originalGross = doc.payload?.gross ? amt(doc.payload.gross, 'الإجمالي') : 0n;
    if (doc.payload?.mode === 'before' && (BigInt(open.remaining_net) !== originalNet || BigInt(open.remaining_metres) !== originalMetres))
      fail('لا يُعكس فاتورة انتقلت سيطرة جزء منها');
    if (doc.payload?.mode === 'after' && BigInt(open.remaining_gross) !== originalGross)
      fail('لا يُعكس سيطرة فُوتر جزء منها');
  }
  const snaps: Snap[] = doc.payload?.after ?? [];
  const befores: Snap[] = doc.payload?.before ?? [];
  for (const after of snaps) {
    const now = await loadVal(tx, c.companyId, after.item_id);
    if (now.qty !== after.qty || now.value !== after.value || now.pending_qty !== after.pending_qty || now.pending_value !== after.pending_value)
      fail('تغيرت تكلفة الصنف بعد هذا المستند، فالعكس يرفض حتى لا يترك رصيدًا بلا مصدر');
    const prev = befores.find((b) => b.item_id === after.item_id);
    if (!prev) fail('لقطة التكلفة قبل المستند غير محفوظة');
    await saveVal(tx, c.companyId, after.item_id, stateOf(prev));
  }
  const flipped = (doc.payload?.journal ?? []).map((l: Line) => side(l.account_id, l.credit ? money(l.credit) : 0n, l.debit ? money(l.debit) : 0n, l.party_id)!);
  if (open) await tx.query('delete from fabric_open where document_id = $1', [id]);
  return postDoc(tx, c, {
    kind: 'reversal', date, branchId: doc.branch_id, partyId: doc.party_id, requestId: input.request_id ? String(input.request_id) : `rev-${id}`,
    description: `عكس مستند أقمشة ${doc.number}: ${reason}`, lines: flipped,
    payload: { reverses_id: id, reason }, reversesId: id,
  });
}

export async function listFabric(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.entry_id, d.reverses_id, d.payload->>'mode' as mode, e.number as entry_number
     from fabric_documents d left join journal_entries e on e.id = d.entry_id
     where d.company_id = $1 order by d.id desc limit 40`, [c.companyId]);
  return rows;
}

export async function valuationOf(tx: Tx, c: Ctx, itemId: number) {
  requireOp(c, 'fabric');
  const item = await itemOf(tx, c, { item_id: itemId });
  const row = await loadVal(tx, c.companyId, item.id);
  const state = stateOf(row);
  return {
    item, version: row.version, estimate: row.estimate == null ? null : text(BigInt(row.estimate)),
    quantity: text(state.quantity), value: text(state.value), average: text(state.average),
    last_actual: asText(state.lastActual), pending_qty: text(state.pendingQty), pending_value: text(state.pendingValue),
  };
}


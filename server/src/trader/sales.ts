// Fabric sales on the purchasing stock engine and the same journal.
// A posted document is not edited. A repeated request key returns the first result.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, isDate } from '../core/audit.ts';
import { postOwnedEntry } from '../core/journal.ts';
import { createAccount } from '../core/accounts.ts';
import { resolveBranch } from './invoices.ts';
import { partyControl, postingCode } from './control.ts';
import { money, text } from './sales-math.ts';
import { convert, qty, qtyText, rate as parseRate, RATE, roundRatio } from './purchase-math.ts';
import { billingGaps, billingSnapshot } from './billing.ts';
import { relocateMetres, returnMetres, roleAccount, sellMetres } from './purchasing.ts';
import { assertUsable } from './products.ts';
import { duplicatePayment, paymentIdentity, priorPayment } from './payment-identity.ts';
import { cap } from '../core/paging.ts';

export type Line = { account_id: number; debit?: string; credit?: string; party_id?: number | null };

export const amt = (value: unknown, label: string) => {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(`${label}: مبلغ أو كمية منزلتين عشريتين`);
  return money(s);
};

// a fabric quantity in metres, up to four places (the engine's metre ten-thousandths)
export const mtr = (value: unknown, label: string) => {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,4})?$/.test(s)) fail(`${label}: كمية حتى أربع منازل عشرية`);
  return qty(s);
};

// A sale's currency and rate. SAR is 1; another currency needs its documented rate on the sale date (six places).
export function currencyOf(input: any) {
  const currency = String(input.currency ?? 'SAR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) fail('رمز العملة ثلاثة أحرف');
  if (currency === 'SAR') return { currency, rate: RATE };
  const raw = String(input.rate ?? '').trim();
  if (!raw) fail(`أدخل سعر صرف ${currency} في تاريخ المستند`);
  let r: bigint;
  try { r = parseRate(raw); } catch (e) { return fail((e as Error).message); }
  return { currency, rate: r };
}

export function dated(input: { date?: string }) {
  if (!isDate(input.date ?? '')) fail('التاريخ المحاسبي غير صالح');
  return input.date as string;
}

export async function byCode(tx: Tx, c: Ctx, code: string) {
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`, [c.companyId, code]);
  if (!r) fail(`الحساب ${code} غير موجود كحساب ترحيل في دليل هذه الشركة`);
  return r.id as number;
}

export async function ensure(tx: Tx, c: Ctx, code: string, name: string, near: string, nature: 'debit' | 'credit', closing: 'temporary' | 'permanent') {
  const { rows: [r] } = await tx.query(
    `select a.id, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null`, [c.companyId, code]);
  if (r) {
    if (r.is_group) fail(`الرمز ${code} حساب تجميعي ولا يقبل الترحيل`);
    return r.id as number;
  }
  if (!isManager(c)) fail(`أضف الحساب ${code} «${name}» من دليل الحسابات قبل هذا الترحيل`);
  const { rows: [parent] } = await tx.query(
    `select a.parent_id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2`, [c.companyId, near]);
  if (!parent?.parent_id) fail(`لا يوجد أب للحساب ${near} لإنشاء ${code}`);
  const { rows: [co] } = await tx.query('select chart_start_date from companies where id = $1', [c.companyId]);
  const created = await createAccount(tx, c, {
    parent_id: parent.parent_id, code, name, is_group: false, nature, closing, start_date: co.chart_start_date,
  });
  return created.id as number;
}

// Unbilled receivables: the chart's own 11202 when present, else the account earlier charts were given.
export async function unbilledAccount(tx: Tx, c: Ctx) {
  return (await postingCode(tx, c, '11202')) ?? ensure(tx, c, '11211', 'إيراد مسيطر عليه لم يفوتر', '11201', 'debit', 'permanent');
}

export function side(account_id: number, debit: bigint, credit: bigint, party_id?: number | null): Line | null {
  if (debit === 0n && credit === 0n) return null;
  if (debit < 0n || credit < 0n) fail('طرف القيد خرج سالبًا');
  const line: Line = { account_id };
  if (debit > 0n) line.debit = text(debit);
  if (credit > 0n) line.credit = text(credit);
  if (party_id) line.party_id = party_id;
  return line;
}

export async function customer(tx: Tx, c: Ctx, id: unknown, fresh: boolean) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد العميل');
  const { rows: [p] } = await tx.query('select * from parties where id = $1 and company_id = $2 and kind = $3', [n, c.companyId, 'customer']);
  if (!p) fail('العميل غير موجود');
  if (fresh && p.stopped) fail('العميل موقوف، والتحصيل وتسوية المستندات السابقة ما زالا متاحين');
  return p as { id: number; stopped: boolean; billing: Record<string, unknown>; credit_limit: string | null };
}

export async function warehouse(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد المستودع');
  const { rows: [w] } = await tx.query('select id from warehouses where id = $1 and company_id = $2', [n, c.companyId]);
  if (!w) fail('المستودع غير موجود');
  return n;
}

export async function cashAccount(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد حساب الصندوق أو البنك');
  const { rows } = await tx.query('select id from accounts where id = $1 and company_id = $2 and deleted_at is null and not is_group', [n, c.companyId]);
  if (!rows.length) fail('حساب الصندوق أو البنك غير موجود');
  return n;
}

function costText(cost: { covered: bigint; uncovered: bigint; coveredCost: bigint; uncoveredCost: bigint; source: string }) {
  return {
    covered: text(cost.covered), uncovered: text(cost.uncovered), coveredCost: text(cost.coveredCost),
    uncoveredCost: text(cost.uncoveredCost), source: cost.source,
  };
}

function fingerprint(input: any) {
  return JSON.stringify({
    mode: input.mode ?? null, party_id: input.party_id ?? null, item_id: input.item_id ?? null,
    metres: input.metres ?? null, net: input.net ?? null, vat: input.vat ?? null, gross: input.gross ?? null,
    amount: input.amount ?? null, source_id: input.source_id ?? null, parts: input.parts ?? null,
    invoice_type: input.invoice_type ?? null, export_invoice: input.export_invoice ?? null,
    currency: input.currency ?? null, rate: input.rate ?? null, currency_amount: input.currency_amount ?? null,
    allocations: input.allocations ?? null, rep_id: input.rep_id ?? null,
  });
}

async function replay(tx: Tx, c: Ctx, requestId: string | null, print: string) {
  if (!requestId) return null;
  const { rows: [d] } = await tx.query('select * from sal_documents where company_id = $1 and request_id = $2', [c.companyId, requestId]);
  if (!d) return null;
  if (d.payload?.fingerprint !== print) fail('تعارض مفتاح الطلب');
  return d;
}

export async function nextNumber(tx: Tx, c: Ctx, kind: string) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`,
    [c.companyId, `sal_${kind}`]);
  return n.n as number;
}

export async function postDoc(tx: Tx, c: Ctx, doc: {
  kind: string; date: string; branchId: number; partyId: number | null; requestId: string | null;
  description: string; lines: Line[]; payload: Record<string, unknown>;
}) {
  const number = await nextNumber(tx, c, doc.kind);
  const alive = doc.lines.filter((l) => l.debit || l.credit);
  let entry: { id: number; number: number } | null = null;
  if (alive.length) {
    entry = await postOwnedEntry(tx, c, {
      date: doc.date, description: doc.description, purpose: 'normal', branch_id: doc.branchId,
      request_id: doc.requestId ? `sal:${doc.requestId}` : undefined,
      reference: `${doc.kind}:${number}`,
      lines: alive.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
  }
  const { rows: [saved] } = await tx.query(
    `insert into sal_documents(company_id, kind, number, date, branch_id, party_id, entry_id, request_id, payload, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, kind, number, entry_id`,
    [c.companyId, doc.kind, number, doc.date, doc.branchId, doc.partyId, entry?.id ?? null, doc.requestId,
      JSON.stringify(doc.payload), c.userId]);
  await audit(tx, c, `sales.${doc.kind}`, 'sal_document', saved.id, { after: { number, entry_id: entry?.id ?? null } });
  return { ...saved, entry_number: entry?.number ?? null };
}

// accountId: the control account a receivable was posted to; its settlement follows it.
export async function openRow(tx: Tx, c: Ctx, row: { documentId: number; partyId: number; itemId?: number | null; kind: string; base: bigint; metres?: bigint; vat?: bigint; accountId?: number;
  currency?: string; original?: bigint; rate?: bigint }) {
  await tx.query(
    `insert into sal_open(company_id, document_id, party_id, item_id, kind, remaining_base, remaining_metres, vat_remaining, account_id, currency, remaining_original, rate)
     values ($1,$2,$3,$4,$5,$6::bigint,$7::bigint,$8::bigint,$9,$10,$11::bigint,$12::bigint)`,
    [c.companyId, row.documentId, row.partyId, row.itemId ?? null, row.kind, row.base.toString(), (row.metres ?? 0n).toString(), (row.vat ?? 0n).toString(), row.accountId ?? null,
      row.currency ?? 'SAR', row.currency && row.currency !== 'SAR' ? (row.original ?? 0n).toString() : null, (row.rate ?? RATE).toString()]);
}

export async function lockOpen(tx: Tx, c: Ctx, documentId: number, kind: string) {
  const { rows: [row] } = await tx.query(
    `select * from sal_open where company_id = $1 and document_id = $2 and kind = $3 for update`,
    [c.companyId, documentId, kind]);
  if (!row) fail('لا يوجد متبقٍ على هذا المستند');
  return row;
}

function guard(profile: Record<string, unknown>, input: any) {
  const checked = billingSnapshot(profile, { invoiceType: input.invoice_type ?? 'standard', exportInvoice: !!input.export_invoice });
  if (!checked.ready) fail(`بيانات الفوترة ناقصة: ${checked.gaps.map((g) => g.name).join('، ')}`);
  return checked.snapshot;
}

async function assertReservation(tx: Tx, c: Ctx, itemId: number, partyId: number, metres: bigint) {
  const { rows: [v] } = await tx.query('select qty::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const onHand = v ? BigInt(v.qty) : 0n;
  const positive = onHand > 0n ? onHand : 0n;
  const { rows: [r] } = await tx.query(
    `select coalesce(sum(metres - used - released),0)::text as v from sal_reservations
     where company_id = $1 and item_id = $2 and party_id <> $3 and status = 'open'`, [c.companyId, itemId, partyId]);
  const others = BigInt(r.v);
  const physical = metres < positive ? metres : positive;
  if (physical > positive - others) fail('الكمية محجوزة لعميل آخر');
}

async function consumeReservation(tx: Tx, c: Ctx, itemId: number, partyId: number, metres: bigint) {
  const { rows } = await tx.query(
    `select id, metres::text, used::text, released::text from sal_reservations
     where company_id = $1 and item_id = $2 and party_id = $3 and status = 'open' order by id for update`,
    [c.companyId, itemId, partyId]);
  let left = metres;
  for (const row of rows) {
    if (left === 0n) break;
    const open = BigInt(row.metres) - BigInt(row.used) - BigInt(row.released);
    const take = left < open ? left : open;
    const used = BigInt(row.used) + take;
    const closed = used + BigInt(row.released) >= BigInt(row.metres);
    await tx.query('update sal_reservations set used = $2::bigint, status = $3 where id = $1', [row.id, used.toString(), closed ? 'closed' : 'open']);
    left -= take;
  }
}

export function previewBilling(profile: Record<string, unknown> | null, input: any) {
  return billingSnapshot(profile ?? {}, { invoiceType: input.invoice_type ?? 'standard', exportInvoice: !!input.export_invoice });
}

export async function savePlan(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const kind = input.kind === 'order' ? 'order' : 'quote';
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint(input);
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const party = await customer(tx, c, input.party_id, true);
  const saved = await postDoc(tx, c, {
    kind, date, branchId, partyId: party.id, requestId, description: kind === 'quote' ? 'عرض سعر' : 'أمر بيع', lines: [],
    payload: { fingerprint: print, metres: input.metres ?? null, note: input.note ?? null },
  });
  return saved;
}

export async function reserve(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const party = await customer(tx, c, input.party_id, true);
  const itemId = Number(input.item_id);
  const metres = mtr(input.metres, 'أمتار الحجز');
  const where = await warehouse(tx, c, input.warehouse_id);
  const { rows: [v] } = await tx.query('select qty::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const onHand = v && BigInt(v.qty) > 0n ? BigInt(v.qty) : 0n;
  const { rows: [held] } = await tx.query(
    `select coalesce(sum(metres - used - released),0)::text as v from sal_reservations where company_id = $1 and item_id = $2 and status = 'open'`,
    [c.companyId, itemId]);
  if (BigInt(held.v) + metres > onHand) fail('لا يُحجز ما ليس موجودًا');
  const { rows: [row] } = await tx.query(
    `insert into sal_reservations(company_id, party_id, item_id, warehouse_id, metres) values ($1,$2,$3,$4,$5::bigint) returning id`,
    [c.companyId, party.id, itemId, where, metres.toString()]);
  return { id: row.id, metres: qtyText(metres) };
}

export async function release(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const metres = mtr(input.metres, 'أمتار الفك');
  const { rows: [row] } = await tx.query('select * from sal_reservations where id = $1 and company_id = $2 for update', [Number(input.id), c.companyId]);
  if (!row || row.status !== 'open') fail('الحجز غير مفتوح');
  const open = BigInt(row.metres) - BigInt(row.used) - BigInt(row.released);
  if (metres > open) fail('الكمية أكبر من المتبقي المحجوز');
  const released = BigInt(row.released) + metres;
  const closed = BigInt(row.used) + released >= BigInt(row.metres);
  await tx.query('update sal_reservations set released = $2::bigint, status = $3 where id = $1', [row.id, released.toString(), closed ? 'closed' : 'open']);
  return { id: row.id, released: text(released) };
}

export async function dispatchOwned(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint(input);
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const party = await customer(tx, c, input.party_id, true);
  const itemId = Number(input.item_id);
  const fromId = await warehouse(tx, c, input.warehouse_id);
  const metres = mtr(input.metres, 'أمتار الصرف');
  const moved = await relocateMetres(tx, c, { date, itemId, fromId, toId: 0, metres });
  return postDoc(tx, c, {
    kind: 'dispatch', date, branchId, partyId: party.id, requestId,
    description: 'صرف إلى الناقل مع بقاء السيطرة', lines: moved.lines,
    payload: { fingerprint: print, item_id: itemId, metres: qtyText(metres) },
  });
}

export async function postSale(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint(input);
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const mode = String(input.mode ?? '');
  const sales = await byCode(tx, c, '41001');
  const outputVat = await byCode(tx, c, '21401');

  if (mode === 'bill' || mode === 'recognize') {
    const source = await lockOpen(tx, c, Number(input.source_id), mode === 'bill' ? 'unbilled' : 'deferred');
    const party = await customer(tx, c, source.party_id, false);
    if (mode === 'bill') {
      const customers = await partyControl(tx, c, party.id);
      const snap = guard(party.billing, input);
      const gross = amt(input.gross ?? input.net, 'الإجمالي');
      if (gross <= 0n || gross > BigInt(source.remaining_base)) fail('مبلغ الفوترة يتجاوز غير المفوتر');
      const unbilled = await unbilledAccount(tx, c);
      await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [source.id, gross.toString()]);
      const saved = await postDoc(tx, c, {
        kind: 'sale', date, branchId, partyId: party.id, requestId, description: 'فوترة إيراد مسيطر عليه',
        lines: [side(customers, gross, 0n, party.id)!, side(unbilled, 0n, gross)!],
        payload: { fingerprint: print, mode, source_id: source.document_id, billing: snap },
      });
      await openRow(tx, c, { documentId: saved.id, partyId: party.id, kind: 'ar', base: gross, accountId: customers });
      return saved;
    }
    const net = amt(input.net, 'الصافي');
    const metres = mtr(input.metres, 'الأمتار');
    if (net <= 0n || net > BigInt(source.remaining_base) || metres > BigInt(source.remaining_metres)) fail('جزء السيطرة يتجاوز المتبقي');
    const where = await warehouse(tx, c, input.warehouse_id);
    await assertReservation(tx, c, source.item_id, party.id, metres);
    const cost = await sellMetres(tx, c, { date, itemId: source.item_id, warehouseId: where, metres, rolls: input.rolls });
    await consumeReservation(tx, c, source.item_id, party.id, metres);
    const deferred = await ensure(tx, c, '21311', 'مبيعات مفوترة لم تنتقل سيطرتها', '21301', 'credit', 'permanent');
    await tx.query(
      'update sal_open set remaining_base = remaining_base - $2::bigint, remaining_metres = remaining_metres - $3::bigint where id = $1',
      [source.id, net.toString(), metres.toString()]);
    return postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: party.id, requestId, description: 'انتقال سيطرة لجزء مفوتر',
      lines: [side(deferred, net, 0n)!, side(sales, 0n, net)!, ...cost.lines],
      payload: { fingerprint: print, mode, source_id: source.document_id, cost: costText(cost), item_id: source.item_id, metres: qtyText(metres) },
    });
  }

  const party = await customer(tx, c, input.party_id, true);
  const snap = guard(party.billing, input);
  const customers = await partyControl(tx, c, party.id);
  const itemId = Number(input.item_id);
  // a new sale needs a card open to sale; billing or recognising an earlier sale does not ask
  await assertUsable(tx, c, itemId, 'sale');
  // a sale in another currency: its amounts are in that currency; the books take them at the sale's rate and the
  // receivable keeps the original amount owed for the receipt to settle (spec K39)
  const fx = currencyOf(input);
  const netOriginal = amt(input.net ?? '0', 'الصافي');
  const vatOriginal = amt(input.vat ?? '0', 'ضريبة المخرجات');
  const net = convert(netOriginal, fx.rate);
  const vat = convert(vatOriginal, fx.rate);
  const metres = mtr(input.metres, 'الأمتار');
  const gross = net + vat;
  const foreign = fx.currency === 'SAR' ? {} : { currency: fx.currency, original: netOriginal + vatOriginal, rate: fx.rate };

  if (mode === 'before') {
    const deferred = await ensure(tx, c, '21311', 'مبيعات مفوترة لم تنتقل سيطرتها', '21301', 'credit', 'permanent');
    const saved = await postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: party.id, requestId, description: 'فاتورة قبل انتقال السيطرة',
      lines: [side(customers, gross, 0n, party.id)!, side(deferred, 0n, net)!, side(outputVat, 0n, vat)!].filter((l): l is Line => !!l),
      payload: { fingerprint: print, mode, item_id: itemId, metres: qtyText(metres), net: text(net), billing: snap },
    });
    await openRow(tx, c, { documentId: saved.id, partyId: party.id, itemId, kind: 'deferred', base: net, metres, vat });
    await openRow(tx, c, { documentId: saved.id, partyId: party.id, itemId, kind: 'ar', base: gross, accountId: customers, ...foreign });
    return saved;
  }

  const where = await warehouse(tx, c, input.warehouse_id);
  await assertReservation(tx, c, itemId, party.id, metres);
  const cost = await sellMetres(tx, c, { date, itemId, warehouseId: where, metres, rolls: input.rolls });
  await consumeReservation(tx, c, itemId, party.id, metres);
  if (mode === 'direct') {
    const saved = await postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: party.id, requestId, description: 'بيع مع انتقال السيطرة',
      lines: [side(customers, gross, 0n, party.id)!, side(sales, 0n, net)!, side(outputVat, 0n, vat)!, ...cost.lines].filter((l): l is Line => !!l),
      payload: { fingerprint: print, mode, billing: snap, cost: costText(cost), item_id: itemId, metres: qtyText(metres),
        currency: fx.currency, rate: fx.currency === 'SAR' ? null : String(fx.rate), net_original: text(netOriginal), vat_original: text(vatOriginal) },
    });
    await openRow(tx, c, { documentId: saved.id, partyId: party.id, itemId, kind: 'ar', base: gross, accountId: customers, ...foreign });
    return saved;
  }
  if (mode === 'after') {
    const unbilled = await unbilledAccount(tx, c);
    const saved = await postDoc(tx, c, {
      kind: 'sale', date, branchId, partyId: party.id, requestId, description: 'سيطرة قبل الفوترة',
      lines: [side(unbilled, gross, 0n)!, side(sales, 0n, net)!, side(outputVat, 0n, vat)!, ...cost.lines].filter((l): l is Line => !!l),
      payload: { fingerprint: print, mode, billing: snap, cost: costText(cost), gross: text(gross), item_id: itemId, metres: qtyText(metres) },
    });
    await openRow(tx, c, { documentId: saved.id, partyId: party.id, itemId, kind: 'unbilled', base: gross });
    return saved;
  }
  return fail('نوع البيع غير معروف');
}

export async function postAdvance(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint(input);
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const party = await customer(tx, c, input.party_id, true);
  const snap = guard(party.billing, { ...input, invoice_type: input.invoice_type ?? 'standard' });
  const gross = amt(input.gross, 'الدفعة');
  const vat = amt(input.vat ?? '0', 'ضريبة الدفعة');
  if (vat > gross) fail('ضريبة الدفعة أكبر من الدفعة');
  const cash = await cashAccount(tx, c, input.cash_account_id);
  // the advance's source: its order or contract (same customer), its bank reference recorded once (B07, A04)
  let orderId: number | null = null;
  if (input.order_id != null && String(input.order_id).trim() !== '') {
    const { rows: [o] } = await tx.query('select id, party_id from sales_orders where id = $1 and company_id = $2', [Number(input.order_id), c.companyId]);
    if (!o || o.party_id !== party.id) fail('أمر البيع غير موجود أو لعميل آخر', 400, { field: 'order_id' });
    orderId = o.id;
  }
  const identity = paymentIdentity(input.ref, input.ref_part, cash);
  if (identity) {
    const prior = await priorPayment(tx, c, identity);
    if (prior) duplicatePayment(prior);
  }
  const advance = await byCode(tx, c, '21301');
  const outputVat = vat > 0n ? await byCode(tx, c, '21401') : 0;
  const saved = await postDoc(tx, c, {
    kind: 'advance', date, branchId, partyId: party.id, requestId, description: 'دفعة مقدمة من عميل',
    lines: [side(cash, gross, 0n)!, side(advance, 0n, gross - vat, party.id)!, vat > 0n ? side(outputVat, 0n, vat)! : null].filter((l): l is Line => !!l),
    payload: { fingerprint: print, gross: text(gross), vat: text(vat), net: text(gross - vat), billing: snap, order_id: orderId, ref: input.ref ? String(input.ref).trim() : null,
      method: input.method ?? null, cash_account_id: cash, payment_identity: identity },
  });
  await openRow(tx, c, { documentId: saved.id, partyId: party.id, kind: 'advance', base: gross - vat, vat });
  return saved;
}

export async function applyAdvance(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint({ ...input, mode: 'apply' });
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const advance = await lockOpen(tx, c, Number(input.advance_id), 'advance');
  const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
  if (advance.party_id !== ar.party_id) fail('المقدم والفاتورة لعميلين');
  // an allocation cannot come before what it joins: not before the المقدم nor before the invoice (retest 2026-11-19:
  // entry 166 posted on 19 Nov for an advance of 1 Dec and an invoice of 22 Dec)
  {
    const { rows: dd } = await tx.query('select id, date::text as date from sal_documents where id = any($1::int[])', [[advance.document_id, ar.document_id]]);
    const of = (id: number) => dd.find((r) => r.id === id)?.date as string | undefined;
    const srcDate = of(advance.document_id), invDate = of(ar.document_id);
    if (srcDate && date < srcDate) fail(`تاريخ التخصيص ${date} يسبق تاريخ المقدم ${srcDate}`, 409, { code: 'business_rule', field: 'date' });
    if (invDate && date < invDate) fail(`تاريخ التخصيص ${date} يسبق تاريخ الفاتورة ${invDate}`, 409, { code: 'business_rule', field: 'date' });
  }
  const gross = amt(input.gross, 'المطبق');
  // split 'auto': the applied amount takes the advance's own net and VAT slices in proportion (FIN08: 57.50 = 50 + 7.50)
  const slices = BigInt(advance.remaining_base) + BigInt(advance.vat_remaining);
  const vat = input.split === 'auto'
    ? (gross >= slices ? BigInt(advance.vat_remaining) : (BigInt(advance.vat_remaining) * gross * 2n + slices) / (slices * 2n))
    : amt(input.vat ?? '0', 'ضريبة المطبق');
  const net = gross - vat;
  if (net <= 0n || net > BigInt(advance.remaining_base) || vat > BigInt(advance.vat_remaining) || gross > BigInt(ar.remaining_base))
    fail('المقدم المطبق يتجاوز المتبقي');
  const customers = await partyControl(tx, c, ar.party_id, ar.account_id);
  const advanceAcc = await byCode(tx, c, '21301');
  const outputVat = vat > 0n ? await byCode(tx, c, '21401') : 0;
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint, vat_remaining = vat_remaining - $3::bigint where id = $1', [advance.id, net.toString(), vat.toString()]);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, gross.toString()]);
  const applied = await postDoc(tx, c, {
    kind: 'apply', date, branchId, partyId: advance.party_id, requestId, description: 'تطبيق دفعة مقدمة',
    lines: [side(advanceAcc, net, 0n, advance.party_id)!, vat > 0n ? side(outputVat, vat, 0n)! : null, side(customers, 0n, gross, advance.party_id)!].filter((l): l is Line => !!l),
    payload: { fingerprint: print, advance_id: advance.document_id, sale_id: ar.document_id, gross: text(gross), vat: text(vat) },
  });
  await tx.query(`insert into sales_allocations(company_id, document_id, source_kind, source_document_id, target_document_id, amount) values ($1,$2,'advance',$3,$4,$5::bigint)`,
    [c.companyId, applied.id, advance.document_id, ar.document_id, gross.toString()]);
  return applied;
}

type Part = { method: string; amount: bigint; accountId: number | null; status: string; ref: string; repId?: number | null; identity?: string | null };

// A receipt's parts: cash or a bank transfer into a chosen account, mada or a card into the payment provider's
// clearing account until it settles, or cash held by a representative in his custody account (FIN07, FIN12).
function partsOf(input: any, txReady: (id: unknown) => Promise<number>, rep?: { id: number; custody: number | null } | null): Promise<Part[]> {
  const raw = Array.isArray(input.parts) ? input.parts : [];
  return Promise.all(raw.map(async (part: any) => {
    const method = String(part.method ?? '');
    if (!['cash', 'transfer', 'mada', 'card', 'rep'].includes(method)) fail('وسيلة القبض: نقد أو تحويل أو مدى أو بطاقة أو عهدة مندوب');
    const status = String(part.status ?? 'confirmed');
    if (!['pending', 'confirmed', 'failed'].includes(status)) fail('حالة القبض غير معروفة');
    if (method === 'rep') {
      if (!rep) fail('حدد المندوب الذي استلم النقد');
      if (!rep!.custody) fail('هيئ وعاء عهدة التحصيل للمندوب أولًا', 400, { code: 'ineligible_account' });
      if (status !== 'confirmed') fail('قبض العهدة مؤكد فقط');
      return { method, amount: amt(part.amount, 'مبلغ الجزء'), accountId: rep!.custody, status, ref: String(part.ref ?? ''), repId: rep!.id,
        identity: paymentIdentity(part.ref, part.ref_part, rep!.custody) };
    }
    const accountId = method === 'mada' || method === 'card' || status !== 'confirmed' ? null : await txReady(part.account_id);
    if ((method === 'mada' || method === 'card') && !String(part.ref ?? '').trim() && status === 'confirmed' && input.require_ref) fail('أدخل مرجع عملية البطاقة');
    return { method, amount: amt(part.amount, 'مبلغ الجزء'), accountId, status, ref: String(part.ref ?? ''),
      identity: status === 'failed' ? null : paymentIdentity(part.ref, part.ref_part, method === 'mada' || method === 'card' ? 'provider' : accountId) };
  }));
}

// A payment already recorded under the same identity: the same payment sent again (same customer, same amount) returns
// its first receipt with no new entry; anything else under that identity is refused with the earlier receipt named.
async function samePayment(tx: Tx, c: Ctx, partyId: number, parts: Part[]) {
  const seen = new Set<string>();
  let first: { document_id: number } | null = null;
  for (const p of parts) {
    if (!p.identity) continue;
    if (seen.has(p.identity)) fail('مرجع الدفع مكرر في السند نفسه؛ أضف مرجعًا فرعيًا لكل دفعة', 400, { field: 'ref' });
    seen.add(p.identity);
    const prior = await priorPayment(tx, c, p.identity);
    if (!prior) continue;
    if (prior.source !== 'sale' || prior.party_id !== partyId || prior.amount !== p.amount) duplicatePayment(prior);
    if (first && first.document_id !== prior.document_id) duplicatePayment(prior);
    first = prior;
  }
  if (!first) return null;
  if (parts.some((p) => !p.identity && p.status !== 'failed')) {
    const { rows: [n] } = await tx.query('select number from sal_documents where id = $1', [first.document_id]);
    fail(`مرجع الدفع مسجل سابقًا في سند القبض ${n?.number ?? first.document_id}`, 409, { code: 'duplicate', field: 'ref', previous: { source: 'sale', document_id: first.document_id, number: n?.number ?? null } });
  }
  const { rows: [d] } = await tx.query('select * from sal_documents where id = $1', [first.document_id]);
  return { ...d, replayed: true, duplicate_of: d.id };
}

export async function collect(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint(input);
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const party = await customer(tx, c, input.party_id, false);
  let rep: { id: number; custody: number | null } | null = null;
  if (input.rep_id) {
    const { rows: [r] } = await tx.query('select id, custody_account_id, status from sales_reps where id = $1 and company_id = $2', [Number(input.rep_id), c.companyId]);
    if (!r) fail('المندوب غير موجود');
    rep = { id: r.id, custody: r.custody_account_id };
  }
  const parts = await partsOf(input, (id) => cashAccount(tx, c, id), rep);
  if (!parts.length) fail('أدخل جزء قبض واحدًا على الأقل');
  const earlier = await samePayment(tx, c, party.id, parts);
  if (earlier) return earlier;
  const confirmed = parts.filter((p) => p.status === 'confirmed').reduce((s, p) => s + p.amount, 0n);
  const pending = parts.filter((p) => p.status === 'pending').reduce((s, p) => s + p.amount, 0n);
  if (parts.some((p) => p.status === 'failed')) {
    if (confirmed > 0n) fail('الجزء الفاشل لا يُخلط مع قبض مؤكد في السند نفسه');
  }
  let left = confirmed;
  let source: number | null = null;
  const allocations: { id: number; amount: bigint; account: number | null }[] = [];
  // one receipt over several invoices of the customer, each amount within its own remainder (FIN07)
  if (Array.isArray(input.allocations) && input.allocations.length) {
    if (input.sale_id) fail('حدد الفاتورة أو جدول التخصيص لا الاثنين');
    const seen = new Set<number>();
    for (const a of input.allocations) {
      const id = Number(a.sale_id);
      if (seen.has(id)) fail('الفاتورة مكررة في جدول التخصيص');
      seen.add(id);
      const ar = await lockOpen(tx, c, id, 'ar');
      if (ar.party_id !== party.id) fail('الفاتورة لعميل آخر');
      if (ar.currency && ar.currency !== 'SAR') fail('فاتورة بعملة أجنبية تقبض منفردة بمبلغ عملتها');
      const amount = amt(a.amount, 'المبلغ المخصص');
      if (amount <= 0n) continue;
      if (amount > BigInt(ar.remaining_base)) fail(`المخصص يتجاوز المتبقي ${text(BigInt(ar.remaining_base))} للفاتورة`, 409, { code: 'insufficient_remaining' });
      if (amount > left) fail('مجموع التخصيص أكبر من المقبوض المؤكد', 409, { code: 'insufficient_remaining' });
      await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, amount.toString()]);
      allocations.push({ id: ar.document_id, amount, account: ar.account_id });
      left -= amount;
    }
  }
  if (input.sale_id) {
    const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
    if (ar.currency && ar.currency !== 'SAR') return collectForeign(tx, c, { input, ar, party, parts, branchId, date, requestId, print });
    source = ar.account_id;
    if (ar.party_id !== party.id) fail('الفاتورة لعميل آخر');
    const open = BigInt(ar.remaining_base);
    const take = left < open ? left : open;
    if (take > 0n) {
      await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, take.toString()]);
      allocations.push({ id: ar.document_id, amount: take, account: source });
      left -= take;
    }
  }
  if (left > 0n && input.unallocated !== 'advance') fail('الزيادة تحتاج قرار مقدم أو حق');
  const provider = parts.some((p) => (p.method === 'mada' || p.method === 'card') && p.status === 'confirmed') ? await byCode(tx, c, '11604') : 0;
  const lines: Line[] = [];
  for (const part of parts) {
    if (part.status !== 'confirmed') continue;
    const account = part.method === 'mada' || part.method === 'card' ? provider : part.accountId!;
    lines.push(side(account, part.amount, 0n)!);
  }
  // each invoice's receivable is credited on the control account its own posting used
  const byAccount = new Map<number, bigint>();
  for (const a of allocations) {
    const acc = await partyControl(tx, c, party.id, a.account);
    byAccount.set(acc, (byAccount.get(acc) ?? 0n) + a.amount);
  }
  for (const [acc, amount] of byAccount) lines.push(side(acc, 0n, amount, party.id)!);
  let advanceDoc: number | null = null;
  if (left > 0n) {
    const advance = await byCode(tx, c, '21301');
    lines.push(side(advance, 0n, left, party.id)!);
  }
  const saved = await postDoc(tx, c, {
    kind: 'collection', date, branchId, partyId: party.id, requestId,
    description: pending > 0n && confirmed === 0n ? 'قبض معلق دون أثر' : 'تحصيل عميل',
    lines, payload: { fingerprint: print, allocations: allocations.map((a) => ({ id: a.id, amount: text(a.amount) })), pending: text(pending), advance: text(left) },
  });
  if (left > 0n) {
    await openRow(tx, c, { documentId: saved.id, partyId: party.id, kind: 'advance', base: left });
    advanceDoc = saved.id;
  }
  for (const part of parts) {
    await tx.query(
      `insert into sal_payments(company_id, document_id, method, status, amount, account_id, provider_ref, rep_id, payment_identity)
       values ($1,$2,$3,$4,$5::bigint,$6,$7,$8,$9)`,
      [c.companyId, saved.id, part.method, part.status, part.amount.toString(), part.accountId, part.ref || null, part.repId ?? null, part.identity ?? null]);
    if (part.method === 'rep') await tx.query(`insert into sales_custody(company_id, rep_id, document_id, kind, amount) values ($1,$2,$3,'receipt',$4::bigint)`,
      [c.companyId, part.repId, saved.id, part.amount.toString()]);
  }
  for (const a of allocations) await tx.query(
    `insert into sales_allocations(company_id, document_id, source_kind, source_document_id, target_document_id, amount) values ($1,$2,'receipt',$2,$3,$4::bigint)`,
    [c.companyId, saved.id, a.id, a.amount.toString()]);
  return { ...saved, advance_document_id: advanceDoc, allocations: allocations.map((a) => ({ id: a.id, amount: text(a.amount) })) };
}

// A receipt on a receivable in another currency: it settles an amount of that currency; the receivable releases its
// share of the SAR book value; what the bank actually received in SAR differs by exchange gain or loss. Example K39:
// 100 USD booked at 375, received as 380 SAR → Dr bank 380 / Cr customer 375 + Cr exchange gain 5. Only confirmed
// parts settle a foreign receivable, and nothing becomes an advance from it.
async function collectForeign(tx: Tx, c: Ctx, a: { input: any; ar: any; party: any; parts: any[]; branchId: number; date: string; requestId: string | null; print: string }) {
  const { input, ar, party, parts } = a;
  if (ar.party_id !== party.id) fail('الفاتورة لعميل آخر');
  if (parts.some((p) => p.status !== 'confirmed')) fail('قبض الفاتورة بعملة أجنبية بأجزاء مؤكدة فقط');
  const settled = amt(input.currency_amount, `المبلغ المسدد بـ ${ar.currency}`);
  const openOriginal = BigInt(ar.remaining_original ?? 0);
  if (settled <= 0n || settled > openOriginal) fail(`المبلغ المسدد بين 0 و ${text(openOriginal)} ${ar.currency}`, 400, { code: 'insufficient_remaining' });
  const received = parts.reduce((t, p) => t + p.amount, 0n);
  if (received <= 0n) fail('أدخل ما استلمه البنك بالريال');
  const openBase = BigInt(ar.remaining_base);
  const released = settled === openOriginal ? openBase : roundRatio(openBase * settled, openOriginal);
  const customers = await partyControl(tx, c, party.id, ar.account_id);
  const lines: Line[] = parts.map((p) => side(p.method === 'mada' ? 0 : p.accountId!, p.amount, 0n)!);
  if (parts.some((p) => p.method === 'mada')) fail('مدى بالريال فقط؛ قبض العملة الأجنبية بتحويل أو نقد');
  lines.push(side(customers, 0n, released, party.id)!);
  const diff = received - released;
  if (diff > 0n) lines.push(side(await roleAccount(tx, c, 'fx_gain', a.date), 0n, diff)!);
  if (diff < 0n) lines.push(side(await roleAccount(tx, c, 'fx_loss', a.date), -diff, 0n)!);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint, remaining_original = remaining_original - $3::bigint where id = $1',
    [ar.id, released.toString(), settled.toString()]);
  const saved = await postDoc(tx, c, {
    kind: 'collection', date: a.date, branchId: a.branchId, partyId: party.id, requestId: a.requestId, description: `تحصيل عميل بعملة ${ar.currency}`,
    lines, payload: { fingerprint: a.print, allocations: [{ id: ar.document_id, amount: text(released) }], currency: ar.currency, currency_amount: text(settled),
      received: text(received), exchange: text(diff), pending: '0.00', advance: '0.00' },
  });
  for (const part of parts) {
    await tx.query(
      `insert into sal_payments(company_id, document_id, method, status, amount, account_id, provider_ref, payment_identity) values ($1,$2,$3,$4,$5::bigint,$6,$7,$8)`,
      [c.companyId, saved.id, part.method, part.status, part.amount.toString(), part.accountId, part.ref || null, part.identity ?? null]);
  }
  return { ...saved, released: text(released), exchange: text(diff), advance_document_id: null };
}

export async function confirmPayment(tx: Tx, c: Ctx, id: number, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const { rows: [pay] } = await tx.query('select * from sal_payments where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!pay) fail('جزء القبض غير موجود', 404);
  if (pay.status === 'confirmed') return { id, status: 'confirmed' };
  if (pay.status !== 'pending') fail('الجزء ليس معلّقًا');
  const { rows: [doc] } = await tx.query('select * from sal_documents where id = $1', [pay.document_id]);
  const account = pay.method === 'mada' ? await byCode(tx, c, '11604') : await cashAccount(tx, c, input.account_id);
  const amount = BigInt(pay.amount);
  let left = amount;
  let source: number | null = null;
  if (input.sale_id) {
    const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
    const take = left < BigInt(ar.remaining_base) ? left : BigInt(ar.remaining_base);
    await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, take.toString()]);
    left -= take;
    source = ar.account_id;
  }
  if (left > 0n && input.unallocated !== 'advance') fail('الزيادة تحتاج قرار مقدم');
  const customers = amount - left > 0n ? await partyControl(tx, c, doc.party_id, source) : 0;
  const advance = left > 0n ? await byCode(tx, c, '21301') : 0;
  const saved = await postDoc(tx, c, {
    kind: 'confirm', date, branchId: doc.branch_id, partyId: doc.party_id, requestId: input.request_id ? String(input.request_id) : `pay-${id}`,
    description: 'تأكيد قبض كان معلّقًا',
    lines: [side(account, amount, 0n)!, side(customers, 0n, amount - left, doc.party_id)!, left > 0n ? side(advance, 0n, left, doc.party_id)! : null].filter((l): l is Line => !!l),
    payload: { payment_id: id },
  });
  await tx.query('update sal_payments set status = $2, account_id = $3 where id = $1', [id, 'confirmed', pay.method === 'mada' ? account : Number(input.account_id)]);
  if (left > 0n) await openRow(tx, c, { documentId: saved.id, partyId: doc.party_id, kind: 'advance', base: left });
  return saved;
}

export async function settleProvider(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint({ ...input, mode: 'settle' });
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const { rows: [pay] } = await tx.query('select * from sal_payments where id = $1 and company_id = $2 for update', [Number(input.payment_id), c.companyId]);
  if (!pay || !['mada', 'card'].includes(pay.method) || pay.status !== 'confirmed') fail('تسوية مزود الدفع لقبض مدى أو بطاقة مؤكد');
  const gross = amt(input.gross, 'إجمالي التسوية');
  const fee = amt(input.fee ?? '0', 'الرسم');
  if (fee > gross) fail('الرسم أكبر من التسوية');
  const open = BigInt(pay.amount) - BigInt(pay.settled);
  if (gross <= 0n || gross > open) fail('التسوية تتجاوز مطالبة المزود');
  const bank = await cashAccount(tx, c, input.bank_account_id);
  const provider = await byCode(tx, c, '11604');
  const fees = fee > 0n ? await byCode(tx, c, '53005') : 0;
  await tx.query('update sal_payments set settled = settled + $2::bigint where id = $1', [pay.id, gross.toString()]);
  return postDoc(tx, c, {
    kind: 'settlement', date, branchId, partyId: null, requestId, description: 'تسوية مزود دفع',
    lines: [side(bank, gross - fee, 0n)!, fee > 0n ? side(fees, fee, 0n)! : null, side(provider, 0n, gross)!].filter((l): l is Line => !!l),
    payload: { fingerprint: print, payment_id: pay.id, gross: text(gross), fee: text(fee) },
  });
}

export async function creditNote(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint({ ...input, mode: 'credit' });
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
  const party = await customer(tx, c, ar.party_id, false);
  const snap = guard(party.billing, input);
  const net = amt(input.net, 'الصافي');
  const vat = amt(input.vat ?? '0', 'الضريبة');
  const gross = net + vat;
  if (gross <= 0n || gross > BigInt(ar.remaining_base)) fail('الإشعار يتجاوز الدين المفتوح');
  const allowances = await byCode(tx, c, '42002');
  const outputVat = await byCode(tx, c, '21401');
  const customers = await partyControl(tx, c, party.id, ar.account_id);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, gross.toString()]);
  return postDoc(tx, c, {
    kind: 'credit_note', date, branchId, partyId: party.id, requestId, description: 'إشعار دائن بلا كمية',
    lines: [side(allowances, net, 0n)!, side(outputVat, vat, 0n)!, side(customers, 0n, gross, party.id)!].filter((l): l is Line => !!l),
    payload: { fingerprint: print, sale_id: ar.document_id, billing: snap },
  });
}

export async function receiveReturn(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const print = fingerprint({ ...input, mode: 'return' });
  const again = await replay(tx, c, requestId, print);
  if (again) return again;
  const { rows: [doc] } = await tx.query('select * from sal_documents where id = $1 and company_id = $2', [Number(input.sale_id), c.companyId]);
  if (!doc?.payload?.cost) fail('المرتجع يرتبط ببيع مسجّل تكلفته');
  const cost = doc.payload.cost as { covered: string; uncovered: string; coveredCost: string; uncoveredCost: string };
  const sold = qty(String(doc.payload.metres));
  const back = mtr(input.metres, 'أمتار المرتجع');
  if (back <= 0n || back > sold) fail('كمية المرتجع تتجاوز المباع');
  const { rows: [prior] } = await tx.query(
    `select coalesce(sum((payload->>'metres')::numeric),0)::text as v from sal_documents where company_id = $1 and kind = 'return' and payload->>'sale_id' = $2`,
    [c.companyId, String(doc.id)]);
  if (qty(String(prior.v)) + back > sold) fail('كمية المرتجع التراكمية تتجاوز المباع');
  const share = (whole: string) => {
    const parts = back === sold ? money(whole) : (money(whole) * back) / sold;
    return parts;
  };
  const actualQty = share(cost.covered);
  const pendingQty = back - actualQty;
  const where = await warehouse(tx, c, input.warehouse_id);
  const moved = await returnMetres(tx, c, {
    date, itemId: Number(doc.payload.item_id), warehouseId: where, metres: back,
    actualQty, actualCost: share(cost.coveredCost), pendingQty, pendingCost: share(cost.uncoveredCost),
  });
  return postDoc(tx, c, {
    kind: 'return', date, branchId, partyId: doc.party_id, requestId, description: 'استلام مرتجع بالتكلفة الأصلية',
    lines: moved.lines, payload: { fingerprint: print, sale_id: doc.id, metres: qtyText(back), item_id: doc.payload.item_id },
  });
}

export async function listSales(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.payload->>'mode' as mode, e.number as entry_number
     from sal_documents d left join journal_entries e on e.id = d.entry_id
     where d.company_id = $1 order by d.id desc limit ${cap(40)}`, [c.companyId]);
  return rows;
}

// A customer's open invoices on the sales engine, for collecting against one of them (journal «قبض من عميل»).
export async function openReceivables(tx: Tx, c: Ctx, partyId: number) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select o.id, o.document_id, d.number, d.date, o.remaining_base::text as remaining, o.currency, o.remaining_original::text as remaining_original, o.rate::text as rate
     from sal_open o join sal_documents d on d.id = o.document_id
     where o.company_id = $1 and o.party_id = $2 and o.kind = 'ar' and o.remaining_base > 0 order by d.date, d.id`, [c.companyId, partyId]);
  return rows.map((r) => ({ ...r, remaining: text(BigInt(r.remaining)),
    remaining_original: r.remaining_original == null ? null : text(BigInt(r.remaining_original)),
    rate: r.currency === 'SAR' ? null : (Number(r.rate) / 1_000_000).toString() }));
}

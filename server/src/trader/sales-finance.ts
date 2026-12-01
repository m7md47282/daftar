// Sales finance additions (handoff 2026-10-21, file 03 — FIN): the sales invoice on three paths (with delivery, before
// delivery, after a delivery already recognised), credit and debit notes and the correction of unbilled rights, customer
// credits, advances and their refunds, receipt reversals, representative custody, commissions, impairment, write-off and
// recovery, the internal e-invoice record and the customer statement. Each event posts its own entry once and changes
// the one sub-ledger (sal_open) it settles; nothing is posted twice when moving between paths.

import { randomUUID } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { hasGrant, isManager } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today } from '../core/audit.ts';
import { tlvQr, invoiceHash, INITIAL_PIH } from '../core/zatca.ts';
import { convert, rate as parseRate, roundRatio } from './purchase-math.ts';
import { partyControl, controlAccounts } from './control.ts';
import { roleAccount, roleIfReady, rollAvailability, sellMetres } from './purchasing.ts';
import { cashAccount, collect, lockOpen, openRow, postDoc, postAdvance, side, type Line } from './sales.ts';
import { billingSnapshot } from './billing.ts';
import {
  D, RATE, bad, blank, dec8, dec8Text, fromNumeric, money, moneyText, metresText, dateOf, day, textOrNull, rateOf, rateText, baseOf, isRoll, toEngine, partOf,
  hashOf, requestOf, customerFor, branchFor, warehouseFor, requireRead, requireWrite, requireApprove, salesAccount, revenueAccount, rateBpOf, salesSettings, lineTotals,
} from './sales-common.ts';
import { shapeLines, totalsOf, lineOut, creditGate, orderProgress, commissionOf, repFor } from './sales-commercial.ts';
import { receiveReturn } from './sales-fulfil.ts';
import { postOwnedEntry } from '../core/journal.ts';
import { cap, pageOf, pageRows, type PageQuery } from '../core/paging.ts';

const pickList = (raw: unknown) => (Array.isArray(raw) ? (raw as any[]).filter((p) => !blank(p?.roll_id)).map((p) => ({ roll_id: Number(p.roll_id), metres: String(p.metres) })) : []);
const sumBig = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);
const add = (m: Map<number, bigint>, k: number, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// the request key of a sales finance document; a repeated key returns the saved document
async function again(tx: Tx, c: Ctx, prefix: string, requestId: string | null, hash: string) {
  if (!requestId) return null;
  const { rows: [d] } = await tx.query('select id, payload from sal_documents where company_id = $1 and request_id = $2', [c.companyId, `${prefix}:${requestId}`]);
  if (!d) return null;
  if (d.payload?.request_hash && d.payload.request_hash !== hash) fail('مفتاح العملية مستخدم لمحتوى مختلف؛ افتح المستند المحفوظ', 409, { code: 'duplicate' });
  return d.id as number;
}

// ================================================================ the internal tax record (FIN14)

const issueStamp = (d: Date) => d.toISOString().slice(0, 19) + 'Z';

// What a printed tax document needs beyond its own lines (ZATCA / VAT regulations article 53): the QR — the authority's
// once the document is signed, otherwise the phase 1 QR from its real issue time and SAR totals — and the seller's
// national address from the e-invoicing connection when the company card has none.
async function printFacts(tx: Tx, c: Ctx, documentId: number, issued: Date | null, grossSar: bigint, vatSar: bigint) {
  const { rows: [t] } = await tx.query('select qr, signed_xml is not null as signed from sales_tax_documents where document_id = $1', [documentId]);
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  const { rows: [conn] } = await tx.query('select seller from einvoice_connections where company_id = $1', [c.companyId]);
  const a = conn?.seller?.address;
  const seller_address = a ? [a.building, a.street, a.additional_street, a.district, a.city, a.postal_code].filter(Boolean).join('، ') : null;
  const qr = !t ? null : t.signed ? t.qr as string
    : tlvQr({ seller: co?.name ?? '', vatNumber: co?.vat_number ?? '', timestamp: issueStamp(issued ?? new Date()), total: moneyText(grossSar), vat: moneyText(vatSar) });
  return { qr, seller_address };
}

async function taxRecord(tx: Tx, c: Ctx, doc: { id: number; kind: string; date: string; gross: bigint; vat: bigint; invoiceType: string; original?: number | null }) {
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  const { rows: [prev] } = await tx.query('select hash, icv from sales_tax_documents where company_id = $1 order by icv desc limit 1 for update', [c.companyId]);
  const icv = (prev?.icv ?? 0) + 1;
  const uuid = randomUUID();
  const previous = prev?.hash ?? INITIAL_PIH;
  const hash = invoiceHash({ uuid, icv, previous, document: doc.id, kind: doc.kind, gross: String(doc.gross), vat: String(doc.vat), date: doc.date });
  // the QR carries the moment of issue (ZATCA phase 1), not the document date at midnight
  const qr = tlvQr({ seller: co?.name ?? '', vatNumber: co?.vat_number ?? '', timestamp: issueStamp(new Date()), total: moneyText(doc.gross), vat: moneyText(doc.vat) });
  await tx.query(
    `insert into sales_tax_documents(company_id, document_id, doc_kind, invoice_type, uuid, icv, hash, previous_hash, qr, original_document_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [c.companyId, doc.id, doc.kind, doc.invoiceType, uuid, icv, hash, previous, qr, doc.original ?? null]);
  return { uuid, icv, hash, qr };
}

// ================================================================ invoices (FIN03, FIN04, FIN05, FIN06)

type InvLine = {
  path: 'direct' | 'before' | 'after'; kind: 'fabric' | 'service'; item_id: number; item_snapshot: any; unit: any; qty: bigint; base: bigint | null; metres: bigint | null;
  price: bigint; discount_type: string; discount_value: bigint; discount: bigint; header_share: bigint; tax: any; tax_definition_id: number | null; inclusive: boolean;
  net: bigint; vat: bigint; revenue: number | null; order_line_id: number | null; delivery_line_id: number | null; issue_line_id: number | null;
  warehouse_id: number | null; rolls: any[]; reservation_allow: Map<number, bigint>; reservation_rows: any[];
};

// the contract quantity left on a delivery line after metres came back from it, in proportion (the last metre takes all)
function netContract(qty: bigint, metres: bigint, returned: bigint) {
  if (returned <= 0n || metres <= 0n) return qty;
  return returned >= metres ? 0n : qty - roundRatio(qty * returned, metres);
}

export async function postInvoice(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'inv', requestId, hash);
  if (prior) return readInvoice(tx, c, prior);
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ الإصدار');
  const path = ['direct', 'before', 'after'].includes(String(input.path)) ? String(input.path) as InvLine['path'] : bad('path', 'اختر مسار الفاتورة: مع التسليم، أو قبل التسليم، أو عن تسليم سابق');
  const branchId = await branchFor(tx, c, input.branch_id);
  const party = await customerFor(tx, c, input.party_id, { fresh: path !== 'after', branchId });
  const invoiceType = input.invoice_type === 'simplified' ? 'simplified' : 'standard';
  // a missing billing field stops the issue; a business is never switched to a simplified invoice to skip it (COM-03)
  const bill = billingSnapshot(party.billing ?? {}, { invoiceType, exportInvoice: !!input.export_invoice });
  if (!bill.ready) fail(`بيانات الفوترة تحتاج إكمالًا: ${bill.gaps.map((g) => g.name).join('، ')}`, 409, { code: 'business_rule', gaps: bill.gaps, party_id: party.id });
  const currency = String(input.currency ?? party.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency, true)!;
  if (path === 'after' && currency !== 'SAR') fail('فوترة تسليم سابق بالريال؛ قيمته معترف بها بالريال', 409, { code: 'business_rule' });
  // an invoice issued from a quote keeps the link (the quote shows its invoices, like a purchase order its bills)
  let quote: any = null;
  if (!blank(input.quote_id)) {
    ({ rows: [quote] } = await tx.query('select id, root_id, reference, version, party_id, status, valid_until from sales_quotes where id = $1 and company_id = $2', [Number(input.quote_id), c.companyId]));
    if (!quote) bad('quote_id', 'عرض السعر غير موجود');
    if (['rejected', 'cancelled', 'superseded'].includes(quote.status)) fail('عرض السعر مرفوض أو ليس الإصدار الأحدث؛ لا يفوتر منه', 409, { code: 'business_rule' });
    if (quote.party_id && quote.party_id !== party.id) fail('عرض السعر لعميل آخر', 409, { code: 'business_rule' });
  }
  const settings = await salesSettings(tx, c);
  const header = blank(input.header_discount) ? 0n : money(input.header_discount, 'header_discount', 'خصم المستند');
  const lines: InvLine[] = [];
  const parts: any[] = [];

  if (path === 'after') {
    const ids = (Array.isArray(input.delivery_part_ids) ? input.delivery_part_ids : []).map(Number).filter(Boolean);
    if (!ids.length) bad('delivery_part_ids', 'اختر دفعة التسليم المعترف بها');
    // the parts are locked: the same part is billed once even by two requests at the same time (FUL14)
    const { rows: ps } = await tx.query('select * from sales_delivery_parts where company_id = $1 and id = any($2::int[]) order by id for update', [c.companyId, ids]);
    if (ps.length !== ids.length) bad('delivery_part_ids', 'دفعة التسليم غير موجودة');
    for (const p of ps) {
      if (p.party_id !== party.id) fail(`الدفعة ${p.reference} لعميل آخر`, 409, { code: 'business_rule' });
      if (p.invoice_document_id) fail(`الدفعة ${p.reference} مفوترة سابقًا؛ اعرض فاتورتها`, 409, { code: 'duplicate' });
      // a return before billing takes its metres and quantity off the part: the line bills the net that stayed (A10)
      const { rows: dls } = await tx.query(
        `select l.*, ol.price, ol.discount_type, ol.discount_value, ol.tax_snapshot, ol.tax_definition_id, ol.tax_inclusive, ol.item_snapshot, ol.unit_snapshot,
           coalesce((select sum(r.metres) from sales_return_lines r where r.delivery_line_id = l.id), 0)::text as returned_metres
         from sales_delivery_lines l left join sales_order_lines ol on ol.id = l.order_line_id where l.part_id = $1 and not l.billed and l.invoice_line_id is null for update of l`, [p.id]);
      if (!dls.length) fail(`لا جزء غير مفوتر في الدفعة ${p.reference}`, 409, { code: 'insufficient_remaining' });
      for (const l of dls) lines.push({ path: 'after', kind: 'fabric', item_id: l.item_id, item_snapshot: l.item_snapshot, unit: l.unit_snapshot,
        qty: netContract(fromNumeric(l.contract_qty), BigInt(l.metres), BigInt(l.returned_metres)),
        base: null, metres: BigInt(l.metres) - BigInt(l.returned_metres), price: BigInt(l.price ?? 0), discount_type: l.discount_type ?? 'amount', discount_value: BigInt(l.discount_value ?? 0), discount: 0n, header_share: 0n,
        tax: l.tax_snapshot, tax_definition_id: l.tax_definition_id, inclusive: !!l.tax_inclusive, net: BigInt(l.unbilled_net), vat: BigInt(l.unbilled_vat), revenue: null,
        order_line_id: l.order_line_id, delivery_line_id: l.id, issue_line_id: l.issue_line_id, warehouse_id: null, rolls: [], reservation_allow: new Map(), reservation_rows: [] });
      parts.push(p);
    }
  }

  const linesIn: any[] = Array.isArray(input.lines) ? input.lines : [];
  if (path !== 'after' && !linesIn.length) bad('lines', 'أضف بندًا واحدًا على الأقل');
  // order lines: their own price, discount and tax as approved, taken cumulatively; capacity checked after summing
  const fromOrder = linesIn.filter((l) => !blank(l.order_line_id));
  const standalone = linesIn.filter((l) => blank(l.order_line_id));
  if (path === 'after' && fromOrder.length) bad('lines', 'فاتورة التسليم السابق تفوتر دفعاتها؛ سطور الأمر تفوتر بمسار آخر');
  const askedBill = new Map<number, bigint>(), askedExec = new Map<number, bigint>();
  for (const [i, l] of fromOrder.entries()) {
    const { rows: [ol] } = await tx.query(
      `select l.*, o.party_id, o.branch_id, o.currency, o.status, o.remainder_status, o.id as order_id from sales_order_lines l join sales_orders o on o.id = l.order_id
       where l.id = $1 and o.company_id = $2 for update of l`, [Number(l.order_line_id), c.companyId]);
    if (!ol) bad(`lines.${i}.order_line_id`, 'سطر الأمر غير موجود');
    if (ol.status !== 'approved') fail('الأمر غير معتمد؛ لا يفوتر منه', 409, { code: 'source_not_ready' });
    if (ol.party_id !== party.id || ol.branch_id !== branchId) fail('سطر الأمر لعميل أو فرع آخر', 409, { code: 'business_rule' });
    if (ol.currency !== currency) fail(`عملة الفاتورة تختلف عن عملة الأمر (${ol.currency})`, 409, { code: 'business_rule' });
    if (ol.kind === 'service' && path === 'before') fail('الخدمة تفوتر مع أدائها؛ مسار ما قبل التسليم للأقمشة', 409, { code: 'business_rule' });
    const roll = isRoll(ol.unit_snapshot);
    const picks = pickList(l.rolls);
    const qty = roll && path === 'direct' ? BigInt(picks.length) * D : dec8(l.qty, `lines.${i}.qty`, 'كمية هذه الفاتورة', { places: roll ? 0 : 8 });
    add(askedBill, ol.id, qty);
    if (path === 'direct') add(askedExec, ol.id, qty);
    const p = (await orderProgress(tx, c, [ol.order_id])).get(ol.id)!;
    if (askedBill.get(ol.id)! > p.remainingBill) fail(`الكمية تتجاوز المتبقي للفوترة ${dec8Text(p.remainingBill)} في سطر الأمر ${ol.line_no}`, 409, { code: 'insufficient_remaining' });
    if (path === 'direct' && askedExec.get(ol.id)! > p.remainingExec) fail(`الكمية تتجاوز المتبقي للتنفيذ ${dec8Text(p.remainingExec)}؛ فوتر دفعة التسليم القائمة بدل صرف جديد`, 409, { code: 'insufficient_remaining' });
    const { rows: [v] } = await tx.query(
      `select (select coalesce(sum(contract_qty), 0) from sales_invoice_lines where order_line_id = $1 and path in ('direct','before'))
            + (select coalesce(sum(contract_qty), 0) from sales_delivery_lines where order_line_id = $1 and invoice_line_id is null) as q`, [ol.id]);
    const priorQ = fromNumeric(v.q) + sumBig(lines.filter((x) => x.order_line_id === ol.id && x.path !== 'after').map((x) => x.qty));
    const net = partOf(BigInt(ol.net), fromNumeric(ol.qty), priorQ, qty), vat = partOf(BigInt(ol.vat), fromNumeric(ol.qty), priorQ, qty);
    let metres: bigint | null = ol.kind === 'fabric' ? (roll ? null : toEngine(baseOf(qty, ol.unit_snapshot)!)) : null;
    if (roll && picks.length) metres = sumBig(picks.map((x) => toEngine(dec8(x.metres, 'm', 'طول اللفة', { places: 4 }))));
    const { rows: res } = path === 'direct' && ol.kind === 'fabric'
      ? await tx.query(`select x.* from sales_reservation_rolls x join sales_reservations r on r.id = x.reservation_id where r.order_line_id = $1 and x.metres - x.used - x.released > 0 order by x.id for update of x`, [ol.id])
      : { rows: [] as any[] };
    lines.push({ path, kind: ol.kind, item_id: ol.item_id, item_snapshot: ol.item_snapshot, unit: ol.unit_snapshot, qty, base: baseOf(qty, ol.unit_snapshot), metres,
      price: BigInt(ol.price), discount_type: ol.discount_type, discount_value: BigInt(ol.discount_value), discount: partOf(BigInt(ol.discount), fromNumeric(ol.qty), priorQ, qty),
      header_share: partOf(BigInt(ol.header_share), fromNumeric(ol.qty), priorQ, qty), tax: ol.tax_snapshot, tax_definition_id: ol.tax_definition_id, inclusive: ol.tax_inclusive,
      net, vat, revenue: null, order_line_id: ol.id, delivery_line_id: null, issue_line_id: null,
      warehouse_id: !blank(l.warehouse_id) ? Number(l.warehouse_id) : ol.warehouse_id ?? (blank(input.warehouse_id) ? (await tx.query('select warehouse_id from sales_orders where id = $1', [ol.order_id])).rows[0]?.warehouse_id : Number(input.warehouse_id)),
      rolls: picks, reservation_allow: new Map(res.map((r) => [r.roll_id as number, BigInt(r.metres) - BigInt(r.used) - BigInt(r.released)])), reservation_rows: res });
  }
  if (standalone.length) {
    if (path === 'after') {
      for (const s of standalone) if (blank(s.item_id)) bad('lines', 'حدد بطاقة البند');
    }
    const shaped = await shapeLines(tx, c, standalone, { date, header, forUse: true, unitDiscount: settings.unit_discount });
    for (const [i, s] of shaped.entries()) {
      if (s.kind === 'service' && path === 'before') fail('الخدمة تفوتر مع أدائها؛ مسار ما قبل التسليم للأقمشة', 409, { code: 'business_rule' });
      if (s.kind === 'fabric' && path === 'after') fail('فاتورة التسليم السابق لا تضيف قماشًا لم يُسلم؛ أضف خدمة فقط أو أنشئ فاتورة مستقلة', 409, { code: 'business_rule' });
      const raw = standalone[i];
      const picks = pickList(raw.rolls);
      let metres: bigint | null = s.kind === 'fabric' ? (isRoll(s.unit) ? (picks.length ? sumBig(picks.map((x) => toEngine(dec8(x.metres, 'm', 'طول اللفة', { places: 4 })))) : null) : toEngine(s.base!)) : null;
      if (s.kind === 'fabric' && isRoll(s.unit) && path === 'direct' && BigInt(picks.length) * D !== s.qty) bad(`lines.${i}.rolls`, 'اختر اللفات الفعلية بعدد اللفات المباعة');
      lines.push({ path: s.kind === 'service' ? 'direct' : path, kind: s.kind, item_id: s.item_id, item_snapshot: s.snapshot, unit: s.unit, qty: s.qty, base: s.base, metres,
        price: s.price, discount_type: s.discount_type, discount_value: s.discount_value, discount: s.discount, header_share: s.header_share, tax: s.tax, tax_definition_id: s.tax_definition_id,
        inclusive: s.inclusive, net: s.net, vat: s.vat, revenue: null, order_line_id: null, delivery_line_id: null, issue_line_id: null,
        warehouse_id: blank(raw.warehouse_id) ? (blank(input.warehouse_id) ? null : Number(input.warehouse_id)) : Number(raw.warehouse_id), rolls: picks, reservation_allow: new Map(), reservation_rows: [] });
    }
  }
  if (!lines.length) bad('lines', 'لا بنود للفوترة');
  for (const l of lines) if (l.tax && l.tax.reason_required && !textOrNull(input.tax_reason, 500, 'tax_reason', 'سبب المعالجة')) bad('tax_reason', `اذكر سبب المعالجة ${l.tax.code}`);

  // the credit decision: a standalone credit invoice widens the exposure; order lines were counted when approved
  const grossOrig = sumBig(lines.map((l) => l.net + l.vat));
  const toSar = (v: bigint) => (currency === 'SAR' ? v : convert(v, rate));
  const cashNow = input.receipt?.parts ? sumBig((input.receipt.parts as any[]).map((p) => money(p.amount, 'receipt', 'المقبوض'))) : 0n;
  const widening = toSar(sumBig(lines.filter((l) => !l.order_line_id && l.path !== 'after').map((l) => l.net + l.vat)) + (settings.credit_include_orders ? 0n : sumBig(lines.filter((l) => l.order_line_id).map((l) => l.net + l.vat))));
  if (widening > cashNow) await creditGate(tx, c, { partyId: party.id, branchId, adding: widening - cashNow, date });

  const journal: Line[] = [];
  const arSar = toSar(grossOrig);
  const customers = await partyControl(tx, c, party.id);
  journal.push(side(customers, arSar, 0n, party.id)!);
  let booked = 0n;
  const credits: { account: number; amount: bigint }[] = [];
  const cl = lines.some((l) => l.path === 'before') ? await salesAccount(tx, c, 'contract_liability', date) : 0;
  const unbilled = lines.some((l) => l.path === 'after') ? await salesAccount(tx, c, 'unbilled', date) : 0;
  for (const l of lines) {
    const out = l.tax?.output_account_id ?? await salesAccount(tx, c, 'output_vat', date);
    if (l.path === 'after') { credits.push({ account: unbilled, amount: l.net + l.vat }); continue; }
    l.revenue = await revenueAccount(tx, c, l.item_snapshot ?? {}, date);
    const netSar = toSar(l.net), vatSar = toSar(l.vat);
    credits.push({ account: l.path === 'before' ? cl : l.revenue!, amount: netSar });
    if (vatSar > 0n) credits.push({ account: out, amount: vatSar });
  }
  booked = sumBig(credits.map((x) => x.amount));
  // the halala the conversion leaves goes to the largest consideration line, never to a rounding account
  if (booked !== arSar) { const big = credits.filter((x) => x.account !== unbilled).sort((a, b) => (b.amount > a.amount ? 1 : -1))[0]; big.amount += arSar - booked; }
  const net = new Map<number, bigint>();
  for (const x of credits) add(net, x.account, x.amount);
  // the unbilled right released by this invoice is the customer's: it carries the party like the delivery that opened it (A13)
  for (const [acc, amount] of net) if (amount !== 0n) journal.push(side(acc, 0n, amount, acc === unbilled ? party.id : undefined)!);

  // direct fabric leaves stock now: one exit per line from real free stock (or an authorised negative sale)
  for (const l of lines) {
    if (l.path !== 'direct' || l.kind !== 'fabric') continue;
    if (!l.warehouse_id) bad('warehouse_id', 'حدد المستودع للبيع المباشر');
    const wh = await warehouseFor(tx, c, l.warehouse_id, branchId);
    if (l.metres == null) bad('lines', 'حدد اللفات المباعة');
    const a = await rollAvailability(tx, c, l.item_id, wh.id, null);
    const held = a.rolls.filter((r) => r.status === 'quarantine').reduce((s, r) => s + r.length, 0n);
    const others = a.rolls.reduce((s, r) => s + r.reserved, 0n) - sumBig([...l.reservation_allow.values()]);
    const free = a.place - held - (others > 0n ? others : 0n);
    if (l.metres! > free) {
      // FUL11.1: only an authorised exception sells beyond free stock; it never invents rolls
      const why = textOrNull(input.negative_reason, 500, 'negative_reason', 'مبرر البيع بالسالب');
      if (!settings.allow_negative) fail(`الحر في المستودع ${metresText(free > 0n ? free : 0n)} م فقط؛ سياسة الشركة لا تسمح بالبيع بالسالب`, 409, { code: 'insufficient_remaining', negative: 'policy_off' });
      if (!isManager(c)) fail(`الحر في المستودع ${metresText(free > 0n ? free : 0n)} م فقط؛ البيع بالسالب استثناء للمدير المخول`, 403, { code: 'insufficient_remaining', negative: 'not_permitted' });
      if (!why) fail(`الحر في المستودع ${metresText(free > 0n ? free : 0n)} م فقط؛ البيع بالسالب استثناء يحتاج مبررًا`, 409, { code: 'insufficient_remaining', field: 'negative_reason', negative: 'reason_missing', free: metresText(free > 0n ? free : 0n) });
      // the uncovered metres are costed on the pending estimated cost role; it must be bound, never opened here
      if (!(await roleIfReady(tx, c, 'pending_cogs', date))) fail('اربط دور «تكلفة مباع تقديرية معلقة» بحساب من إعدادات المشتريات قبل البيع بالسالب', 409, { code: 'role_missing', role: 'pending_cogs' });
    }
    const exit = await sellMetres(tx, c, { date, itemId: l.item_id, warehouseId: wh.id, metres: l.metres!, rolls: l.rolls.length ? l.rolls : undefined, allow: l.reservation_allow, reason: 'sale' });
    journal.push(...(exit.lines as Line[]));
    const { rows: [issue] } = await tx.query(
      `insert into sales_issue_lines(company_id, source_type, party_id, item_id, warehouse_id, metres, covered_qty, covered_cost, pending_qty, pending_cost, cost_source, event_id, rolls)
       values ($1,'direct',$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10,$11,$12) returning id`,
      [c.companyId, party.id, l.item_id, wh.id, l.metres!.toString(), exit.covered.toString(), exit.coveredCost.toString(), exit.uncovered.toString(), exit.uncoveredCost.toString(),
        exit.source, exit.eventId, JSON.stringify(exit.rolls.map((r: any) => ({ roll_id: r.roll_id, metres: metresText(r.metres) })))]);
    l.issue_line_id = issue.id;
    // a reservation the sale used becomes used, roll by roll
    let used = 0n;
    for (const t of exit.rolls) {
      const rr = l.reservation_rows.find((x) => x.roll_id === t.roll_id);
      if (!rr) continue;
      const can = BigInt(rr.metres) - BigInt(rr.used) - BigInt(rr.released);
      const x = can < t.metres ? can : t.metres;
      if (x <= 0n) continue;
      await tx.query('update sales_reservation_rolls set used = used + $2::bigint where id = $1', [rr.id, x.toString()]);
      await tx.query('update sales_reservations set used = used + $2::bigint where id = $1', [rr.reservation_id, x.toString()]);
      used += x;
    }
    void used;
  }

  const terms = Number(party.terms_days ?? party.credit_days ?? 0);
  const due = blank(input.due_date) ? addDays(date, terms) : dateOf(input.due_date, 'due_date', 'تاريخ الاستحقاق');
  const netAll = sumBig(lines.map((l) => l.net)), vatAll = sumBig(lines.map((l) => l.vat));
  const orderIds = [...new Set(lines.map((l) => l.order_line_id).filter(Boolean))];
  const doc = await postDoc(tx, c, { kind: 'invoice', date, branchId, partyId: party.id, requestId: requestId ? `inv:${requestId}` : null,
    description: path === 'before' ? 'فاتورة قبل التسليم' : path === 'after' ? 'فاتورة عن تسليم سابق' : 'فاتورة مبيعات مع التسليم', lines: journal.filter(Boolean),
    payload: { request_hash: hash, path, invoice_type: invoiceType, export_invoice: !!input.export_invoice, currency, rate: rateText(rate), due_date: due, rep_id: blank(input.rep_id) ? null : Number(input.rep_id),
      gross_h: String(grossOrig), net_h: String(netAll), vat_h: String(vatAll), gross_sar_h: String(arSar), billing: bill.snapshot, ref: textOrNull(input.ref, 200, 'ref', 'مرجع العميل'),
      notes: textOrNull(input.notes, 2000, 'notes', 'الملاحظات'), tax_reason: input.tax_reason ?? null, header_discount: moneyText(header), order_line_ids: orderIds,
      delivery_part_ids: parts.map((p) => p.id), customer: { id: party.id, name: party.name, reference: party.reference },
      ...(quote ? { quote_id: quote.id, quote_root_id: quote.root_id, quote_ref: quote.reference } : {}) } });
  for (const [i, l] of lines.entries()) {
    const { rows: [il] } = await tx.query(
      `insert into sales_invoice_lines(company_id, document_id, line_no, path, kind, item_id, unit_snapshot, item_snapshot, contract_qty, base_metres, metres, price, discount_type, discount_value,
         discount, header_share, tax_definition_id, tax_snapshot, tax_inclusive, net, vat, revenue_account_id, order_line_id, delivery_line_id, issue_line_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::bigint,$13,$14::bigint,$15::bigint,$16::bigint,$17,$18,$19,$20::bigint,$21::bigint,$22,$23,$24,$25) returning id`,
      [c.companyId, doc.id, i + 1, l.path, l.kind, l.item_id, l.unit, l.item_snapshot, dec8Text(l.qty), dec8Text(l.base), l.metres?.toString() ?? null, l.price.toString(), l.discount_type,
        l.discount_value.toString(), l.discount.toString(), l.header_share.toString(), l.tax_definition_id, l.tax, l.inclusive, l.net.toString(), l.vat.toString(), l.revenue,
        l.order_line_id, l.delivery_line_id, l.issue_line_id]);
    if (l.issue_line_id) await tx.query('update sales_issue_lines set document_id = $2 where id = $1', [l.issue_line_id, doc.id]);
    if (l.delivery_line_id) await tx.query('update sales_delivery_lines set billed = true, unbilled_net = 0, unbilled_vat = 0 where id = $1', [l.delivery_line_id]);
    if (l.path === 'direct' && l.kind === 'fabric') await tx.query('update sales_invoice_lines set fulfilled_qty = contract_qty, fulfilled_metres = coalesce(metres, 0) where id = $1', [il.id]);
  }
  for (const p of parts) await tx.query('update sales_delivery_parts set invoice_document_id = $2 where id = $1', [p.id, doc.id]);
  await openRow(tx, c, { documentId: doc.id, partyId: party.id, kind: 'ar', base: arSar, accountId: customers,
    ...(currency === 'SAR' ? {} : { currency, original: grossOrig, rate }) });
  await tx.query(`update sal_open set due_date = $2 where document_id = $1 and kind = 'ar'`, [doc.id, due]);
  await taxRecord(tx, c, { id: doc.id, kind: 'invoice', date, gross: arSar, vat: toSar(vatAll), invoiceType });
  await audit(tx, c, 'sales.invoice', 'sal_document', doc.id, { after: { number: doc.number, path, gross: moneyText(grossOrig) } });
  // a cash sale: the invoice and its receipt in one transaction, the receivable settled once (FIN07)
  if (input.receipt?.parts?.length) {
    const r = input.receipt;
    await collect(tx, c, { date, branch_id: branchId, party_id: party.id, parts: r.parts, rep_id: r.rep_id, request_id: requestId ? `inv-rcp:${requestId}` : undefined,
      allocations: [{ sale_id: doc.id, amount: moneyText(cashNow < arSar ? cashNow : arSar) }], unallocated: cashNow > arSar ? 'advance' : undefined });
  }
  return readInvoice(tx, c, doc.id);
}

export async function readInvoice(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.*, e.number as entry_number, p.name as party_name, p.reference as party_reference, b.name as branch_name from sal_documents d
     left join journal_entries e on e.id = d.entry_id left join parties p on p.id = d.party_id left join branches b on b.id = d.branch_id
     where d.id = $1 and d.company_id = $2 and d.kind in ('invoice','sale','credit_note','debit_note')`, [id, c.companyId]);
  if (!d) fail('الفاتورة غير موجودة', 404);
  const { rows: lines } = await tx.query('select * from sales_invoice_lines where document_id = $1 order by line_no', [id]);
  const { rows: [open] } = await tx.query(`select remaining_base::text, remaining_original::text, currency, due_date from sal_open where document_id = $1 and kind = 'ar'`, [id]);
  const { rows: allocations } = await tx.query(
    `select a.*, s.number as source_number, s.kind as source_doc_kind, s.date from sales_allocations a join sal_documents s on s.id = a.source_document_id where a.target_document_id = $1 order by a.id`, [id]);
  const { rows: notes } = await tx.query(
    `select distinct d.id, d.kind, d.number, d.date from sales_note_lines n join sal_documents d on d.id = n.document_id where n.invoice_line_id = any($1::int[])
     union select d.id, d.kind, d.number, d.date from sal_documents d where d.company_id = $2 and d.kind in ('credit_note','debit_note') and (d.payload->>'invoice_id')::int = $3`,
    [lines.map((l) => l.id), c.companyId, id]);
  const { rows: dispatches } = await tx.query(`select id, reference, date from sales_dispatches where invoice_document_id = $1 order by id`, [id]);
  const { rows: deliveries } = await tx.query(
    `select distinct p.id, p.reference, p.date from sales_delivery_parts p where p.invoice_document_id = $1 or p.id in (select part_id from sales_delivery_lines where invoice_line_id = any($2::int[]))`,
    [id, lines.map((l) => l.id)]);
  const { rows: returns } = await tx.query(
    `select distinct r.id, r.reference, r.date from sales_returns r join sales_return_lines l on l.return_id = r.id where l.invoice_line_id = any($1::int[]) or r.invoice_document_id = $2`, [lines.map((l) => l.id), id]);
  const { rows: [taxDoc] } = await tx.query('select uuid, icv, hash, qr, status, invoice_type from sales_tax_documents where document_id = $1', [id]);
  const { rows: [wo] } = await tx.query('select id from sales_writeoffs where source_document_id = $1 limit 1', [id]);
  const gone = d.kind === 'invoice' ? await cancelledOf(tx, id) : null;
  const p = d.payload ?? {};
  const remaining = open ? BigInt(open.remaining_base) : 0n;
  const shaped = lines.map((l) => ({ ...lineOut({ ...l, qty: l.contract_qty }), path: l.path, metres: l.metres == null ? null : metresText(BigInt(l.metres)),
    fulfilled_qty: dec8Text(fromNumeric(l.fulfilled_qty)), dispatched_qty: dec8Text(fromNumeric(l.dispatched_qty)),
    to_execute: l.path === 'before' ? dec8Text(fromNumeric(l.contract_qty) - fromNumeric(l.dispatched_qty)) : '0',
    released_net: moneyText(BigInt(l.released_net)), credited_net: moneyText(BigInt(l.credited_net)), credited_vat: moneyText(BigInt(l.credited_vat)),
    order_line_id: l.order_line_id, delivery_line_id: l.delivery_line_id, issue_line_id: l.issue_line_id }));
  const why = (ok: boolean, msg: string) => (ok ? null : msg);
  const toExecute = shaped.some((l) => l.path === 'before' && fromNumeric(l.to_execute) > 0n);
  return {
    invoice: { id: d.id, kind: d.kind, number: d.number, date: day(d.date), branch_id: d.branch_id, branch_name: d.branch_name, party_id: d.party_id, party_name: d.party_name,
      party_reference: d.party_reference, entry_id: d.entry_id, entry_number: d.entry_number, path: p.path ?? p.mode ?? null, invoice_type: p.invoice_type ?? null, currency: p.currency ?? 'SAR',
      rate: p.rate ?? null, due_date: open?.due_date ? day(open.due_date) : p.due_date ?? null, rep_id: p.rep_id ?? null, ref: p.ref ?? null, notes: p.notes ?? null, billing: p.billing ?? null,
      quote: p.quote_id ? { id: p.quote_id, reference: p.quote_ref } : null,
      gross: p.gross_h ? moneyText(BigInt(p.gross_h)) : null, net: p.net_h ? moneyText(BigInt(p.net_h)) : null, vat: p.vat_h ? moneyText(BigInt(p.vat_h)) : null,
      gross_sar: p.gross_sar_h ? moneyText(BigInt(p.gross_sar_h)) : null, remaining: moneyText(remaining), remaining_original: open?.remaining_original ? moneyText(BigInt(open.remaining_original)) : null,
      paid: gone ? 'cancelled' : remaining === 0n ? 'paid' : allocations.length ? 'partial' : 'open', written_off: !!wo, cancelled: gone, tax_status: taxDoc?.status ?? null,
      tax_label: taxDoc ? (STATUS[taxDoc.status] ?? taxDoc.status) : null },
    lines: shaped, totals: totalsOf(lines.map((l) => ({ gross: roundRatio(fromNumeric(l.contract_qty) * BigInt(l.price), D), discount: BigInt(l.discount), header_share: BigInt(l.header_share),
      net: BigInt(l.net), vat: BigInt(l.vat), tax: l.tax_snapshot, unit: l.unit_snapshot, qty: fromNumeric(l.contract_qty), base: l.base_metres == null ? null : fromNumeric(l.base_metres) }))),
    allocations: allocations.map((a) => ({ ...a, amount: moneyText(BigInt(a.amount)), reversed: moneyText(BigInt(a.reversed)), date: day(a.date) })),
    notes: notes.map((n) => ({ ...n, date: day(n.date) })), dispatches: dispatches.map((x) => ({ ...x, date: day(x.date) })), deliveries: deliveries.map((x) => ({ ...x, date: day(x.date) })),
    returns: returns.map((x) => ({ ...x, date: day(x.date) })), tax: taxDoc ?? null,
    can: {
      dispatch: why(toExecute, (p.path ?? '') === 'before' ? 'اكتمل صرف البضاعة' : 'الفاتورة المباشرة أو عن تسليم سابق لها سجل خروجها'),
      receipt: why(remaining > 0n, 'لا مبلغ قابل للتخصيص'), credit_note: why(!wo, 'الفاتورة مشطوبة؛ تصحيحها من سجل الشطب'),
      return: why(shaped.some((l) => l.issue_line_id) || deliveries.length > 0, 'لا كمية مسلمة قابلة للرد'),
      // a deleted invoice takes no further step
      ...(gone ? { dispatch: 'الفاتورة محذوفة', receipt: 'الفاتورة محذوفة', credit_note: 'الفاتورة محذوفة', return: 'الفاتورة محذوفة' } : {}),
    },
  };
}

// Deleting an invoice from the list (2026-11-18). Only an invoice nothing has touched yet: no payment or allocation,
// note, return, dispatch or write-off, not from a sales order, and not sent to the authority. It is cancelled, never
// erased: sold metres come back to stock on the rolls they left (a return document at the exit's cost), the rest of
// its entry is mirrored, the receivable closes, a billed delivery becomes unbilled again, and the document leaves the
// invoice lists as «cancelled_invoice». Anything already touched is corrected by a credit note or return instead.
export async function cancelInvoice(tx: Tx, c: Ctx, id: number, input: any = {}) {
  requireWrite(c);
  const { rows: [d] } = await tx.query('select * from sal_documents where id = $1 and company_id = $2', [id, c.companyId]);
  if (!d) fail('الفاتورة غير موجودة', 404);
  if (d.kind !== 'invoice') fail('يحذف من هنا فاتورة المبيعات فقط', 409, { code: 'business_rule' });
  // the receivable row is the invoice's lock (the document itself is read-only): two deletions or a deletion and a
  // receipt at the same time wait for each other here
  const { rows: [open] } = await tx.query(`select remaining_base::text from sal_open where document_id = $1 and kind = 'ar' for update`, [id]);
  if (await cancelledOf(tx, id)) fail('الفاتورة محذوفة سابقًا', 409, { code: 'duplicate' });
  const reason = textOrNull(input.reason, 500, 'reason', 'سبب الحذف') ?? 'حذف الفاتورة';
  const p = d.payload ?? {};
  const date = day(d.date)!;
  const stop = (msg: string) => fail(msg, 409, { code: 'business_rule' });
  const { rows: lines } = await tx.query('select * from sales_invoice_lines where document_id = $1 order by line_no for update', [id]);
  if (lines.some((l) => l.order_line_id)) stop('الفاتورة من أمر بيع؛ صححها بإشعار دائن أو مرتجع بدل الحذف');
  const { rows: [t] } = await tx.query('select status, chain_icv from sales_tax_documents where document_id = $1 for update', [id]);
  // an invoice the authority rejected was never accepted as issued: it is cancelled here and issued again correctly.
  // One the authority accepted (or may have — no answer yet) is corrected only by a credit note.
  if (t && t.status !== 'rejected' && (t.status !== 'internal' || t.chain_icv != null)) stop('أُرسلت الفاتورة للهيئة؛ لا تحذف — صححها بإشعار دائن');
  const { rows: [alloc] } = await tx.query('select count(*)::int as n from sales_allocations where target_document_id = $1 and amount > reversed', [id]);
  if (alloc.n > 0 || (open && p.gross_sar_h && BigInt(open.remaining_base) !== BigInt(p.gross_sar_h))) stop('على الفاتورة سداد أو تخصيص؛ اعكس سند القبض أولًا ثم احذف');
  if (lines.some((l) => BigInt(l.credited_net) > 0n || BigInt(l.credited_vat) > 0n)) stop('على الفاتورة إشعار دائن أو مدين؛ لا تحذف');
  const ids = lines.map((l) => l.id);
  const { rows: [notes] } = await tx.query(
    `select (select count(*) from sales_note_lines where invoice_line_id = any($1::int[]))::int + (select count(*) from sal_documents where company_id = $2 and kind in ('credit_note','debit_note') and (payload->>'invoice_id')::int = $3)::int as n`,
    [ids, c.companyId, id]);
  if (notes.n > 0) stop('على الفاتورة إشعار دائن أو مدين؛ لا تحذف');
  const { rows: [rets] } = await tx.query('select count(*)::int as n from sales_return_lines where invoice_line_id = any($1::int[])', [ids]);
  if (rets.n > 0) stop('على الفاتورة مرتجع؛ صححها بإشعار دائن');
  const { rows: [disp] } = await tx.query('select count(*)::int as n from sales_dispatches where invoice_document_id = $1', [id]);
  if (disp.n > 0 || lines.some((l) => fromNumeric(l.dispatched_qty) > 0n)) stop('صُرفت بضاعة على الفاتورة؛ صححها بمرتجع');
  const { rows: [wo] } = await tx.query('select count(*)::int as n from sales_writeoffs where source_document_id = $1', [id]);
  if (wo.n > 0) stop('الفاتورة مشطوبة؛ تصحيحها من سجل الشطب');

  // sold metres back to stock, warehouse by warehouse, through the return engine (rolls and exit cost as they left)
  const { rows: issues } = await tx.query(`select * from sales_issue_lines where document_id = $1 and metres > returned order by id`, [id]);
  const byWh = new Map<number, any[]>();
  for (const i of issues) byWh.set(i.warehouse_id, [...(byWh.get(i.warehouse_id) ?? []), i]);
  const returns: any[] = [];
  const stockAccounts = new Set<number>();
  for (const [wh, list] of byWh) {
    const r: any = await receiveReturn(tx, c, { date, warehouse_id: wh, invoice_id: id, reason: `حذف فاتورة المبيعات ${d.number} — ${reason}`.slice(0, 1000),
      lines: list.map((i) => ({ issue_line_id: i.id, metres: metresText(BigInt(i.metres) - BigInt(i.returned)), condition: 'sound' })) });
    const rid = r.ret.id;
    // the return settles the invoice line itself: nothing waits for a credit note
    await tx.query('update sales_return_lines set settled_net = net, settled_vat = vat where return_id = $1', [rid]);
    const { rows: acc } = await tx.query(
      `select distinct l.account_id from sales_returns s join sal_documents x on x.id = s.document_id join journal_lines l on l.entry_id = x.entry_id where s.id = $1`, [rid]);
    for (const a of acc) stockAccounts.add(a.account_id);
    returns.push({ id: rid, reference: r.ret.reference });
  }
  if (issues.length) for (const k of ['cogs', 'pending_cogs']) { const a = await roleIfReady(tx, c, k, date); if (a) stockAccounts.add(a); }

  // the mirror of the invoice's own entry, less the stock exit the return already put back
  let entryNumber: number | null = null, entryId: number | null = null;
  if (d.entry_id) {
    const { rows: ol } = await tx.query('select account_id, debit::text, credit::text, party_id, cost_center_id, branch_id from journal_lines where entry_id = $1 order by line_no', [d.entry_id]);
    const keep = ol.filter((l) => !stockAccounts.has(l.account_id));
    if (keep.length) {
      const posted = await postOwnedEntry(tx, c, {
        date, description: `حذف فاتورة مبيعات ${d.number} — ${reason}`.slice(0, 500), purpose: 'normal', branch_id: d.branch_id,
        // a whole mirror links to the invoice entry as its reversal; with the stock part left to the return it stands alone
        reference: `cancel:${d.number}`, ...(keep.length === ol.length ? { reverses_entry_id: d.entry_id } : {}),
        lines: keep.map((l) => ({ account_id: l.account_id, debit: Number(l.credit) ? l.credit : null, credit: Number(l.debit) ? l.debit : null,
          party_id: l.party_id, cost_center_id: l.cost_center_id, branch_id: l.branch_id })),
      }, { origin: 'invoice' });
      entryNumber = posted.number; entryId = posted.id;
    }
  }
  await tx.query(`update sal_open set remaining_base = 0, remaining_original = case when remaining_original is null then null else 0 end where document_id = $1 and kind = 'ar'`, [id]);
  // a delivery billed by this invoice waits for its invoice again
  for (const l of lines) if (l.delivery_line_id) await tx.query('update sales_delivery_lines set billed = false, unbilled_net = $2::bigint, unbilled_vat = $3::bigint where id = $1', [l.delivery_line_id, l.net, l.vat]);
  await tx.query('update sales_delivery_parts set invoice_document_id = null where invoice_document_id = $1', [id]);
  if (t) await tx.query(`update sales_tax_documents set status = 'cancelled' where document_id = $1`, [id]);
  await tx.query(`insert into sales_invoice_cancellations(company_id, document_id, reason, entry_id, returns, created_by) values ($1,$2,$3,$4,$5,$6)`,
    [c.companyId, id, reason, entryId, JSON.stringify(returns), c.userId]);
  await audit(tx, c, 'sales.invoice.cancel', 'sal_document', id, { reason, after: { entry_number: entryNumber, returns } });
  return { id, number: d.number, cancelled: true, entry_number: entryNumber, returns };
}

// the deletion of an invoice, if it was deleted (the document itself is never changed)
export async function cancelledOf(tx: Tx, id: number) {
  const { rows: [x] } = await tx.query(
    `select x.reason, x.created_at, u.full_name as by_name, e.number as entry_number from sales_invoice_cancellations x left join users u on u.id = x.created_by
     left join journal_entries e on e.id = x.entry_id where x.document_id = $1`, [id]);
  return x ? { reason: x.reason, at: x.created_at, by_name: x.by_name, entry_number: x.entry_number } : null;
}

// The printable shape of an engine invoice for the PDF renderer (the same layout as the older sale invoices).
export async function invoicePrint(tx: Tx, c: Ctx, id: number) {
  const r: any = await readInvoice(tx, c, id);
  const { rows: [d] } = await tx.query('select created_at, payload from sal_documents where id = $1', [id]);
  const i = r.invoice, b = i.billing ?? {}, p = d?.payload ?? {};
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const lines = r.lines.map((l: any) => ({ item_name: l.item_name, item_code: l.item_code, price: n(l.price), qty: n(l.qty), unit_name: l.unit_name,
    discount: n(l.discount) + n(l.header_share), net: n(l.net), vat_rate_pct: n(l.tax_snapshot?.rate), vat: n(l.vat), total: n(l.net) + n(l.vat) }));
  // a foreign-currency invoice shows its VAT in riyals too (article 53)
  const currency = i.currency ?? 'SAR';
  const vatH = p.vat_h ? BigInt(p.vat_h) : 0n;
  const vatSar = currency === 'SAR' || !i.rate ? vatH : convert(vatH, parseRate(String(i.rate)));
  const grossSar = p.gross_sar_h ? BigInt(p.gross_sar_h) : p.gross_h ? BigInt(p.gross_h) : 0n;
  const facts = await printFacts(tx, c, id, d?.created_at ?? null, grossSar, vatSar);
  return {
    kind: 'sale', number: `INV-${i.number}`, date: i.date, supply_date: i.date, created_at: d?.created_at, zatca: { type: i.invoice_type ?? 'standard' }, qr: facts.qr,
    seller_address: facts.seller_address, currency, rate: currency === 'SAR' ? null : i.rate, vat_sar: currency === 'SAR' ? null : n(moneyText(vatSar)),
    party_name: b.legalName || i.party_name, party_vat: b.taxField ?? null, party_cr: b.identifierNumber ?? null,
    party_address: [b.buildingNumber, b.street, b.district, b.city, b.postalCode].filter(Boolean).join('، '),
    payment_method: i.due_date ? 'credit' : 'cash',
    lines, discount: lines.reduce((s: number, l: any) => s + l.discount, 0), net: n(i.net), vat: n(i.vat), total: n(i.gross), notes: i.notes,
    cancelled: !!i.cancelled,
  };
}

// A customer credit or debit note as a printed tax document: it names the invoice it corrects and why (article 54).
export async function notePrint(tx: Tx, c: Ctx, id: number) {
  const r: any = await readNote(tx, c, id);
  const note = r.note;
  const { rows: [d] } = await tx.query('select created_at from sal_documents where id = $1', [id]);
  const { rows: [tax] } = await tx.query('select invoice_type from sales_tax_documents where document_id = $1', [id]);
  const orig: any = note.invoice_id ? await readInvoice(tx, c, Number(note.invoice_id)).catch(() => null) : null;
  const b = orig?.invoice?.billing ?? {};
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const lines = r.lines.map((l: any) => {
    const net = n(l.net), vat = n(l.vat);
    return { item_name: l.item_name ?? (note.kind === 'credit_note' ? 'تخفيض قيمة' : 'زيادة قيمة'), price: net, qty: 1, unit_name: '', discount: 0, net,
      vat_rate_pct: n(l.tax_snapshot?.rate ?? (net ? Math.round((vat / net) * 10000) / 100 : 0)), vat, total: net + vat };
  });
  const net = lines.reduce((s: number, l: any) => s + l.net, 0), vat = lines.reduce((s: number, l: any) => s + l.vat, 0);
  const h = (x: number) => BigInt(Math.round(x * 100));
  const facts = await printFacts(tx, c, id, d?.created_at ?? null, h(net + vat), h(vat));
  return {
    kind: 'sale_return', notice: note.kind === 'credit_note' ? 'credit' : 'debit', notice_reason: note.reason || (note.kind === 'credit_note' ? 'تصحيح' : 'تعديل'),
    number: `${note.kind === 'credit_note' ? 'CN' : 'DN'}-${note.number}`, date: note.date, supply_date: orig?.invoice?.date ?? null, created_at: d?.created_at,
    zatca: { type: tax?.invoice_type ?? orig?.invoice?.invoice_type ?? 'standard' }, qr: facts.qr, seller_address: facts.seller_address, currency: 'SAR',
    original_invoice_number: note.invoice_number ? `INV-${note.invoice_number}` : null, original_invoice_date: orig?.invoice?.date ?? null,
    party_name: b.legalName || note.party_name, party_vat: b.taxField ?? null, party_cr: b.identifierNumber ?? null,
    party_address: [b.buildingNumber, b.street, b.district, b.city, b.postalCode].filter(Boolean).join('، '),
    lines, discount: 0, net, vat, total: net + vat, notes: null,
  };
}

// One payment state per invoice for the list: deleted, paid, partly paid, overdue (past due, nothing or part paid) or unpaid.
function payState(cancelled: boolean, gross: bigint | null, remaining: bigint, due: string | null) {
  if (cancelled) return 'cancelled';
  if (remaining <= 0n) return 'paid';
  if (due && due < today()) return 'overdue';
  return gross != null && remaining < gross ? 'partial' : 'open';
}

export async function listInvoices(tx: Tx, c: Ctx, q: { q?: string; party_id?: string; path?: string; status?: string; from?: string; to?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.number, d.date, d.kind, d.payload, d.created_at, d.party_id, p.name as party_name, b.name as branch_name, o.remaining_base::text as remaining, o.due_date,
       t.status as tax_status, r.name as rep_name, x.reason as cancel_reason
     from sal_documents d left join parties p on p.id = d.party_id left join branches b on b.id = d.branch_id
     left join sales_invoice_cancellations x on x.document_id = d.id
     left join sal_open o on o.document_id = d.id and o.kind = 'ar' left join sales_tax_documents t on t.document_id = d.id
     left join sales_reps r on r.id = (d.payload->>'rep_id')::int
     where d.company_id = $1 and d.kind in ('invoice','sale') and ($2::text is null or d.number::text = $2 or p.name ilike '%' || $2 || '%' or d.payload->>'ref' ilike '%' || $2 || '%')
       and ($3::int is null or d.party_id = $3) and ($4::date is null or d.date >= $4) and ($5::date is null or d.date <= $5)
     order by d.date desc, d.id desc limit ${cap(300)}`,
    [c.companyId, q.q?.trim() || null, q.party_id ? Number(q.party_id) : null, q.from || null, q.to || null]);
  const engine = rows.map((r) => {
    const p = r.payload ?? {};
    const gross = p.gross_h ? BigInt(p.gross_h) : p.gross ? money(p.gross, 'g', 'g') : null;
    const remaining = r.remaining == null ? 0n : BigInt(r.remaining);
    return { source: 'engine', id: r.id, number: r.number, date: day(r.date), party_id: r.party_id, party_name: r.party_name, branch_name: r.branch_name, currency: p.currency ?? 'SAR',
      path: p.path ?? p.mode ?? null, invoice_type: p.invoice_type ?? p.billing?.invoiceType ?? null, net: p.net_h ? moneyText(BigInt(p.net_h)) : p.net ?? null,
      vat: p.vat_h ? moneyText(BigInt(p.vat_h)) : null, gross: gross == null ? null : moneyText(gross), remaining: moneyText(remaining), due_date: day(r.due_date),
      status: payState(r.cancel_reason != null, gross == null ? null : (p.gross_sar_h ? BigInt(p.gross_sar_h) : gross), remaining, day(r.due_date)),
      paid_amount: moneyText(gross == null ? 0n : (p.gross_sar_h ? BigInt(p.gross_sar_h) : gross) - remaining), tax_status: r.tax_status ?? null, rep_name: r.rep_name,
      cancel_reason: r.cancel_reason ?? null };
  });
  const { rows: legacy } = await tx.query(
    `select i.id, i.number, i.date, i.party_id, p.name as party_name, b.name as branch_name, i.subtotal::text, i.vat::text, i.total::text, i.paid::text, i.payment_method, i.zatca_status
     from invoices i left join parties p on p.id = i.party_id left join branches b on b.id = i.branch_id
     where i.company_id = $1 and i.kind = 'sale' and ($2::int is null or i.party_id = $2) and ($3::date is null or i.date >= $3) and ($4::date is null or i.date <= $4)
     order by i.date desc, i.id desc limit ${cap(200)}`, [c.companyId, q.party_id ? Number(q.party_id) : null, q.from || null, q.to || null]).catch(() => ({ rows: [] as any[] }));
  const older = legacy.map((r) => ({ source: 'legacy', id: r.id, number: r.number, date: day(r.date), party_id: r.party_id, party_name: r.party_name, branch_name: r.branch_name, currency: 'SAR', path: 'direct',
    invoice_type: null, net: moneyText(BigInt(r.subtotal)), vat: moneyText(BigInt(r.vat)), gross: moneyText(BigInt(r.total)),
    remaining: moneyText(r.payment_method === 'cash' ? 0n : BigInt(r.total) - BigInt(r.paid)), due_date: null,
    status: payState(false, BigInt(r.total), r.payment_method === 'cash' ? 0n : BigInt(r.total) - BigInt(r.paid), null),
    paid_amount: moneyText(r.payment_method === 'cash' ? BigInt(r.total) : BigInt(r.paid)),
    tax_status: r.zatca_status, rep_name: null }));
  // «open» asks for everything still owed: unpaid, partly paid and overdue
  const want = (st: string) => !q.status || (q.status === 'open' ? ['open', 'partial', 'overdue'].includes(st) : st === q.status);
  return [...engine, ...older].filter((r) => (!q.path || r.path === q.path) && want(r.status));
}

// ================================================================ notes and corrections (FIN09, FIN09.2)

export async function postNote(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'note', requestId, hash);
  if (prior) return readNote(tx, c, prior);
  const kind = input.kind === 'debit' ? 'debit' : 'credit';
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const reason = textOrNull(input.reason, 1000, 'reason', 'سبب الإشعار');
  if (!reason) bad('reason', 'أدخل سبب الإشعار');
  const linesIn: any[] = Array.isArray(input.lines) ? input.lines.filter((l: any) => !blank(l.net)) : [];
  if (!linesIn.length) bad('lines', 'حدد بنود الإشعار ومقابلها');
  const journal: Line[] = [];
  const noteLines: any[] = [];
  let partyId: number | null = null, branchId: number | null = null, invoiceId: number | null = null;
  const taxEligible = input.tax_eligible === true;
  let arCredit = 0n, arDebit = 0n, unbilledCredit = 0n;
  for (const [i, l] of linesIn.entries()) {
    const f = `lines.${i}`;
    const net = money(l.net, `${f}.net`, 'الصافي', { positive: true });
    let rl: any = null, il: any = null, dl: any = null;
    if (!blank(l.return_line_id)) {
      ({ rows: [rl] } = await tx.query('select r.*, x.party_id, x.branch_id from sales_return_lines r join sales_returns x on x.id = r.return_id where r.id = $1 and r.company_id = $2 for update of r', [Number(l.return_line_id), c.companyId]));
      if (!rl) bad(`${f}.return_line_id`, 'سطر المرتجع غير موجود');
      if (rl.invoice_line_id) ({ rows: [il] } = await tx.query('select l.*, d.party_id, d.branch_id from sales_invoice_lines l join sal_documents d on d.id = l.document_id where l.id = $1 for update of l', [rl.invoice_line_id]));
      else if (rl.delivery_line_id) ({ rows: [dl] } = await tx.query('select l.*, p.party_id, p.branch_id from sales_delivery_lines l join sales_delivery_parts p on p.id = l.part_id where l.id = $1 for update of l', [rl.delivery_line_id]));
    } else if (!blank(l.invoice_line_id)) {
      ({ rows: [il] } = await tx.query('select l.*, d.party_id, d.branch_id from sales_invoice_lines l join sal_documents d on d.id = l.document_id where l.id = $1 and l.company_id = $2 for update of l', [Number(l.invoice_line_id), c.companyId]));
      if (!il) bad(`${f}.invoice_line_id`, 'سطر الفاتورة غير موجود');
      if (await cancelledOf(tx, il.document_id)) fail('الفاتورة محذوفة؛ لا يصدر عليها إشعار', 409, { code: 'business_rule' });
    } else if (!blank(l.delivery_line_id)) {
      ({ rows: [dl] } = await tx.query('select l.*, p.party_id, p.branch_id from sales_delivery_lines l join sales_delivery_parts p on p.id = l.part_id where l.id = $1 and l.company_id = $2 for update of l', [Number(l.delivery_line_id), c.companyId]));
      if (!dl) bad(`${f}.delivery_line_id`, 'سطر التسليم غير موجود');
    } else bad(`${f}.invoice_line_id`, 'حدد أصل الإشعار: سطر فاتورة أو مرتجع أو تسليم غير مفوتر');
    const src = il ?? dl ?? rl;
    if (partyId != null && src.party_id !== partyId) fail('بنود الإشعار لعملاء مختلفين', 409, { code: 'business_rule' });
    partyId = src.party_id; branchId = src.branch_id;
    if (il) {
      if (invoiceId != null && il.document_id !== invoiceId) fail('الإشعار لفاتورة واحدة', 409, { code: 'business_rule' });
      invoiceId = il.document_id;
      const rateBp = rateBpOf(il.tax_snapshot);
      const vat = blank(l.vat) ? roundRatio(net * rateBp, 10_000n) : money(l.vat, `${f}.vat`, 'الضريبة');
      const out = il.tax_snapshot?.output_account_id ?? await salesAccount(tx, c, 'output_vat', date);
      const service = il.kind === 'service';
      if (kind === 'credit') {
        if (BigInt(il.credited_net) + net > BigInt(il.net) && !rl) fail(`الإشعار يتجاوز صافي السطر ${moneyText(BigInt(il.net) - BigInt(il.credited_net))}`, 409, { code: 'insufficient_remaining' });
        if (BigInt(il.credited_vat) + vat > BigInt(il.vat)) fail('ضريبة الإشعار تتجاوز ضريبة السطر الأصلية', 409, { code: 'insufficient_remaining' });
        if (rl && (net > BigInt(rl.net) - BigInt(rl.settled_net) || vat > BigInt(rl.vat) - BigInt(rl.settled_vat))) fail(`الإشعار يتجاوز المقابل غير المسوى للمرتجع ${moneyText(BigInt(rl.net) - BigInt(rl.settled_net))}`, 409, { code: 'insufficient_remaining' });
        let target: 'revenue' | 'contract' = 'revenue', account: number;
        if (il.path === 'before') {
          const fulfilled = fromNumeric(il.fulfilled_qty), whole = fromNumeric(il.contract_qty);
          if (fulfilled === 0n) { target = 'contract'; account = await salesAccount(tx, c, 'contract_liability', date); }
          else if (fulfilled < whole) fail('سطر فوتر قبل التسليم وسُلم جزئيًا؛ أكمل التسليم أو صحح من المرتجع', 409, { code: 'business_rule' });
          else account = await salesAccount(tx, c, rl ? (service ? 'service_return' : 'sales_return') : (service ? 'service_return' : 'allowance'), date);
        } else account = await salesAccount(tx, c, rl ? (service ? 'service_return' : 'sales_return') : (service ? 'service_return' : 'allowance'), date);
        journal.push(side(account!, net, 0n)!);
        if (vat > 0n) journal.push(side(out, vat, 0n)!);
        arCredit += net + vat;
        noteLines.push({ invoice_line_id: il.id, return_line_id: rl?.id ?? null, delivery_line_id: null, target, account_id: account!, net, vat });
        await tx.query('update sales_invoice_lines set credited_net = credited_net + $2::bigint, credited_vat = credited_vat + $3::bigint where id = $1', [il.id, net.toString(), vat.toString()]);
      } else {
        // a higher consideration: revenue when fulfilled, contract liability while the goods wait (FIN09 FN04)
        const before = il.path === 'before' && fromNumeric(il.fulfilled_qty) < fromNumeric(il.contract_qty);
        const account = before ? await salesAccount(tx, c, 'contract_liability', date) : (il.revenue_account_id ?? await revenueAccount(tx, c, il.item_snapshot ?? {}, date));
        journal.push(side(account, 0n, net)!);
        if (vat > 0n) journal.push(side(out, 0n, vat)!);
        arDebit += net + vat;
        noteLines.push({ invoice_line_id: il.id, return_line_id: null, delivery_line_id: null, target: before ? 'contract' : 'revenue', account_id: account, net, vat });
      }
      if (rl) await tx.query('update sales_return_lines set settled_net = settled_net + $2::bigint, settled_vat = settled_vat + $3::bigint where id = $1', [rl.id, net.toString(), vat.toString()]);
    } else {
      // an unbilled right recognised at delivery is corrected at its source; no invoice is invented (FIN09.2)
      if (kind === 'debit') fail('زيادة مقابل تسليم غير مفوتر تتم في فاتورته', 409, { code: 'business_rule' });
      const { rows: [ol] } = await tx.query('select tax_snapshot from sales_order_lines where id = $1', [dl.order_line_id]);
      const vat = blank(l.vat) ? roundRatio(net * rateBpOf(ol?.tax_snapshot), 10_000n) : money(l.vat, `${f}.vat`, 'الضريبة');
      if (vat > 0n && !taxEligible) fail('تصحيح الضريبة يحتاج استيفاء شروطه ومستنده؛ صحح الصافي وحده أو أكمل الأهلية', 409, { code: 'business_rule' });
      if (net > BigInt(dl.unbilled_net) || vat > BigInt(dl.unbilled_vat)) fail(`التصحيح يتجاوز الحق غير المفوتر ${moneyText(BigInt(dl.unbilled_net))}`, 409, { code: 'insufficient_remaining' });
      if (rl && (net > BigInt(rl.net) - BigInt(rl.settled_net))) fail('التصحيح يتجاوز مقابل المرتجع غير المسوى', 409, { code: 'insufficient_remaining' });
      const account = await salesAccount(tx, c, rl ? 'sales_return' : 'allowance', date);
      journal.push(side(account, net, 0n)!);
      if (vat > 0n) journal.push(side(ol?.tax_snapshot?.output_account_id ?? await salesAccount(tx, c, 'output_vat', date), vat, 0n)!);
      unbilledCredit += net + vat;
      noteLines.push({ invoice_line_id: null, return_line_id: rl?.id ?? null, delivery_line_id: dl.id, target: 'unbilled', account_id: account, net, vat });
      await tx.query('update sales_delivery_lines set unbilled_net = unbilled_net - $2::bigint, unbilled_vat = unbilled_vat - $3::bigint where id = $1', [dl.id, net.toString(), vat.toString()]);
      if (rl) await tx.query('update sales_return_lines set settled_net = settled_net + $2::bigint, settled_vat = settled_vat + $3::bigint where id = $1', [rl.id, net.toString(), vat.toString()]);
    }
  }
  const party = await customerFor(tx, c, partyId, { fresh: false });
  if (invoiceId) {
    const { rows: [wo] } = await tx.query('select id from sales_writeoffs where source_document_id = $1 limit 1', [invoiceId]);
    if (wo) fail('الفاتورة مشطوبة؛ تصحيح المقابل بعد الشطب من معالج سجل الشطب لا ينشئ حق رد', 409, { code: 'business_rule' });
  }
  let toCredit = 0n;
  let arAccount: number | null = null;
  if (arCredit > 0n) {
    // the note reduces what the invoice still owes; what was already paid becomes a right to refund (FN03)
    const ar = await lockOpen(tx, c, invoiceId!, 'ar');
    if (ar.currency && ar.currency !== 'SAR') fail('إشعار فاتورة بعملة أجنبية غير متاح في هذه النسخة', 409, { code: 'business_rule' });
    const open = BigInt(ar.remaining_base);
    const take = arCredit < open ? arCredit : open;
    arAccount = await partyControl(tx, c, party.id, ar.account_id);
    if (take > 0n) { journal.push(side(arAccount, 0n, take, party.id)!); await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, take.toString()]); }
    toCredit = arCredit - take;
    if (toCredit > 0n) journal.push(side(await salesAccount(tx, c, 'credit', date), 0n, toCredit, party.id)!);
  }
  if (unbilledCredit > 0n) journal.push(side(await salesAccount(tx, c, 'unbilled', date), 0n, unbilledCredit, party.id)!);
  if (arDebit > 0n) { arAccount = await partyControl(tx, c, party.id); journal.push(side(arAccount, arDebit, 0n, party.id)!); }
  const docKind = kind === 'credit' ? 'credit_note' : 'debit_note';
  const doc = await postDoc(tx, c, { kind: docKind, date, branchId: branchId!, partyId: party.id, requestId: requestId ? `note:${requestId}` : null,
    description: `${kind === 'credit' ? 'إشعار دائن' : 'إشعار مدين'}: ${reason}`, lines: journal,
    payload: { request_hash: hash, invoice_id: invoiceId, reason, return_id: input.return_id ?? null, gross_h: String(arCredit + arDebit + unbilledCredit),
      net_h: String(sumBig(noteLines.map((n) => n.net))), vat_h: String(sumBig(noteLines.map((n) => n.vat))), credit_h: String(toCredit), tax_eligible: taxEligible } });
  for (const n of noteLines) await tx.query(
    `insert into sales_note_lines(company_id, document_id, invoice_line_id, return_line_id, delivery_line_id, target, account_id, net, vat) values ($1,$2,$3,$4,$5,$6,$7,$8::bigint,$9::bigint)`,
    [c.companyId, doc.id, n.invoice_line_id, n.return_line_id, n.delivery_line_id, n.target, n.account_id, n.net.toString(), n.vat.toString()]);
  if (toCredit > 0n) await openRow(tx, c, { documentId: doc.id, partyId: party.id, kind: 'credit', base: toCredit });
  if (arDebit > 0n) {
    await openRow(tx, c, { documentId: doc.id, partyId: party.id, kind: 'ar', base: arDebit, accountId: arAccount! });
    await tx.query(`update sal_open set due_date = $2 where document_id = $1 and kind = 'ar'`, [doc.id, date]);
  }
  // a note is of the same type as the invoice it corrects (a simplified invoice is corrected by a simplified note)
  const { rows: [origTax] } = invoiceId ? await tx.query('select invoice_type from sales_tax_documents where document_id = $1', [invoiceId]) : { rows: [] as any[] };
  if (sumBig(noteLines.map((n) => n.vat)) > 0n || invoiceId) await taxRecord(tx, c, { id: doc.id, kind: docKind, date, gross: arCredit + arDebit + unbilledCredit,
    vat: sumBig(noteLines.map((n) => n.vat)), invoiceType: origTax?.invoice_type ?? 'standard', original: invoiceId });
  await audit(tx, c, `sales.${docKind}`, 'sal_document', doc.id, { reason });
  return readNote(tx, c, doc.id);
}

export async function readNote(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.*, e.number as entry_number, p.name as party_name, inv.number as invoice_number from sal_documents d left join journal_entries e on e.id = d.entry_id
     left join parties p on p.id = d.party_id left join sal_documents inv on inv.id = (d.payload->>'invoice_id')::int
     where d.id = $1 and d.company_id = $2 and d.kind in ('credit_note','debit_note')`, [id, c.companyId]);
  if (!d) fail('الإشعار غير موجود', 404);
  const { rows: lines } = await tx.query(
    `select n.*, d.code as account_code, d.name as account_name, il.item_snapshot, il.tax_snapshot from sales_note_lines n left join account_definitions d on d.account_id = n.account_id and d.valid_to is null
     left join sales_invoice_lines il on il.id = n.invoice_line_id where n.document_id = $1 order by n.id`, [id]);
  const { rows: [credit] } = await tx.query(`select remaining_base::text from sal_open where document_id = $1 and kind = 'credit'`, [id]);
  const p = d.payload ?? {};
  return {
    note: { id: d.id, kind: d.kind, number: d.number, date: day(d.date), party_id: d.party_id, party_name: d.party_name, invoice_id: p.invoice_id ?? p.sale_id ?? null, invoice_number: d.invoice_number,
      reason: p.reason ?? null, entry_id: d.entry_id, entry_number: d.entry_number, gross: p.gross_h ? moneyText(BigInt(p.gross_h)) : null, credit: p.credit_h ? moneyText(BigInt(p.credit_h)) : '0.00',
      credit_open: credit ? moneyText(BigInt(credit.remaining_base)) : '0.00', note: 'الإشعار لا يعيد الأمتار؛ الكمية من استلام المرتجع' },
    lines: lines.map((n) => ({ ...n, net: moneyText(BigInt(n.net)), vat: moneyText(BigInt(n.vat)), item_name: n.item_snapshot?.name_ar ?? null })),
  };
}

export async function listNotes(tx: Tx, c: Ctx, q: { party_id?: string; kind?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.payload, p.name as party_name, inv.number as invoice_number,
       (select remaining_base from sal_open o where o.document_id = d.id and o.kind = 'credit')::text as credit_open
     from sal_documents d left join parties p on p.id = d.party_id left join sal_documents inv on inv.id = coalesce((d.payload->>'invoice_id')::int, (d.payload->>'sale_id')::int)
     where d.company_id = $1 and d.kind in ('credit_note','debit_note') and ($2::int is null or d.party_id = $2) and ($3::text is null or d.kind = $3)
     order by d.id desc limit ${cap(300)}`, [c.companyId, q.party_id ? Number(q.party_id) : null, q.kind || null]);
  return rows.map((r) => ({ id: r.id, kind: r.kind, number: r.number, date: day(r.date), party_name: r.party_name, invoice_number: r.invoice_number, reason: r.payload?.reason ?? null,
    gross: r.payload?.gross_h ? moneyText(BigInt(r.payload.gross_h)) : null, credit_open: r.credit_open == null ? '0.00' : moneyText(BigInt(r.credit_open)) }));
}

// ================================================================ customer credits, advances and refunds (FIN08, FIN09, FIN10)

// the open money sources of a customer for allocation or refund: advances (with their tax slices) and rights to refund
// Every customer's invoices still owed, oldest due first: the receipt voucher's invoice picker (2026-11-18). Picking one
// fills its customer and amount.
export async function openInvoices(tx: Tx, c: Ctx, q: { q?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select o.document_id, d.number, d.date, o.due_date, o.currency, o.remaining_base::text as remaining, d.party_id, p.name as party_name
     from sal_open o join sal_documents d on d.id = o.document_id join parties p on p.id = d.party_id
     where o.company_id = $1 and o.kind = 'ar' and o.remaining_base > 0 and d.kind in ('invoice','sale','opening_ar')
       and not exists (select 1 from sales_invoice_cancellations x where x.document_id = d.id)
       and ($2::text is null or d.number::text = $2 or p.name ilike '%' || $2 || '%')
     order by o.due_date nulls last, d.date, d.id limit 500`, [c.companyId, q.q?.trim() || null]);
  return rows.map((r) => ({ ...r, date: day(r.date), due_date: day(r.due_date), remaining: moneyText(BigInt(r.remaining)) }));
}

export async function customerSources(tx: Tx, c: Ctx, partyId: number) {
  requireRead(c);
  const { rows } = await tx.query(
    `select o.id, o.kind, o.document_id, d.number, d.kind as doc_kind, d.date, o.remaining_base::text as base, o.vat_remaining::text as vat
     from sal_open o join sal_documents d on d.id = o.document_id where o.company_id = $1 and o.party_id = $2 and o.kind in ('advance','credit') and (o.remaining_base > 0 or o.vat_remaining > 0)
     order by d.date, d.id`, [c.companyId, partyId]);
  const { rows: inv } = await tx.query(
    `select o.document_id, d.number, d.kind, d.date, o.remaining_base::text as remaining, o.remaining_original::text as remaining_original, o.due_date, o.currency
     from sal_open o join sal_documents d on d.id = o.document_id
     where o.company_id = $1 and o.party_id = $2 and o.kind = 'ar' and o.remaining_base > 0 order by o.due_date nulls last, d.date, d.id`, [c.companyId, partyId]);
  return {
    sources: rows.map((r) => ({ ...r, date: day(r.date), net: moneyText(BigInt(r.base)), vat: moneyText(BigInt(r.vat)), available: moneyText(BigInt(r.base) + BigInt(r.vat)) })),
    // a foreign invoice also shows what is left in its own currency (A11); its SAR figure is the book value
    invoices: inv.map((r) => ({ ...r, date: day(r.date), due_date: day(r.due_date), remaining: moneyText(BigInt(r.remaining)),
      remaining_original: r.currency && r.currency !== 'SAR' ? moneyText(BigInt(r.remaining_original ?? 0)) : null })),
  };
}

// a right to refund (21302) used on another invoice: no cash, no VAT, one amount (FIN10)
export async function applyCredit(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'capp', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const credit = await lockOpen(tx, c, Number(input.credit_document_id), 'credit');
  const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
  if (credit.party_id !== ar.party_id) fail('الحق والفاتورة لعميلين', 409, { code: 'business_rule' });
  // an allocation cannot come before what it joins: not before the الحق nor before the invoice (retest 2026-11-19:
  // entry 166 posted on 19 Nov for an advance of 1 Dec and an invoice of 22 Dec)
  {
    const { rows: dd } = await tx.query('select id, date::text as date from sal_documents where id = any($1::int[])', [[credit.document_id, ar.document_id]]);
    const of = (id: number) => dd.find((r) => r.id === id)?.date as string | undefined;
    const srcDate = of(credit.document_id), invDate = of(ar.document_id);
    if (srcDate && date < srcDate) fail(`تاريخ التخصيص ${date} يسبق تاريخ الحق ${srcDate}`, 409, { code: 'business_rule', field: 'date' });
    if (invDate && date < invDate) fail(`تاريخ التخصيص ${date} يسبق تاريخ الفاتورة ${invDate}`, 409, { code: 'business_rule', field: 'date' });
  }
  if (ar.currency && ar.currency !== 'SAR') fail('التخصيص على فاتورة بالريال', 409, { code: 'business_rule' });
  const amount = money(input.amount, 'amount', 'المبلغ', { positive: true });
  if (amount > BigInt(credit.remaining_base)) fail(`الحق المتاح ${moneyText(BigInt(credit.remaining_base))} فقط`, 409, { code: 'insufficient_remaining' });
  if (amount > BigInt(ar.remaining_base)) fail(`متبقي الفاتورة ${moneyText(BigInt(ar.remaining_base))} فقط`, 409, { code: 'insufficient_remaining' });
  const { rows: [doc0] } = await tx.query('select branch_id from sal_documents where id = $1', [ar.document_id]);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [credit.id, amount.toString()]);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, amount.toString()]);
  const doc = await postDoc(tx, c, { kind: 'allocation', date, branchId: doc0.branch_id, partyId: ar.party_id, requestId: requestId ? `capp:${requestId}` : null, description: 'تخصيص حق عميل لفاتورة',
    lines: [side(await salesAccount(tx, c, 'credit', date), amount, 0n, ar.party_id)!, side(await partyControl(tx, c, ar.party_id, ar.account_id), 0n, amount, ar.party_id)!],
    payload: { request_hash: hash, source: credit.document_id, target: ar.document_id, amount: moneyText(amount) } });
  await tx.query(`insert into sales_allocations(company_id, document_id, source_kind, source_document_id, target_document_id, amount) values ($1,$2,'credit',$3,$4,$5::bigint)`,
    [c.companyId, doc.id, credit.document_id, ar.document_id, amount.toString()]);
  return { ...doc, amount: moneyText(amount) };
}

// cash paid back to the customer from a right or an unused advance; an advance gives back its own net and VAT slices
export async function refundCustomer(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'rfd', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب الرد ومرجعه');
  const source = input.source === 'advance' ? 'advance' : 'credit';
  const row = await lockOpen(tx, c, Number(input.document_id), source);
  const amount = money(input.amount, 'amount', 'مبلغ الرد', { positive: true });
  const avail = BigInt(row.remaining_base) + BigInt(row.vat_remaining);
  if (amount > avail) fail(`المتاح للرد ${moneyText(avail)} فقط؛ الجزء المستهلك لا يرد`, 409, { code: 'insufficient_remaining' });
  // the account the money leaves is the user's choice; there is no hidden default cash box (A05)
  if (blank(input.cash_account_id)) bad('cash_account_id', 'اختر حساب البنك أو الصندوق الذي يُرد منه المبلغ');
  const cash = await cashAccount(tx, c, input.cash_account_id);
  const method = ['cash', 'transfer', 'cheque'].includes(String(input.method)) ? String(input.method) : 'transfer';
  const vat = source === 'advance' ? (amount >= avail ? BigInt(row.vat_remaining) : roundRatio(BigInt(row.vat_remaining) * amount, avail)) : 0n;
  const net = amount - vat;
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint, vat_remaining = vat_remaining - $3::bigint where id = $1', [row.id, net.toString(), vat.toString()]);
  const { rows: [src] } = await tx.query('select branch_id from sal_documents where id = $1', [row.document_id]);
  const lines: Line[] = [side(await salesAccount(tx, c, source === 'advance' ? 'advance' : 'credit', date), net, 0n, row.party_id)!];
  if (vat > 0n) lines.push(side(await salesAccount(tx, c, 'output_vat', date), vat, 0n)!);
  lines.push(side(cash, 0n, amount)!);
  const doc = await postDoc(tx, c, { kind: 'refund', date, branchId: src.branch_id, partyId: row.party_id, requestId: requestId ? `rfd:${requestId}` : null,
    description: source === 'advance' ? 'رد مقدم غير مستهلك للعميل' : 'رد مبلغ واجب الرد للعميل', lines,
    payload: { request_hash: hash, source, source_document_id: row.document_id, amount: moneyText(amount), net: moneyText(net), vat: moneyText(vat), reason,
      external_tax_ref: input.tax_document ?? null, ref: input.ref ?? null, method, cash_account_id: cash } });
  // the VAT given back on an advance is corrected by a tax document of its own, linked to the advance's (B07): an
  // internal record with its identity and status, never a typed reference standing in for it
  let taxDocument: any = null;
  if (vat > 0n) {
    const { rows: [orig] } = await tx.query('select invoice_type from sales_tax_documents where document_id = $1', [row.document_id]);
    taxDocument = await taxRecord(tx, c, { id: doc.id, kind: 'advance_refund_note', date, gross: amount, vat, invoiceType: orig?.invoice_type ?? 'standard', original: row.document_id });
    taxDocument = { ...taxDocument, status: 'internal', original_document_id: row.document_id };
  }
  return { ...doc, amount: moneyText(amount), net: moneyText(net), vat: moneyText(vat), tax_document: taxDocument };
}

// an advance received: its tax document, its order and its request are linked; the receivable stays at zero (FIN08)
export async function receiveAdvance(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  let request: any = null;
  if (!blank(input.request_doc_id)) {
    ({ rows: [request] } = await tx.query('select * from sales_advance_requests where id = $1 and company_id = $2 for update', [Number(input.request_doc_id), c.companyId]));
    if (!request) bad('request_doc_id', 'طلب الدفعة غير موجود');
    if (request.status !== 'open') fail('طلب الدفعة مقفول؛ لا يستورد مرة ثانية', 409, { code: 'duplicate' });
  }
  const saved = await postAdvance(tx, c, { ...input, party_id: input.party_id ?? request?.party_id, branch_id: input.branch_id ?? request?.branch_id });
  const { rows: [tdoc] } = await tx.query('select 1 from sales_tax_documents where document_id = $1', [saved.id]);
  if (!tdoc) {
    const { rows: [d] } = await tx.query('select payload, date from sal_documents where id = $1', [saved.id]);
    await taxRecord(tx, c, { id: saved.id, kind: 'advance', date: day(d.date)!, gross: money(d.payload.gross, 'g', 'g'), vat: money(d.payload.vat, 'v', 'v'), invoiceType: input.invoice_type ?? 'standard' });
  }
  if (request) await tx.query(`update sales_advance_requests set status = 'received', advance_document_id = $2 where id = $1`, [request.id, saved.id]);
  return saved;
}

export async function requestAdvance(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const branchId = await branchFor(tx, c, input.branch_id);
  const party = await customerFor(tx, c, input.party_id, { fresh: true, branchId });
  const amount = money(input.amount, 'amount', 'المبلغ', { positive: true });
  const { rows: [{ n }] } = await tx.query(`select count(*) + 1 as n from sales_advance_requests where company_id = $1`, [c.companyId]);
  const { rows: [r] } = await tx.query(
    `insert into sales_advance_requests(company_id, reference, date, party_id, branch_id, order_id, amount, currency, note, created_by) values ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10) returning *`,
    [c.companyId, `ADV-REQ-${String(n).padStart(4, '0')}`, date, party.id, branchId, blank(input.order_id) ? null : Number(input.order_id), amount.toString(),
      String(input.currency ?? 'SAR').toUpperCase(), textOrNull(input.note, 1000, 'note', 'الملاحظة'), c.userId]);
  return { ...r, date: day(r.date), amount: moneyText(BigInt(r.amount)), label: 'مطالبة دفعة مقدمة — ليست فاتورة ضريبية ولا قبضًا' };
}

export async function listAdvances(tx: Tx, c: Ctx, q: { party_id?: string } & PageQuery = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.number, d.date, d.kind, d.payload, p.name as party_name, o.remaining_base::text as net_left, o.vat_remaining::text as vat_left
     from sal_documents d join parties p on p.id = d.party_id left join sal_open o on o.document_id = d.id and o.kind = 'advance'
     where d.company_id = $1 and (d.kind = 'advance' or (d.kind = 'collection' and o.id is not null)) and ($2::int is null or d.party_id = $2) order by d.id desc limit ${cap(300)}`,
    [c.companyId, q.party_id ? Number(q.party_id) : null]);
  const { rows: reqs } = await tx.query(
    `select r.*, p.name as party_name from sales_advance_requests r join parties p on p.id = r.party_id where r.company_id = $1 and ($2::int is null or r.party_id = $2) order by r.id desc`,
    [c.companyId, q.party_id ? Number(q.party_id) : null]);
  const out = {
    advances: rows.map((r) => {
      const left = BigInt(r.net_left ?? 0) + BigInt(r.vat_left ?? 0);
      const gross = r.kind === 'advance' ? money(r.payload.gross, 'g', 'g') : money(r.payload.advance ?? '0', 'a', 'a');
      return { id: r.id, number: r.number, date: day(r.date), kind: r.kind, party_name: r.party_name, gross: moneyText(gross), net: r.payload.net ?? r.payload.advance, vat: r.payload.vat ?? '0.00',
        available: moneyText(left), status: left === 0n ? 'closed' : left < gross ? 'partial' : 'available' };
    }),
    requests: reqs.map((r) => ({ ...r, date: day(r.date), amount: moneyText(BigInt(r.amount)) })),
  };
  // a paged request (the advances screen) gets one page of the advances as `rows`; the requests stay whole
  return pageOf(q) ? { ...out, ...pageRows(out.advances, q) } : out;
}

// ================================================================ receipts: list, reversal, custody (FIN07, FIN12)

export async function listReceipts(tx: Tx, c: Ctx, q: { party_id?: string; rep_id?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select d.id, d.number, d.date, d.kind, d.payload, p.name as party_name, e.number as entry_number,
       (select json_agg(json_build_object('id', x.id, 'method', x.method, 'status', x.status, 'amount', x.amount::text, 'settled', x.settled::text, 'reversed', x.reversed::text, 'ref', x.provider_ref, 'rep_id', x.rep_id)) from sal_payments x where x.document_id = d.id) as parts
     from sal_documents d left join parties p on p.id = d.party_id left join journal_entries e on e.id = d.entry_id
     where d.company_id = $1 and d.kind in ('collection','confirm') and ($2::int is null or d.party_id = $2)
       and ($3::int is null or exists (select 1 from sal_payments x where x.document_id = d.id and x.rep_id = $3)) order by d.id desc limit ${cap(300)}`,
    [c.companyId, q.party_id ? Number(q.party_id) : null, q.rep_id ? Number(q.rep_id) : null]);
  const ids = [...new Set(rows.flatMap((r) => (r.payload?.allocations ?? []).map((x: any) => Number(x.id))))];
  const { rows: nums } = ids.length ? await tx.query('select id, number from sal_documents where id = any($1::int[])', [ids]) : { rows: [] as any[] };
  const numberOf = new Map(nums.map((n) => [n.id, n.number]));
  return rows.map((r) => ({ id: r.id, number: r.number, date: day(r.date), party_name: r.party_name, entry_number: r.entry_number,
    voided: (r.parts ?? []).some((p: any) => p.status === 'confirmed') && (r.parts ?? []).filter((p: any) => p.status === 'confirmed').every((p: any) => BigInt(p.reversed) >= BigInt(p.amount)),
    kind: r.kind,
    allocations: (r.payload?.allocations ?? []).map((x: any) => ({ ...x, invoice_number: numberOf.get(Number(x.id)) ?? null })), advance: r.payload?.advance ?? '0.00', pending: r.payload?.pending ?? '0.00',
    parts: (r.parts ?? []).map((p: any) => ({ ...p, amount: moneyText(BigInt(p.amount)), settled: moneyText(BigInt(p.settled)), reversed: moneyText(BigInt(p.reversed)) })),
    total: moneyText(sumBig((r.parts ?? []).filter((p: any) => p.status === 'confirmed').map((p: any) => BigInt(p.amount)))) }));
}

// A bounced cheque, a card chargeback or a reversed transfer: the customer's right reopens on the invoices the receipt
// settled, once and only for the reversed part; no sale, VAT or stock is touched (FIN07).
// «حذف السند» on the customer receipts list (2026-11-18): the whole voucher is undone at once. Its own entry is mirrored
// (cash or card back out, the receivables and any advance back in), every invoice it paid opens again by what it paid,
// and the advance it left is closed. Refused once the voucher was partly reversed, its card part settled by the
// provider, or its advance used: those are undone from where they happened.
export async function voidReceipt(tx: Tx, c: Ctx, id: number, input: any = {}) {
  requireWrite(c);
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب') ?? 'حذف السند';
  const { rows: pays } = await tx.query('select * from sal_payments where document_id = $1 and company_id = $2 order by id for update', [id, c.companyId]);
  const { rows: [d] } = await tx.query(`select * from sal_documents where id = $1 and company_id = $2 and kind = 'collection'`, [id, c.companyId]);
  if (!d) fail('سند القبض غير موجود', 404);
  const stop = (m: string) => fail(m, 409, { code: 'business_rule' });
  // a 2-place amount as text to halalas, without floating point
  const h = (v: unknown) => { const [w, f = ''] = String(v ?? '0').split('.'); return BigInt(w + (f + '00').slice(0, 2)); };
  const live = pays.filter((p) => p.status === 'confirmed');
  if (live.length && live.every((p) => BigInt(p.reversed) >= BigInt(p.amount))) stop('السند محذوف سابقًا');
  if (live.some((p) => BigInt(p.reversed) > 0n)) stop('سُجل على السند رد تحصيل جزئي؛ لا يحذف كاملًا');
  if (live.some((p) => BigInt(p.settled) > 0n)) stop('سُوّي جزء البطاقة مع المزود؛ اعكس التسوية أولًا');
  const { rows: allocs } = await tx.query(`select * from sales_allocations where document_id = $1 and source_kind = 'receipt' for update`, [id]);
  if (allocs.some((a) => BigInt(a.reversed) > 0n)) stop('عُكس جزء من تخصيص السند سابقًا؛ لا يحذف كاملًا');
  const { rows: [adv] } = await tx.query(`select * from sal_open where document_id = $1 and kind = 'advance' for update`, [id]);
  if (adv && BigInt(adv.remaining_base) !== h(d.payload?.advance)) stop('استُخدم المقدم الناتج عن السند؛ اعكس تخصيصه أولًا');
  const reopened: any[] = [];
  for (const a of allocs) {
    await tx.query(`update sal_open set remaining_base = remaining_base + $2::bigint where document_id = $1 and kind = 'ar'`, [a.target_document_id, a.amount]);
    await tx.query('update sales_allocations set reversed = amount where id = $1', [a.id]);
    reopened.push({ invoice: a.target_document_id, amount: moneyText(BigInt(a.amount)) });
  }
  if (adv) await tx.query('update sal_open set remaining_base = 0 where id = $1', [adv.id]);
  for (const p of live) {
    await tx.query('update sal_payments set reversed = amount where id = $1', [p.id]);
    if (p.method === 'rep' && p.rep_id) await tx.query(`insert into sales_custody(company_id, rep_id, document_id, kind, amount) values ($1,$2,$3,'deposit',$4::bigint)`,
      [c.companyId, p.rep_id, id, (-BigInt(p.amount)).toString()]);
  }
  const { rows: ol } = d.entry_id ? await tx.query('select account_id, debit::text, credit::text, party_id from journal_lines where entry_id = $1 order by line_no', [d.entry_id]) : { rows: [] as any[] };
  const lines = ol.map((l) => side(l.account_id, h(l.credit), h(l.debit), l.party_id ?? undefined)).filter(Boolean) as Line[];
  const doc = await postDoc(tx, c, { kind: 'receipt_reversal', date: day(d.date)!, branchId: d.branch_id, partyId: d.party_id, requestId: null,
    description: `حذف سند القبض ${d.number}: ${reason}`.slice(0, 500), lines, payload: { reversal_of: id, kind: 'void', reason, reopened } });
  await audit(tx, c, 'sales.receipt.void', 'sal_document', id, { reason, after: { reversal: doc.id, entry_number: doc.entry_number } });
  return { id, number: d.number, voided: true, entry_number: doc.entry_number, reopened };
}

// One customer receipt for viewing, editing and its PDF: what it paid (invoice by invoice), how, and any advance.
export async function readReceipt(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.*, p.name as party_name, b.name as branch_name, u.full_name as created_by_name, e.number as entry_number from sal_documents d
     left join parties p on p.id = d.party_id left join branches b on b.id = d.branch_id left join users u on u.id = d.created_by left join journal_entries e on e.id = d.entry_id
     where d.id = $1 and d.company_id = $2 and d.kind = 'collection'`, [id, c.companyId]);
  if (!d) fail('سند القبض غير موجود', 404);
  const { rows: parts } = await tx.query(
    `select x.id, x.method, x.status, x.amount::text, x.reversed::text, x.settled::text, x.provider_ref as ref, x.rep_id, x.account_id, a.code as account_code, a.name as account_name
     from sal_payments x left join account_definitions a on a.account_id = x.account_id and a.valid_to is null where x.document_id = $1 order by x.id`, [id]);
  const { rows: allocs } = await tx.query(
    `select a.target_document_id as invoice_id, a.amount::text, a.reversed::text, s.number, s.date, o.due_date, o.remaining_base::text as remaining
     from sales_allocations a join sal_documents s on s.id = a.target_document_id left join sal_open o on o.document_id = s.id and o.kind = 'ar'
     where a.document_id = $1 and a.source_kind = 'receipt' order by s.date, s.id`, [id]);
  const live = parts.filter((p) => p.status === 'confirmed');
  const voided = live.length > 0 && live.every((p) => BigInt(p.reversed) >= BigInt(p.amount));
  return {
    receipt: { id: d.id, number: d.number, date: day(d.date), party_id: d.party_id, party_name: d.party_name, branch_id: d.branch_id, branch_name: d.branch_name,
      entry_number: d.entry_number, created_by_name: d.created_by_name, advance: d.payload?.advance ?? '0.00', voided,
      total: moneyText(sumBig(live.map((p) => BigInt(p.amount)))) },
    parts: parts.map((p) => ({ ...p, amount: moneyText(BigInt(p.amount)), reversed: moneyText(BigInt(p.reversed)), settled: moneyText(BigInt(p.settled)) })),
    allocations: allocs.map((a) => ({ invoice_id: a.invoice_id, number: a.number, date: day(a.date), due_date: day(a.due_date), amount: moneyText(BigInt(a.amount)),
      remaining: a.remaining == null ? null : moneyText(BigInt(a.remaining)) })),
  };
}

// The receipt in the voucher PDF layout: one line per invoice it paid, plus the advance it kept.
export async function receiptPrint(tx: Tx, c: Ctx, id: number) {
  const r = await readReceipt(tx, c, id);
  const M: Record<string, string> = { cash: 'نقد', transfer: 'تحويل بنكي', card: 'بطاقة', mada: 'مدى', rep: 'عهدة مندوب' };
  const lines = r.allocations.map((a) => ({ account_code: '', account_name: `فاتورة مبيعات ${a.number}`, description: `بتاريخ ${a.date}`, amount: Number(a.amount) }));
  if (Number(r.receipt.advance) > 0) lines.push({ account_code: '', account_name: 'دفعة مقدمة على العميل', description: '', amount: Number(r.receipt.advance) });
  const first = r.parts.find((p) => p.status === 'confirmed');
  return { kind: 'receipt', label: 'سند قبض', status: r.receipt.voided ? 'voided' : 'posted', number: r.receipt.number, date: r.receipt.date, branch_name: r.receipt.branch_name,
    method: 'cash', counterparty: r.receipt.party_name, about: r.parts.map((p) => `${M[p.method] ?? p.method} ${p.amount}${p.ref ? ` (${p.ref})` : ''}`).join(' · '),
    cash_account_code: first?.account_code ?? '', cash_account_name: first?.account_name ?? (M[first?.method] ?? ''), lines, total: Number(r.receipt.total),
    notes: '', created_by_name: r.receipt.created_by_name };
}

// «تعديل» a receipt: the old voucher is undone and the corrected one posted in one step — both or neither.
export async function replaceReceipt(tx: Tx, c: Ctx, id: number, input: any) {
  await voidReceipt(tx, c, id, { reason: `تعديل السند — ${textOrNull(input.edit_reason, 300, 'edit_reason', 'سبب التعديل') ?? 'تعديل'}` });
  const next: any = await collect(tx, c, input);
  return { ...next, replaces: id };
}

export async function reverseReceipt(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'rrev', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const reason = textOrNull(input.reason, 500, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل سبب رد التحصيل ومستنده');
  const kind = ['bounced', 'chargeback', 'reversal'].includes(String(input.kind)) ? String(input.kind) : 'reversal';
  const { rows: [pay] } = await tx.query('select * from sal_payments where id = $1 and company_id = $2 for update', [Number(input.payment_id), c.companyId]);
  if (!pay || pay.status !== 'confirmed') bad('payment_id', 'اختر جزء قبض مؤكدًا');
  const amount = money(input.amount, 'amount', 'المبلغ المردود', { positive: true });
  if (amount > BigInt(pay.amount) - BigInt(pay.reversed)) fail(`المتاح للرد من هذا الجزء ${moneyText(BigInt(pay.amount) - BigInt(pay.reversed))}`, 409, { code: 'insufficient_remaining' });
  const { rows: [doc0] } = await tx.query('select * from sal_documents where id = $1', [pay.document_id]);
  const { rows: allocs } = await tx.query('select * from sales_allocations where document_id = $1 and source_kind = $2 and amount > reversed order by id desc for update', [doc0.id, 'receipt']);
  let left = amount;
  const reopened: any[] = [];
  const byAcc = new Map<number, bigint>();
  for (const a of allocs) {
    if (left <= 0n) break;
    const x = BigInt(a.amount) - BigInt(a.reversed) < left ? BigInt(a.amount) - BigInt(a.reversed) : left;
    const { rows: [ar] } = await tx.query(`select * from sal_open where document_id = $1 and kind = 'ar' for update`, [a.target_document_id]);
    await tx.query('update sal_open set remaining_base = remaining_base + $2::bigint where id = $1', [ar.id, x.toString()]);
    await tx.query('update sales_allocations set reversed = reversed + $2::bigint where id = $1', [a.id, x.toString()]);
    add(byAcc, await partyControl(tx, c, ar.party_id, ar.account_id), x);
    reopened.push({ invoice: a.target_document_id, amount: moneyText(x) });
    left -= x;
  }
  if (left > 0n) fail('الجزء غير المخصص من القبض يعالج من مصدره (المقدم)؛ لا يعاد فتح دين لم يُسدد به', 409, { code: 'business_rule' });
  const account = pay.method === 'mada' || pay.method === 'card' ? (BigInt(pay.settled) > 0n && !blank(input.account_id) ? await cashAccount(tx, c, input.account_id) : await salesAccount(tx, c, 'card_clearing', date))
    : (blank(input.account_id) ? pay.account_id : await cashAccount(tx, c, input.account_id));
  const lines: Line[] = [...[...byAcc.entries()].map(([acc, x]) => side(acc, x, 0n, doc0.party_id)!), side(account, 0n, amount)!];
  await tx.query('update sal_payments set reversed = reversed + $2::bigint where id = $1', [pay.id, amount.toString()]);
  if (pay.method === 'rep' && pay.rep_id) await tx.query(`insert into sales_custody(company_id, rep_id, document_id, kind, amount) values ($1,$2,$3,'deposit',$4::bigint)`,
    [c.companyId, pay.rep_id, doc0.id, (-amount).toString()]);
  const doc = await postDoc(tx, c, { kind: 'receipt_reversal', date, branchId: doc0.branch_id, partyId: doc0.party_id, requestId: requestId ? `rrev:${requestId}` : null,
    description: { bounced: 'شيك مرتد', chargeback: 'اعتراض بطاقة', reversal: 'رد تحصيل' }[kind] + `: ${reason}`, lines,
    payload: { request_hash: hash, reversal_of: doc0.id, payment_id: pay.id, kind, reason, reopened } });
  return { ...doc, reopened };
}

// a payment document's own reference (a deposit slip, a transfer) is recorded once per kind (B08, B09)
async function refFree(tx: Tx, c: Ctx, kind: string, ref: unknown) {
  if (blank(ref)) return;
  const { rows: [dup] } = await tx.query(
    `select number from sal_documents where company_id = $1 and kind = $2 and lower(regexp_replace(payload->>'ref', '\\s+', '', 'g')) = lower(regexp_replace($3, '\\s+', '', 'g'))`,
    [c.companyId, kind, String(ref)]);
  if (dup) fail(`المرجع ${String(ref).trim()} مسجل سابقًا في المستند ${dup.number}`, 409, { code: 'duplicate', field: 'ref' });
}

export async function depositCustody(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'cus', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const rep = await repFor(tx, c, Number(input.rep_id), false);
  if (!rep.custody_account_id) fail('هيئ وعاء عهدة التحصيل للمندوب أولًا', 409, { code: 'ineligible_account' });
  const amount = money(input.amount, 'amount', 'المبلغ', { positive: true });
  await tx.query('select id from sales_reps where id = $1 for update', [rep.id]);
  const { rows: [h] } = await tx.query('select coalesce(sum(amount), 0)::text as held from sales_custody where rep_id = $1', [rep.id]);
  if (amount > BigInt(h.held)) fail(`المبلغ يتجاوز العهدة المتاحة ${moneyText(BigInt(h.held))}`, 409, { code: 'insufficient_remaining' });
  const branchId = await branchFor(tx, c, input.branch_id);
  let lines: Line[], kind = 'deposit', toRep: any = null;
  if (!blank(input.to_rep_id)) {
    // custody handed to another representative: holder changes, no customer debt moves (FIN12)
    toRep = await repFor(tx, c, Number(input.to_rep_id), true);
    if (!toRep.custody_account_id) fail('المندوب المستلم بلا وعاء عهدة', 409, { code: 'ineligible_account' });
    if (!textOrNull(input.reason, 500, 'reason', 'السبب')) bad('reason', 'أدخل سبب النقل وإقرار التسليم');
    lines = [side(toRep.custody_account_id, amount, 0n)!, side(rep.custody_account_id, 0n, amount)!];
    kind = 'transfer';
  } else {
    // the bank is chosen, never a default box; one deposit slip is recorded once (B08)
    if (blank(input.cash_account_id)) bad('cash_account_id', 'اختر حساب البنك الذي أودعت فيه العهدة');
    const bank = await cashAccount(tx, c, input.cash_account_id);
    lines = [side(bank, amount, 0n)!, side(rep.custody_account_id, 0n, amount)!];
    await refFree(tx, c, 'custody_deposit', input.ref);
  }
  const doc = await postDoc(tx, c, { kind: kind === 'transfer' ? 'custody_transfer' : 'custody_deposit', date, branchId, partyId: null, requestId: requestId ? `cus:${requestId}` : null,
    description: kind === 'transfer' ? `نقل عهدة من ${rep.name} إلى ${toRep.name}` : `إيداع عهدة المندوب ${rep.name}`, lines,
    payload: { request_hash: hash, rep_id: rep.id, to_rep_id: toRep?.id ?? null, amount: moneyText(amount), ref: input.ref ?? null, reason: input.reason ?? null } });
  await tx.query(`insert into sales_custody(company_id, rep_id, document_id, kind, amount) values ($1,$2,$3,$4,$5::bigint)`,
    [c.companyId, rep.id, doc.id, kind === 'transfer' ? 'transfer_out' : 'deposit', (-amount).toString()]);
  if (toRep) await tx.query(`insert into sales_custody(company_id, rep_id, document_id, kind, amount) values ($1,$2,$3,'transfer_in',$4::bigint)`, [c.companyId, toRep.id, doc.id, amount.toString()]);
  return { ...doc, amount: moneyText(amount) };
}

export async function custodyStatement(tx: Tx, c: Ctx, repId: number) {
  requireRead(c);
  const { rows } = await tx.query(
    `select x.*, d.number, d.kind as doc_kind, d.date, p.name as party_name from sales_custody x join sal_documents d on d.id = x.document_id left join parties p on p.id = d.party_id
     where x.rep_id = $1 and x.company_id = $2 order by x.id`, [repId, c.companyId]);
  let run = 0n;
  return rows.map((r) => { run += BigInt(r.amount); return { ...r, date: day(r.date), amount: moneyText(BigInt(r.amount)), balance: moneyText(run) }; });
}

// ================================================================ commissions (COM-09, FIN12)

async function planOf(tx: Tx, c: Ctx, rep: any, date: string) {
  if (!rep.plan_root_id) fail('للمندوب خطة عمولة معتمدة؟ لا نسبة تلقائية؛ اربط خطة أو استحق مبلغًا مؤيدًا', 409, { code: 'business_rule' });
  const { rows: [p] } = await tx.query(
    `select * from commission_plans where company_id = $1 and coalesce(root_id, id) = $2 and status = 'approved' and (valid_from is null or valid_from <= $3) and (valid_to is null or valid_to >= $3)
     order by version desc limit 1`, [c.companyId, rep.plan_root_id, date]);
  if (!p) fail('لا إصدار معتمد ساري لخطة المندوب في هذا التاريخ', 409, { code: 'business_rule' });
  return p;
}

// The eligible sources of a representative's commission and what each gives: recognised net revenue of his invoices
// (not VAT, not unearned advances), or their collections, or their margin; credit notes claw back when the plan says so.
export async function previewCommission(tx: Tx, c: Ctx, q: { rep_id?: unknown; from?: string; to?: string }) {
  requireRead(c);
  const rep = await repFor(tx, c, Number(q.rep_id), false);
  const to = dateOf(q.to ?? today(), 'to', 'حتى'), from = q.from ? dateOf(q.from, 'from', 'من') : '2000-01-01';
  const plan = await planOf(tx, c, rep, to);
  const root = plan.root_id ?? plan.id;
  const { rows: invs } = await tx.query(
    `select d.id, d.number, d.date, (select coalesce(sum(case when l.path = 'before' then l.released_net else l.net end), 0) from sales_invoice_lines l
        where l.document_id = d.id and ($5 or l.kind = 'fabric'))::text as basis,
       (select coalesce(sum(x.covered_cost + x.pending_cost), 0) from sales_invoice_lines l join sales_issue_lines x on x.id = l.issue_line_id where l.document_id = d.id)::text as cost,
       (select coalesce(sum(x.pending_cost), 0) from sales_invoice_lines l join sales_issue_lines x on x.id = l.issue_line_id where l.document_id = d.id)::text as pending
     from sal_documents d where d.company_id = $1 and d.kind = 'invoice' and (d.payload->>'rep_id')::int = $2 and d.date between $3 and $4
       and not exists (select 1 from commission_sources s where s.plan_root_id = $6 and s.source_document_id = d.id and s.kind = 'invoice') order by d.id`,
    [c.companyId, rep.id, from, to, plan.include_services, root]);
  const { rows: notes } = plan.clawback ? await tx.query(
    `select n.id, n.number, n.date, (n.payload->>'net_h')::bigint::text as basis, s.amount::text as accrued_on, s.basis::text as accrued_basis from sal_documents n
     join commission_sources s on s.source_document_id = (n.payload->>'invoice_id')::int and s.plan_root_id = $3 and s.kind = 'invoice'
     where n.company_id = $1 and n.kind = 'credit_note' and n.date <= $2
       and not exists (select 1 from commission_sources x where x.plan_root_id = $3 and x.source_document_id = n.id and x.kind = 'clawback') order by n.id`, [c.companyId, to, root]) : { rows: [] as any[] };
  const sources: any[] = [];
  for (const i of invs) {
    let basis = BigInt(i.basis);
    if (plan.basis === 'margin') basis -= BigInt(i.cost);
    if (plan.basis === 'collection') {
      const { rows: [col] } = await tx.query(`select coalesce(sum(amount - reversed), 0)::text as v from sales_allocations where target_document_id = $1`, [i.id]);
      const { rows: [g] } = await tx.query(`select payload->>'gross_h' as g, payload->>'net_h' as n from sal_documents where id = $1`, [i.id]);
      basis = BigInt(g.g) > 0n ? roundRatio(BigInt(col.v) * BigInt(g.n), BigInt(g.g)) : 0n;
    }
    if (basis <= 0n) continue;
    sources.push({ kind: 'invoice', document_id: i.id, number: i.number, date: day(i.date), basis, amount: commissionOf(plan, basis), estimate: BigInt(i.pending) > 0n && plan.basis === 'margin' });
  }
  for (const n of notes) {
    const basis = BigInt(n.basis);
    const amount = BigInt(n.accrued_basis) > 0n ? roundRatio(BigInt(n.accrued_on) * basis, BigInt(n.accrued_basis)) : 0n;
    if (amount > 0n) sources.push({ kind: 'clawback', document_id: n.id, number: n.number, date: day(n.date), basis: -basis, amount: -amount, estimate: false });
  }
  const total = sumBig(sources.map((s) => s.amount));
  return { rep: { id: rep.id, name: rep.name }, plan: { id: plan.id, code: plan.code, version: plan.version, basis: plan.basis }, from, to, total: moneyText(total),
    sources: sources.map((s) => ({ ...s, basis: moneyText(s.basis), amount: moneyText(s.amount) })), posts: 'معاينة فقط — لا قيد' };
}

export async function accrueCommission(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  if (!isManager(c) && !hasGrant(c, 'approve')) fail('اعتماد استحقاق العمولة لمن يملك الاعتماد', 403);
  const requestId = requestOf(input);
  if (requestId) {
    const { rows: [a] } = await tx.query('select id from commission_accruals where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (a) return commissionState(tx, c, Number(input.rep_id));
  }
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const preview = await previewCommission(tx, c, { rep_id: input.rep_id, from: input.from, to: input.to ?? date });
  const rep = await repFor(tx, c, Number(input.rep_id), false);
  await tx.query('select id from sales_reps where id = $1 for update', [rep.id]);
  const sources = preview.sources.map((s: any) => ({ ...s, basis: money(String(s.basis).replace('-', ''), 'b', 'b') * (String(s.basis).startsWith('-') ? -1n : 1n), amount: money(String(s.amount).replace('-', ''), 'a', 'a') * (String(s.amount).startsWith('-') ? -1n : 1n) }));
  if (!sources.length) fail('لا مصادر مؤهلة لم يُحتسب عليها بعد', 409, { code: 'insufficient_remaining' });
  const plus = sumBig(sources.filter((s: any) => s.amount > 0n).map((s: any) => s.amount));
  const minus = -sumBig(sources.filter((s: any) => s.amount < 0n).map((s: any) => s.amount));
  const { rows: [open] } = await tx.query('select coalesce(sum(amount - paid), 0)::text as v from commission_accruals where rep_id = $1', [rep.id]);
  if (minus > BigInt(open.v) + plus) fail('الاسترداد يتجاوز المستحق غير المدفوع؛ حدد حق استرداد من المندوب بمستند تعاقدي', 409, { code: 'business_rule' });
  const branchId = await branchFor(tx, c, input.branch_id);
  const exp = await salesAccount(tx, c, 'commission_expense', date), pay = await salesAccount(tx, c, 'commission_payable', date);
  const net = plus - minus;
  const lines: Line[] = net >= 0n ? [side(exp, net, 0n)!, side(pay, 0n, net)!] : [side(pay, -net, 0n)!, side(exp, 0n, -net)!];
  const doc = await postDoc(tx, c, { kind: 'commission', date, branchId, partyId: null, requestId: requestId ? `com:${requestId}` : null,
    description: `استحقاق عمولة ${rep.name} — خطة ${preview.plan.code} إصدار ${preview.plan.version}`, lines,
    payload: { rep_id: rep.id, plan_id: preview.plan.id, accrued: moneyText(plus), clawback: moneyText(minus), sources: preview.sources } });
  const { rows: [acc] } = await tx.query(
    `insert into commission_accruals(company_id, rep_id, plan_id, kind, date, basis_amount, amount, document_id, request_id, created_by)
     values ($1,$2,$3,$4,$5,$6::bigint,$7::bigint,$8,$9,$10) returning id`,
    [c.companyId, rep.id, preview.plan.id, minus > 0n && plus === 0n ? 'adjustment' : 'accrual', date, sumBig(sources.map((s: any) => s.basis)).toString(), net.toString(), doc.id, requestId, c.userId]);
  const { rows: [pl] } = await tx.query('select coalesce(root_id, id) as root from commission_plans where id = $1', [preview.plan.id]);
  for (const s of sources) await tx.query(
    `insert into commission_sources(company_id, accrual_id, plan_root_id, source_document_id, kind, basis, amount) values ($1,$2,$3,$4,$5,$6::bigint,$7::bigint)`,
    [c.companyId, acc.id, pl.root, s.document_id, s.kind, s.basis.toString(), s.amount.toString()]);
  return commissionState(tx, c, rep.id);
}

export async function payCommission(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'cpay', requestId, hash);
  if (prior) return commissionState(tx, c, Number(input.rep_id));
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const rep = await repFor(tx, c, Number(input.rep_id), false);
  const amount = money(input.amount, 'amount', 'مبلغ السداد', { positive: true });
  const { rows: accs } = await tx.query('select * from commission_accruals where rep_id = $1 order by id for update', [rep.id]);
  const open = sumBig(accs.map((a) => BigInt(a.amount) - BigInt(a.paid)));
  if (amount > open) fail(`المبلغ يتجاوز المتبقي المستحق ${moneyText(open)}`, 409, { code: 'insufficient_remaining' });
  if (blank(input.cash_account_id)) bad('cash_account_id', 'اختر حساب البنك أو الصندوق الذي تُسدد منه العمولة');
  const bank = await cashAccount(tx, c, input.cash_account_id);
  await refFree(tx, c, 'commission_payment', input.ref);
  const branchId = await branchFor(tx, c, input.branch_id);
  const doc = await postDoc(tx, c, { kind: 'commission_payment', date, branchId, partyId: null, requestId: requestId ? `cpay:${requestId}` : null,
    description: `سداد عمولة ${rep.name}`, lines: [side(await salesAccount(tx, c, 'commission_payable', date), amount, 0n)!, side(bank, 0n, amount)!],
    payload: { request_hash: hash, rep_id: rep.id, amount: moneyText(amount), ref: blank(input.ref) ? null : String(input.ref).trim(), cash_account_id: bank } });
  // the oldest open accruals are paid first; negative adjustments already reduced what is open
  let left = amount;
  for (const a of accs) {
    if (left <= 0n) break;
    const can = BigInt(a.amount) - BigInt(a.paid);
    if (can <= 0n) continue;
    const x = can < left ? can : left;
    await tx.query('update commission_accruals set paid = paid + $2::bigint where id = $1', [a.id, x.toString()]);
    left -= x;
  }
  void doc;
  return commissionState(tx, c, rep.id);
}

export async function commissionState(tx: Tx, c: Ctx, repId: number) {
  requireRead(c);
  const { rows } = await tx.query(
    `select a.*, d.number as document_number, p.code as plan_code, p.version as plan_version from commission_accruals a left join sal_documents d on d.id = a.document_id
     left join commission_plans p on p.id = a.plan_id where a.rep_id = $1 and a.company_id = $2 order by a.id`, [repId, c.companyId]);
  const accrued = sumBig(rows.map((r) => BigInt(r.amount))), paid = sumBig(rows.map((r) => BigInt(r.paid)));
  return { rep_id: repId, accrued: moneyText(accrued), paid: moneyText(paid), open: moneyText(accrued - paid),
    rows: rows.map((r) => ({ ...r, date: day(r.date), amount: moneyText(BigInt(r.amount)), paid: moneyText(BigInt(r.paid)), basis_amount: moneyText(BigInt(r.basis_amount)) })) };
}

// ================================================================ impairment, write-off, recovery (FIN13)

async function allowanceOf(tx: Tx, c: Ctx, partyId: number) {
  const { rows: [a] } = await tx.query('select coalesce(sum(delta), 0)::text as v from sales_ecl where party_id = $1 and company_id = $2', [partyId, c.companyId]);
  const { rows: [w] } = await tx.query('select coalesce(sum(allowance_used), 0)::text as v from sales_writeoffs where party_id = $1 and company_id = $2', [partyId, c.companyId]);
  return BigInt(a.v) - BigInt(w.v);
}

export async function eclScope(tx: Tx, c: Ctx, q: { party_id?: unknown; date?: string }) {
  requireRead(c);
  const partyId = Number(q.party_id);
  const date = dateOf(q.date ?? today(), 'date', 'تاريخ القطع');
  const { rows: ar } = await tx.query(
    `select o.document_id, d.number, d.date, o.due_date, o.remaining_base::text as amount from sal_open o join sal_documents d on d.id = o.document_id
     where o.company_id = $1 and o.party_id = $2 and o.kind = 'ar' and o.remaining_base > 0 and d.date <= $3 order by o.due_date nulls last`, [c.companyId, partyId, date]);
  const { rows: unb } = await tx.query(
    `select p.id as part_id, p.reference, p.date, sum(l.unbilled_net + l.unbilled_vat)::text as amount from sales_delivery_lines l join sales_delivery_parts p on p.id = l.part_id
     where p.company_id = $1 and p.party_id = $2 and not l.billed and p.date <= $3 group by p.id, p.reference, p.date having sum(l.unbilled_net + l.unbilled_vat) > 0`, [c.companyId, partyId, date]);
  const age = (due: unknown) => { if (!due) return 'current'; const days = Math.floor((Date.parse(date) - Date.parse(day(due)!)) / 86400000); return days <= 0 ? 'current' : days <= 30 ? '1-30' : days <= 90 ? '31-90' : '90+'; };
  const gross = sumBig(ar.map((r) => BigInt(r.amount))) + sumBig(unb.map((r) => BigInt(r.amount)));
  return { date, billed: ar.map((r) => ({ ...r, date: day(r.date), due_date: day(r.due_date), amount: moneyText(BigInt(r.amount)), bucket: age(r.due_date) })),
    unbilled: unb.map((r) => ({ ...r, date: day(r.date), amount: moneyText(BigInt(r.amount)) })), gross: moneyText(gross), allowance: moneyText(await allowanceOf(tx, c, partyId)),
    note: 'يشمل التقييم الذمم المفوترة وغير المفوترة المعترف بها؛ إعادة التصنيف بالفوترة لا تكرر المصدر' };
}

// The allowance moves to a documented target; the same target twice posts nothing (FN09).
export async function assessEcl(tx: Tx, c: Ctx, input: any) {
  requireApprove(c, 'مخصص العميل');
  const date = dateOf(input.date ?? today(), 'date', 'تاريخ القطع');
  const party = await customerFor(tx, c, input.party_id, { fresh: false });
  const target = money(input.target, 'target', 'المخصص المستهدف');
  const method = textOrNull(input.method, 500, 'method', 'منهج التقييم');
  if (!method) bad('method', 'أدخل منهج التقييم والمعلومات المؤيدة');
  await tx.query('select id from parties where id = $1 for update', [party.id]);
  const previous = await allowanceOf(tx, c, party.id);
  const delta = target - previous;
  const scope = await eclScope(tx, c, { party_id: party.id, date });
  if (delta === 0n) return { party_id: party.id, previous: moneyText(previous), target: moneyText(target), delta: '0.00', posted: false, scope };
  const exp = await salesAccount(tx, c, 'ecl_expense', date), allow = await salesAccount(tx, c, 'ecl_allowance', date);
  const branchId = await branchFor(tx, c, input.branch_id);
  const doc = await postDoc(tx, c, { kind: 'ecl', date, branchId, partyId: party.id, requestId: null, description: `تقييم مخصص ذمم ${party.name}`,
    lines: delta > 0n ? [side(exp, delta, 0n)!, side(allow, 0n, delta, party.id)!] : [side(allow, -delta, 0n, party.id)!, side(exp, 0n, -delta)!],
    payload: { previous: moneyText(previous), target: moneyText(target), delta: moneyText(delta), method } });
  await tx.query(`insert into sales_ecl(company_id, party_id, date, scope, previous, target, delta, method, evidence, document_id, created_by) values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8,$9,$10,$11)`,
    [c.companyId, party.id, date, JSON.stringify({ gross: scope.gross }), previous.toString(), target.toString(), delta.toString(), method, input.evidence ?? null, doc.id, c.userId]);
  return { party_id: party.id, previous: moneyText(previous), target: moneyText(target), delta: moneyText(delta), posted: true, document_id: doc.id, scope };
}

export async function writeOff(tx: Tx, c: Ctx, input: any) {
  requireApprove(c, 'الشطب');
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const reason = textOrNull(input.reason, 1000, 'reason', 'السبب');
  if (!reason) bad('reason', 'أدخل أدلة عدم التحصيل');
  const ar = await lockOpen(tx, c, Number(input.sale_id), 'ar');
  const amount = money(input.amount, 'amount', 'مبلغ الشطب', { positive: true });
  if (amount > BigInt(ar.remaining_base)) fail(`الشطب يتجاوز متبقي الحق ${moneyText(BigInt(ar.remaining_base))}`, 409, { code: 'insufficient_remaining' });
  const allowance = await allowanceOf(tx, c, ar.party_id);
  const used = allowance > 0n ? (amount < allowance ? amount : allowance) : 0n;
  const loss = amount - used;
  const { rows: [src] } = await tx.query('select branch_id from sal_documents where id = $1', [ar.document_id]);
  const lines: Line[] = [];
  if (used > 0n) lines.push(side(await salesAccount(tx, c, 'ecl_allowance', date), used, 0n, ar.party_id)!);
  if (loss > 0n) lines.push(side(await salesAccount(tx, c, 'ecl_expense', date), loss, 0n)!);
  lines.push(side(await partyControl(tx, c, ar.party_id, ar.account_id), 0n, amount, ar.party_id)!);
  await tx.query('update sal_open set remaining_base = remaining_base - $2::bigint where id = $1', [ar.id, amount.toString()]);
  const doc = await postDoc(tx, c, { kind: 'writeoff', date, branchId: src.branch_id, partyId: ar.party_id, requestId: null, description: `شطب دين: ${reason}`, lines,
    payload: { source: ar.document_id, amount: moneyText(amount), allowance_used: moneyText(used), loss: moneyText(loss), reason, vat: 'لا يعكس الشطب ضريبة التوريد آليًا' } });
  const { rows: [w] } = await tx.query(
    `insert into sales_writeoffs(company_id, party_id, source_document_id, document_id, amount, allowance_used, loss, reason) values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8) returning id`,
    [c.companyId, ar.party_id, ar.document_id, doc.id, amount.toString(), used.toString(), loss.toString(), reason]);
  return { id: w.id, document_id: doc.id, amount: moneyText(amount), allowance_used: moneyText(used), loss: moneyText(loss) };
}

export async function recoverWrittenOff(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'wrec', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const { rows: [w] } = await tx.query('select * from sales_writeoffs where id = $1 and company_id = $2 for update', [Number(input.writeoff_id), c.companyId]);
  if (!w) bad('writeoff_id', 'سجل الشطب غير موجود');
  const amount = money(input.amount, 'amount', 'المبلغ المحصل', { positive: true });
  const left = BigInt(w.amount) - BigInt(w.recovered);
  if (amount > left) fail(`الحق القانوني المتبقي ${moneyText(left)} فقط`, 409, { code: 'insufficient_remaining' });
  const bank = await cashAccount(tx, c, input.cash_account_id);
  const { rows: [src] } = await tx.query('select branch_id from sal_documents where id = $1', [w.source_document_id]);
  const doc = await postDoc(tx, c, { kind: 'writeoff_recovery', date, branchId: src.branch_id, partyId: w.party_id, requestId: requestId ? `wrec:${requestId}` : null,
    description: 'تحصيل دين مشطوب', lines: [side(bank, amount, 0n)!, side(await salesAccount(tx, c, 'ecl_recovery', date), 0n, amount)!],
    payload: { request_hash: hash, writeoff_id: w.id, amount: moneyText(amount), ref: input.ref ?? null } });
  await tx.query('update sales_writeoffs set recovered = recovered + $2::bigint where id = $1', [w.id, amount.toString()]);
  return { ...doc, amount: moneyText(amount), legal_remaining: moneyText(left - amount) };
}

export async function listWriteoffs(tx: Tx, c: Ctx, q: { party_id?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select w.*, p.name as party_name, s.number as source_number, d.number as document_number from sales_writeoffs w join parties p on p.id = w.party_id
     join sal_documents s on s.id = w.source_document_id join sal_documents d on d.id = w.document_id where w.company_id = $1 and ($2::int is null or w.party_id = $2) order by w.id desc`,
    [c.companyId, q.party_id ? Number(q.party_id) : null]);
  return rows.map((w) => ({ ...w, amount: moneyText(BigInt(w.amount)), allowance_used: moneyText(BigInt(w.allowance_used)), loss: moneyText(BigInt(w.loss)),
    recovered: moneyText(BigInt(w.recovered)), legal_remaining: moneyText(BigInt(w.amount) - BigInt(w.recovered)) }));
}

// ================================================================ the e-invoice log (FIN14)

export async function listTaxDocuments(tx: Tx, c: Ctx, q: { status?: string } = {}) {
  requireRead(c);
  const { rows } = await tx.query(
    `select t.id, t.document_id, t.doc_kind, t.invoice_type, t.uuid, t.icv, t.status, t.chain_icv, t.warnings, t.errors, t.submitted_at, t.created_at,
            jsonb_array_length(t.attempts) as tries, t.signed_xml is not null as signed, t.cleared_xml is not null as stamped,
            d.number, d.kind, d.date, p.name as party_name from sales_tax_documents t join sal_documents d on d.id = t.document_id left join parties p on p.id = d.party_id
     where t.company_id = $1 and ($2::text is null or t.status = $2) order by t.icv desc limit ${cap(300)}`, [c.companyId, q.status || null]);
  return rows.map((r) => ({ ...r, date: day(r.date), status_label: STATUS[r.status] ?? r.status }));
}
const STATUS: Record<string, string> = { internal: 'معتمدة داخليًا — بانتظار الإرسال للهيئة', pending_clearance: 'بانتظار التخليص', cleared: 'مخلصة من الهيئة', reported: 'تم الإبلاغ للهيئة',
  rejected: 'مرفوضة من الهيئة', unknown: 'نتيجة الإرسال غير محسومة' };
export async function validateTaxDocument(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [t] } = await tx.query(
    `select t.*, d.payload, d.party_id from sales_tax_documents t join sal_documents d on d.id = t.document_id where t.id = $1 and t.company_id = $2`, [id, c.companyId]);
  if (!t) fail('السجل غير موجود', 404);
  const { rows: [co] } = await tx.query('select name, vat_number from companies where id = $1', [c.companyId]);
  const errors: { field: string; message: string }[] = [];
  if (!co?.vat_number) errors.push({ field: 'company.vat_number', message: 'الرقم الضريبي للمنشأة غير مسجل' });
  if (t.party_id) {
    const { rows: [p] } = await tx.query('select billing from parties where id = $1', [t.party_id]);
    const s = billingSnapshot(p?.billing ?? {}, { invoiceType: t.invoice_type });
    for (const g of s.gaps) errors.push({ field: `customer.${g.path}`, message: g.name });
  }
  return { id, errors, valid: errors.length === 0, note: 'التحقق محلي؛ لا يثبت تخليصًا أو إبلاغًا للهيئة' };
}
// Sending to the authority lives in einvoice/service.ts (the direct Fatoora connection).

// ================================================================ customer statement and aging (FIN10)

export async function customerStatement(tx: Tx, c: Ctx, q: { party_id?: unknown; from?: string; to?: string } & PageQuery) {
  requireRead(c);
  const party = await customerFor(tx, c, q.party_id, { fresh: false });
  const to = dateOf(q.to ?? today(), 'to', 'حتى'), from = q.from ? dateOf(q.from, 'from', 'من') : '1900-01-01';
  const controls = await controlAccounts(tx, c, 'customer');
  const roles = { advance: await salesAccount(tx, c, 'advance', to).catch(() => 0), credit: await salesAccount(tx, c, 'credit', to).catch(() => 0),
    unbilled: await salesAccount(tx, c, 'unbilled', to).catch(() => 0), allowance: await salesAccount(tx, c, 'ecl_allowance', to).catch(() => 0) };
  const all = [...controls, roles.advance, roles.credit, roles.unbilled, roles.allowance].filter(Boolean);
  const { rows } = await tx.query(
    `select e.date, e.number as entry_number, e.description, l.account_id, l.debit::text, l.credit::text, d.id as document_id, d.kind, d.number as document_number
     from journal_lines l join journal_entries e on e.id = l.entry_id left join sal_documents d on d.entry_id = e.id
     where l.company_id = $1 and l.account_id = any($3::int[]) and e.date <= $4
       and (l.party_id = $2 or (l.party_id is null and l.account_id = $5 and d.party_id = $2))
     order by e.date, e.id, l.line_no`, [c.companyId, party.id, all, to, roles.unbilled || 0]);
  // (invoices issued before the fix released the unbilled right on a line without the customer; their document names him)
  const bucket = (acc: number) => (controls.includes(acc) ? 'ar' : acc === roles.advance ? 'advance' : acc === roles.credit ? 'credit' : acc === roles.unbilled ? 'unbilled' : 'allowance');
  const sums = { ar: 0n, advance: 0n, credit: 0n, unbilled: 0n, allowance: 0n } as Record<string, bigint>;
  const opening = { ...sums };
  const moves: any[] = [];
  for (const r of rows) {
    const k = bucket(r.account_id);
    const v = money(r.debit ?? '0', 'd', 'd') - money(r.credit ?? '0', 'c', 'c');
    if (day(r.date)! < from) { opening[k] += v; continue; }
    sums[k] += v;
    moves.push({ date: day(r.date), entry_number: r.entry_number, description: r.description, kind: r.kind, document_id: r.document_id, document_number: r.document_number,
      bucket: k, debit: v > 0n ? moneyText(v) : null, credit: v < 0n ? moneyText(-v) : null });
  }
  const close = (k: string) => opening[k] + sums[k];
  const aging = await eclScope(tx, c, { party_id: party.id, date: to });
  const buckets: Record<string, bigint> = { current: 0n, '1-30': 0n, '31-90': 0n, '90+': 0n };
  for (const r of aging.billed) buckets[r.bucket] += money(r.amount, 'a', 'a');
  const out = {
    party: { id: party.id, name: party.name, reference: party.reference, address: party.billing ?? {} }, from, to,
    opening: Object.fromEntries(Object.entries(opening).map(([k, v]) => [k, moneyText(v)])), moves,
    closing: { receivables: moneyText(close('ar')), advances: moneyText(-close('advance')), refundable: moneyText(-close('credit')), unbilled: moneyText(close('unbilled')),
      allowance: moneyText(-close('allowance')) },
    aging: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, moneyText(v)])),
    note: 'كل رصيد في سطره؛ لا صافٍ واحد يخفي المقدمات وحقوق الرد وغير المفوتر',
  };
  // a paged request gets one page of the moves as `rows`; opening, closing and aging stay over every move
  return pageOf(q) ? { ...out, ...pageRows(moves, q) } : out;
}

// a request key of any sales finance posting, for the screen to look up a lost answer
export async function salesOperation(tx: Tx, c: Ctx, key: string) {
  requireRead(c);
  const { rows: [d] } = await tx.query(`select id, kind, number from sal_documents where company_id = $1 and (request_id = $2 or request_id like '%:' || $2)`, [c.companyId, key]);
  return d ? { found: true, document: d } : { found: false };
}

export { RATE, lineTotals };

// ================================================================ payment-provider settlement (fix ledger B16)

// The provider pays what it collected less its fee: Dr the chosen bank (net) + Dr card fees / Cr the provider's
// clearing right (gross). Both accounts come from the sales roles; a missing role refuses with its name. The
// provider's statement reference is recorded once; a retry with the same key answers the same settlement. No customer,
// revenue or output VAT is touched, and the fee carries no VAT without a tax document from the provider.
export async function settleCards(tx: Tx, c: Ctx, input: any) {
  requireWrite(c);
  const requestId = requestOf(input);
  const hash = hashOf(input);
  const prior = await again(tx, c, 'cset', requestId, hash);
  if (prior) return { id: prior, replayed: true };
  const date = dateOf(input.date ?? today(), 'date', 'التاريخ');
  const statement = textOrNull(input.statement_ref, 100, 'statement_ref', 'مرجع كشف المزود');
  if (!statement) bad('statement_ref', 'أدخل مرجع كشف تسوية المزود');
  await refFree(tx, c, 'card_settlement', statement);
  if (blank(input.bank_account_id)) bad('bank_account_id', 'اختر البنك الذي وصل إليه صافي التسوية');
  const bank = await cashAccount(tx, c, input.bank_account_id);
  const rows: any[] = Array.isArray(input.payments) ? input.payments : [];
  if (!rows.length) bad('payments', 'اختر جزئيات القبض المسواة');
  let gross = 0n;
  const taken: { id: number; amount: bigint }[] = [];
  const branches = new Set<number>();
  for (const [i, r] of rows.entries()) {
    const { rows: [p] } = await tx.query(
      `select p.*, d.branch_id as doc_branch from sal_payments p left join sal_documents d on d.id = p.document_id where p.id = $1 and p.company_id = $2 for update of p`,
      [Number(r.payment_id), c.companyId]);
    if (!p || !['mada', 'card'].includes(p.method) || p.status !== 'confirmed') bad(`payments.${i}.payment_id`, 'التسوية لقبض مدى أو بطاقة مؤكد');
    const amount = money(r.amount, `payments.${i}.amount`, 'المبلغ المسوى', { positive: true });
    const open = BigInt(p.amount) - BigInt(p.settled) - BigInt(p.reversed);
    if (amount > open) fail(`المسوى ${moneyText(amount)} يتجاوز المتاح من حق المزود ${moneyText(open)}`, 409, { code: 'insufficient_remaining' });
    gross += amount; taken.push({ id: p.id, amount });
    if (p.doc_branch != null) branches.add(Number(p.doc_branch));
  }
  const fee = blank(input.fee) ? 0n : money(input.fee, 'fee', 'رسوم المزود');
  if (fee >= gross) bad('fee', 'الرسوم أقل من إجمالي التسوية');
  const provider = await salesAccount(tx, c, 'card_clearing', date);
  const fees = fee > 0n ? await salesAccount(tx, c, 'card_fees', date) : 0;
  for (const t of taken) await tx.query('update sal_payments set settled = settled + $2::bigint where id = $1', [t.id, t.amount.toString()]);
  // the settlement belongs to the branch of the receipts it clears; only receipts of several branches need it named
  // (retest 2026-11-19: «حدد الفرع» with no branch field on the screen)
  const branchId = await branchFor(tx, c, blank(input.branch_id) && branches.size === 1 ? [...branches][0] : input.branch_id);
  const doc = await postDoc(tx, c, { kind: 'card_settlement', date, branchId, partyId: null, requestId: requestId ? `cset:${requestId}` : null,
    description: `تسوية تحصيل مزود الدفع — ${statement}`,
    lines: [side(bank, gross - fee, 0n)!, fee > 0n ? side(fees, fee, 0n)! : null, side(provider, 0n, gross)!].filter((l): l is Line => !!l),
    payload: { request_hash: hash, ref: statement, gross: moneyText(gross), fee: moneyText(fee), net: moneyText(gross - fee), bank_account_id: bank,
      fee_evidence: textOrNull(input.fee_evidence, 200, 'fee_evidence', 'مؤيد الرسوم'), payments: taken.map((t) => ({ payment_id: t.id, amount: moneyText(t.amount) })) } });
  return { ...doc, gross: moneyText(gross), fee: moneyText(fee), net: moneyText(gross - fee) };
}

// ================================================================ one sales money document, read (fix ledger B17)

// A receipt, refund, advance, application, deposit or settlement as its own screen reads it: the document, its entry,
// its payment parts, what it allocated, the document it came from and its tax correction record. Read only.
export async function readSalesDoc(tx: Tx, c: Ctx, id: number) {
  requireRead(c);
  const { rows: [d] } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.branch_id, d.party_id, p.name as party_name, d.payload, e.description, e.number as entry_number, e.id as entry_id
     from sal_documents d left join parties p on p.id = d.party_id left join journal_entries e on e.id = d.entry_id where d.id = $1 and d.company_id = $2`, [id, c.companyId]);
  if (!d) fail('المستند غير موجود', 404);
  const { rows: payments } = await tx.query(
    `select p.id, p.method, p.status, p.amount::text, p.settled::text, p.reversed::text, p.provider_ref, a.id as account_id, ad.code as account_code, ad.name as account_name
     from sal_payments p left join accounts a on a.id = p.account_id left join account_definitions ad on ad.account_id = a.id and ad.valid_to is null where p.document_id = $1 order by p.id`, [id]);
  const { rows: allocations } = await tx.query(
    `select x.source_kind, x.source_document_id, x.target_document_id, x.amount::text, t.kind as target_kind, t.number as target_number
     from sales_allocations x left join sal_documents t on t.id = x.target_document_id where x.document_id = $1 order by x.id`, [id]);
  const { rows: [tax] } = await tx.query('select uuid, icv, status, original_document_id, doc_kind from sales_tax_documents where document_id = $1', [id]);
  const sourceId = Number(d.payload?.source_document_id ?? d.payload?.advance_id ?? 0) || null;
  const { rows: [src] } = sourceId ? await tx.query('select id, kind, number from sal_documents where id = $1 and company_id = $2', [sourceId, c.companyId]) : { rows: [] as any[] };
  const { rows: corrections } = await tx.query(
    `select d.id, d.kind, d.number, d.date from sal_documents d where d.company_id = $1 and d.id <> $2
       and (d.payload->>'source_document_id' = $3 or d.payload->>'advance_id' = $3 or d.payload->>'payment_document_id' = $3) order by d.id`, [c.companyId, id, String(id)]);
  const cash = (v: unknown) => moneyText(BigInt(String(v ?? '0')));
  return {
    document: { ...d, date: day(d.date) }, source: src ?? null, tax_document: tax ?? null,
    payments: payments.map((p) => ({ ...p, amount: cash(p.amount), settled: cash(p.settled), reversed: cash(p.reversed) })),
    allocations: allocations.map((a) => ({ ...a, amount: cash(a.amount) })),
    corrections: corrections.map((x) => ({ ...x, date: day(x.date) })),
  };
}

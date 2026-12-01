// Fabric purchasing documents. Every amount is posted through the journal.
// Company moving average, rolls and supplier lots are projections of those documents.

import type { Tx } from '../db/pools.ts';
import type { Ctx } from '../core/types.ts';
import { isManager, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { FEATURES, heldBeforeControl } from '../core/features.ts';
import { addDays, audit, isDate, today } from '../core/audit.ts';
import { postOwnedEntry } from '../core/journal.ts';
import { createAccount } from '../core/accounts.ts';
import { enableModules } from '../core/templates.ts';
import { resolveBranch } from './invoices.ts';
import { partyControl, postingCode } from './control.ts';
import { deductionGaps, supplierAccount, supplierDueDays, supplierOpen } from './suppliers.ts';
import { authorizationAt, customsKey, parsePercent, vatAccounts, versionFor } from './vat.ts';
import { lineUnit } from './units.ts';
import { assertUsable, itemSnapshot } from './products.ts';
import { discountShare, lockOrderForInvoice, milli as orderMilli, orderedMetres, qtyText as orderQty } from './orders.ts';
import {
  ability, allocate, applyAdvanceLot, averageOf, collectCredit, shareOf, convert, crossSettle, financial, grossUp,
  manual as manual_, money, offsetCredit, physical, planShares, type MethodName, type Lot, type Pool,
  RATE, rate as rateText, receive, rollSource, roundRatio, settlePayable, taxConversion, text,
  clearancePlan, QTY, qty, qtyText, ratioText, uniformMargin, withholding as withholdAt,
} from './purchase-math.ts';
import { applyExit, applyKnownExit, coverReceipt, emptyCost, exitCost, type ItemCost } from './sales-math.ts';
import { cap } from '../core/paging.ts';

type Line = { account_id: number; debit?: string; credit?: string; party_id?: number | null };
type Fold = { state: ItemCost; cogs: bigint; loss: bigint; rounding: bigint; variance: bigint; exits?: Map<number, bigint> };
type Saved = Fold & { transit: bigint; allowance: bigint; estimate: bigint | null; version: number };

// Money and measures arrive as two-place decimal text and rates as up to six
// places. A number is never accepted for either: the scale has to survive JSON.
export type Decimal = string;
export type RateText = string;
export type Id = number | string;

export type LineKind = 'goods' | 'direct' | 'shared' | 'ineligible';
export type PricingUnit = 'metre' | 'roll';
export type Ownership = 'transferred' | 'before_control' | 'agency';
export type LotKind = 'payable' | 'advance' | 'credit';
export type ExitKind = 'issue' | 'damage';
export type TransferAction = 'send' | 'receive';
export type ReceiptMode = 'actual' | 'grni';
export type RollReason = 'measured' | 'free' | 'billable';
export type AllocationMethod =
  | 'financial' | 'metres' | 'rolls' | 'area' | 'weight' | 'volume' | 'ability' | 'margin' | 'manual' | 'turnover';

export const LINE_KINDS: LineKind[] = ['goods', 'direct', 'shared', 'ineligible'];
export const ALLOCATION_METHODS: AllocationMethod[] =
  ['financial', 'metres', 'rolls', 'area', 'weight', 'volume', 'ability', 'margin', 'manual', 'turnover'];

export type DocInput = { date?: string; branch_id?: Id; request_id?: string };
export type MoneyInput = { currency?: string; rate?: RateText };

// A recoverable share below 100 keeps the rest inside the acquisition cost.
export type TaxInput = { vat?: Decimal; recoverable?: boolean; recoverable_percent?: number | string };

// A line can name its own shipments. Each split carries its amount, so a later
// rate change cannot quietly move cost from one shipment to another.
export type LineSplitInput = {
  shipment_id?: Id;
  scope?: 'shipment' | 'unallocated';
  amount: Decimal;
  metres?: Decimal;
  rolls?: number | string;
};

export type InvoiceLineInput = TaxInput & {
  kind?: LineKind;
  item_id?: Id;
  // the contract unit and quantity (from the item's allowed units); the metres follow from them
  unit_id?: Id;
  // a service card on a shared (shipment-eligible) or ineligible (direct) line; never a goods line
  service_id?: Id;
  // on an ineligible service line: kept on the service's own asset account instead of its expense (not spread over goods)
  asset?: boolean;
  quantity?: Decimal;
  // the purchase-order line this invoice line bills; quantity is then in that line's unit
  order_line_id?: Id;
  // why a billed price or discount differs from the order line (a manager's decision, kept on the line)
  price_reason?: string;
  // a direct cost's beneficiary when its item has more than one order line on the shipment (its allocation group)
  beneficiary_order_line_id?: Id;
  // this line's own domestic tax treatment (standard, zero, exempt, out of scope) when the lines differ
  tax?: { definition_id: Id; reason?: string; deductible_percent?: string | number; deductible_confirmed?: boolean };
  description?: string;
  amount: Decimal;
  discount?: Decimal;
  metres?: Decimal;
  rolls?: number | string;
  pricing_unit?: PricingUnit;
  allocation_method?: AllocationMethod;
  margin_group?: string;
  shipments?: LineSplitInput[];
};

export type TaxComponentInput = {
  kind?: 'vat' | 'import_vat' | 'reverse_charge' | 'withholding' | 'other';
  code?: string;
  rate_ppm?: number | string;
  taxable?: Decimal;
  amount: Decimal;
  amount_base?: Decimal;
  recoverable_percent?: number | string;
};

// The VAT treatment of a purchase invoice, from a dated tax definition (never a typed rate). One treatment per
// invoice in this release; the deductible share is invoice-level and defaults to zero until confirmed.
export type TaxTreatmentInput = {
  definition_id: Id;
  reason?: string;
  deductible_percent?: string | number;
  deductible_confirmed?: boolean;
  nature?: 'goods' | 'service';
  customs?: { reference?: string; date?: string; base?: Decimal; tax?: Decimal; importer_confirmed?: boolean };
  payment_account_id?: Id;
  rcm?: { non_resident?: boolean; service?: boolean; place_in_kingdom?: boolean };
};

export type InvoiceInput = DocInput & MoneyInput & {
  tax?: TaxTreatmentInput;
  order_id?: Id;
  party_id: Id;
  shipment_id?: Id;
  external_ref?: string;
  tax_amount_base?: Decimal;
  issue_date?: string;
  supply_date?: string;
  due_date?: string;
  tax_point_date?: string;
  taxes?: TaxComponentInput[];
  lines: InvoiceLineInput[];
  // a purchase with no shipment whose goods enter stock now, in this warehouse (the branch's first one when not given)
  receive_now?: boolean;
  warehouse_id?: Id;
};

export type RollInput = {
  metres: Decimal; barcode?: string; supplier_roll_no?: string; status?: string;
  reason?: RollReason; expected?: Decimal; extra_price?: Decimal; energy_group?: string;
};

export type ReceiptLineInput = {
  item_id: Id;
  metres?: Decimal;
  rolls?: RollInput[];
  rolls_count?: number | string;
  barcode?: string;
  cost?: Decimal;
  estimate?: Decimal;
  original?: Decimal;
};

export type ReceiptInput = DocInput & MoneyInput & {
  warehouse_id: Id;
  shipment_id?: Id;
  mode?: ReceiptMode;
  lines: ReceiptLineInput[];
  // a goods receipt before the invoice beyond what approved orders measure (or with no order to measure against) is a
  // documented exception by a manager, never a silent increase of the source (RCV-04, BLOCK-07)
  exception_reason?: string;
};

// The bridge between the historical acquisition base and the monetary carrying
// value. acquisition overrides history; rate reprices the open original only.
export type GrniMatchInput = DocInput & {
  party_id: Id;
  grni_id: Id;
  metres: Decimal;
  acquisition?: Decimal;
  rate?: RateText;
  // 'shipment': the actual invoice is already posted on the GRNI line's shipment; the match releases its clearing
  against?: 'invoice' | 'shipment';
};

export type IssueInput = DocInput & { warehouse_id: Id; item_id: Id; metres: Decimal; kind?: ExitKind; rolls?: { roll_id: Id; metres: Decimal }[] };
// From a named invoice the claim and its VAT are derived from the invoice line (claim/vat may be omitted); a claim that
// differs needs variance_reason and a manager, and the VAT always follows the line. supplier_ref/kind/date and reason
// record the supplier's own return document.
export type ReturnInput = DocInput & { party_id: Id; warehouse_id: Id; item_id: Id; metres: Decimal; claim?: Decimal; vat?: Decimal; source_document_id?: Id; rolls?: { roll_id: Id; metres: Decimal }[];
  variance_reason?: string; supplier_ref?: string; supplier_doc_kind?: string; supplier_doc_date?: string; reason?: string };
export type TransferInput = DocInput & { item_id: Id; warehouse_id: Id; metres: Decimal; action?: TransferAction };
export type WriteDownInput = DocInput & { item_id: Id; target: Decimal };
export type CardInput = DocInput & { item_id: Id; estimate: Decimal; reason: string };

export type AdvanceInput = DocInput & MoneyInput & { party_id: Id; amount: Decimal; cash_account_id: Id };
export type ApplyAdvanceInput = DocInput & {
  advance_id: Id; payable_id: Id; amount: Decimal;
  cover_net?: Decimal; recognized_net?: Decimal;
};
// external_ref: the bank transfer or cheque number; the same payment document is recorded once whichever screen enters it (JRN-06)
// discount: an early-payment discount granted by the supplier on this invoice, VAT included, settled as a credit note on the
// invoice before the cash (its VAT follows the invoice's own proportion; the cost follows the invoice's lines)
export type PaymentInput = DocInput & MoneyInput & { party_id: Id; payable_id: Id; amount: Decimal; cash_account_id: Id; external_ref?: string; discount?: Decimal; discount_reason?: string; discount_reference?: string };
export type FundBankInput = DocInput & MoneyInput & { account_id: Id; sar_account_id: Id; amount: Decimal };
export type RevalueInput = DocInput & { currency: string; rate: RateText };

const amt = (value: unknown, label: string) => {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(`${label}: مبلغ أو كمية منزلتين عشريتين`);
  return money(s);
};
// a fabric quantity in metres, up to four places (metre ten-thousandths)
const mtr = (value: unknown, label: string) => {
  const s = String(value ?? '').trim();
  if (!/^\d+(\.\d{1,4})?$/.test(s)) fail(`${label}: كمية حتى أربع منازل عشرية`, 400, { code: 'field_invalid' });
  return qty(s);
};
const whole = (value: unknown, label: string) => {
  const s = String(value ?? '0').trim();
  if (!/^\d+$/.test(s)) fail(`${label}: عدد صحيح`);
  return Number(s);
};
const idOf = (value: Id | null | undefined, label: string) => {
  if (value == null || String(value).trim() === '') return undefined;
  return whole(value, label);
};
const branchOf = (tx: Tx, c: Ctx, value: Id | null | undefined) => resolveBranch(tx, c, idOf(value, 'الفرع'));

function rateOf(input: unknown, currency: string) {
  if (input == null || String(input).trim() === '') {
    if (currency !== 'SAR') fail('سعر الصرف مطلوب للعملة الأجنبية ولا يُفترض 1');
    return RATE;
  }
  let parsed: bigint;
  try { parsed = rateText(String(input).trim()); } catch (e) { return fail((e as Error).message); }
  if (currency === 'SAR' && parsed !== RATE) fail('سعر الريال 1');
  return parsed;
}

const toBase = convert;

// An exact metre figure ("9.144", "0.0009144") at the engine's four places, half up: whole and half yards stay exact.
function metresAtQ(exact: string): bigint {
  const [i, f = ''] = exact.split('.');
  const kept = BigInt(i) * QTY + BigInt((f + '0000').slice(0, 4));
  return f.length > 4 && Number(f[4]) >= 5 ? kept + 1n : kept;
}

function slice(total: bigint, now: bigint, later: bigint) {
  if (now < 0n) fail('الكمية تتجاوز المتبقي');
  if (total === 0n || now === 0n) return 0n;
  if (later < 0n) fail('الكمية تتجاوز المتبقي');
  return allocate(total, [{ key: 'now', weight: now }, { key: 'later', weight: later }])[0].amount;
}

const ROLES: Record<string, string> = {
  inventory: '11301', transit: '11303', clearing: '11701', payables: '21101', payables_foreign: '2110102', advances: '11401',
  input_vat: '11501', grni: '21701', cogs: '51001', loss: '52001', writedown: '52002', allowance: '11309', claims: '11605',
  fx_gain: '44002', fx_loss: '57001', ineligible: '57003',
  tax_conversion: '44004', withholding: '21405',
  rounding: '51091', pending_cogs: '51092', return_variance: '51093', count_gain: '44005',
};

// Three results the engine measures that charts before the 253-account default did not ship. The role is the identity,
// not the code: once a manager binds one, every later posting follows the binding.
const RESULTS: Record<string, string> = {
  rounding: 'فروق تقريب تكلفة المخزون',
  pending_cogs: 'تكلفة مباع تقديرية معلقة',
  return_variance: 'فروق قيمة مرتجعات المشتريات',
  count_gain: 'زيادات جرد المخزون',
};
const RESULT_PARENT: Record<string, string> = {
  rounding: '51001', pending_cogs: '51001', return_variance: '51001', count_gain: '44',
};
const RESULT_NATURE: Record<string, 'debit' | 'credit'> = { count_gain: 'credit' };
const DEFAULT_RESULT: Record<string, string> = { rounding: '51005', pending_cogs: '51004', return_variance: '51006' };

async function byCode(tx: Tx, c: Ctx, code: string) {
  const { rows: [r] } = await tx.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`, [c.companyId, code]);
  if (!r) fail(`الحساب ${code} غير موجود كحساب ترحيل في دليل هذه الشركة`);
  return r.id as number;
}

// The binding effective on the posting date. History is never retargeted.
async function binding(tx: Tx, c: Ctx, key: string, date: string): Promise<number | null> {
  const { rows: [b] } = await tx.query(
    `select account_id from account_role_bindings
     where company_id = $1 and role_key = $2 and effective_from <= $3 and (effective_to is null or effective_to >= $3)
     order by effective_from desc limit 1`, [c.companyId, key, date]);
  return b ? (b.account_id as number) : null;
}

// On a chart without the engine's code, the stock roles follow the company's own linked invoice accounts
// (pack_accounts), the link its older invoices already post to; goods in transit then stay on inventory.
const PACK_FALLBACK: Record<string, string> = { inventory: 'inventory', cogs: 'cogs', transit: 'inventory' };

async function role(tx: Tx, c: Ctx, key: string, date: string) {
  const bound = await binding(tx, c, key, date);
  if (bound) return bound;
  if (RESULTS[key]) return resultRole(tx, c, key, date);
  if (PACK_FALLBACK[key] && !(await postingCode(tx, c, ROLES[key]))) {
    const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
    const linked = co?.pack_accounts?.[PACK_FALLBACK[key]];
    if (linked) return linked as number;
  }
  if ((key === 'fx_loss' || key === 'fx_gain') && isManager(c)) {
    const { rows: [have] } = await tx.query(
      `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and d.code = $2 and a.deleted_at is null and not a.is_group`, [c.companyId, ROLES[key]]);
    if (!have) await enableModules(tx, c, ['fx']);
  }
  return byCode(tx, c, ROLES[key]);
}

// The advance account: the advance's own account when it was recorded, then the supplier's card, then the company role.
async function advances(tx: Tx, c: Ctx, date: string, supplierId: number, lot?: { account_id?: number | null } | null) {
  if (lot?.account_id) return lot.account_id as number;
  return (await supplierAccount(tx, c, supplierId, 'advance')) ?? role(tx, c, 'advances', date);
}

// The supplier's control account. A lot's own account wins, so a settlement follows the account its source used.
// Otherwise the supplier's scope picks it: a dated role binding first, then the company's linked account.
async function payables(tx: Tx, c: Ctx, date: string, supplierId: number, lot?: { account_id?: number | null } | null) {
  if (lot?.account_id) return lot.account_id as number;
  const own = await supplierAccount(tx, c, supplierId, 'payables');
  if (own) return own;
  const { rows: [p] } = await tx.query('select scope from parties where id = $1 and company_id = $2', [supplierId, c.companyId]);
  return (await binding(tx, c, p?.scope === 'foreign' ? 'payables_foreign' : 'payables', date)) ?? partyControl(tx, c, supplierId);
}

// A result role resolves through its binding. Without one, an account already
// carrying the suggested code is adopted and bound, so history keeps one account;
// otherwise a manager gets one created under the cost group and bound to the role.
// A role's account when it is already bound or already in the chart, without creating anything (fix ledger §0.6/6):
// a posting that cannot proceed without the role refuses with the role named instead of opening an account silently.
export async function roleIfReady(tx: Tx, c: Ctx, key: string, date: string): Promise<number | null> {
  const bound = await binding(tx, c, key, date);
  if (bound) return bound;
  for (const code of [DEFAULT_RESULT[key], ROLES[key]].filter(Boolean)) {
    const id = await postingCode(tx, c, code);
    if (id) return id as number;
  }
  return null;
}

async function resultRole(tx: Tx, c: Ctx, key: string, date: string) {
  const bound = await binding(tx, c, key, date);
  if (bound) return bound;
  // The default chart carries these results under its own codes; adopt them before the older suggested code.
  const own = DEFAULT_RESULT[key] ? await postingCode(tx, c, DEFAULT_RESULT[key]) : null;
  const code = own ? DEFAULT_RESULT[key] : ROLES[key], name = RESULTS[key];
  const { rows: [r] } = await tx.query(
    `select a.id, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = $2 and a.deleted_at is null`, [c.companyId, code]);
  if (r?.is_group) fail(`الرمز ${code} حساب تجميعي ولا يقبل الترحيل`);
  if (!r && !isManager(c)) {
    // an employee posting an older invoice document on an older chart: the difference stays on the company's cost of sales link
    const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
    if (co?.pack_accounts?.cogs) return co.pack_accounts.cogs as number;
    fail(`اربط دور «${name}» بحساب ترحيل من إعدادات المشتريات قبل هذا الترحيل`);
  }
  let id = r?.id as number | undefined;
  if (!id) {
    const hint = RESULT_PARENT[key] ?? '51001';
    const { rows: [parent] } = await tx.query(
      `select a.id, a.parent_id, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.company_id = $1 and d.code = $2`, [c.companyId, hint]);
    const parentId = parent?.is_group ? parent.id : parent?.parent_id;
    if (!parentId) {
      // an older chart with no cost-of-sales group under 51001: the result follows the company's linked cost of sales
      const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
      if (co?.pack_accounts?.cogs) return co.pack_accounts.cogs as number;
      fail(`لا يوجد أب لإنشاء حساب «${name}»`);
    }
    const { rows: [co] } = await tx.query('select chart_start_date from companies where id = $1', [c.companyId]);
    id = (await createAccount(tx, c, {
      parent_id: parentId, code, name, is_group: false,
      nature: RESULT_NATURE[key] ?? 'debit', closing: 'temporary', start_date: co.chart_start_date,
    })).id as number;
  }
  const { rows: [co] } = await tx.query('select chart_start_date from companies where id = $1', [c.companyId]);
  await tx.query(
    `insert into account_role_bindings(company_id, role_key, account_id, effective_from) values ($1,$2,$3,$4)
     on conflict (company_id, role_key, effective_from) do nothing`,
    [c.companyId, key, id, co.chart_start_date]);
  return id;
}

// `asOf` replays only the events dated on or before it (and the cost adjustments whose documents are), for a reading
// of the stock as it stood that day; posting always replays everything.
async function fold(tx: Tx, c: Ctx, itemId: number, card: bigint | null, adjustments: { eventId: number; amount: bigint }[] = [], asOf: string | null = null): Promise<Fold> {
  const { rows } = await tx.query(
    `select e.id, e.kind, e.qty::text, e.cost::text, e.claim::text, e.pending_qty::text, e.pending_cost::text,
       (select coalesce(sum(a.amount),0) from stock_cost_adjustments a left join pur_documents p on p.id = a.document_id
        where a.event_id = e.id and ($3::date is null or p.date is null or p.date <= $3))::text as adj
     from stock_events e left join stock_event_dates d on d.event_id = e.id
     where e.company_id = $1 and e.item_id = $2 and ($3::date is null or d.date is null or d.date <= $3) order by e.seq`, [c.companyId, itemId, asOf]);
  let state = emptyCost();
  let cogs = 0n, loss = 0n, rounding = 0n, variance = 0n;
  // each exit's cost in this replay (the covered part); a frozen estimate exit keeps what it posted
  const exits = new Map<number, bigint>();
  for (const e of rows) {
    const qty = BigInt(e.qty);
    const more = adjustments.filter((x) => x.eventId === e.id).reduce((s, x) => s + x.amount, 0n);
    const cost = BigInt(e.cost) + BigInt(e.adj) + more;
    if (e.kind === 'receipt') {
      if (qty < 0n) {
        const quantity = state.quantity + qty;
        const ideal = state.value + cost;
        if (quantity <= 0n) {
          rounding += ideal;
          state = { ...state, quantity, value: 0n, average: 0n };
        } else {
          const average = averageOf(ideal, quantity);
          state = { ...state, quantity, value: ideal, average, lastActual: average };
        }
      } else {
        const got = coverReceipt(state, qty, cost);
        state = got.state;
        cogs += got.actualCogs;
        rounding += got.rounding;
      }
    } else if (e.kind === 'issue' || e.kind === 'damage') {
      const pendingQty = BigInt(e.pending_qty ?? 0);
      const pendingCost = BigInt(e.pending_cost ?? 0);
      // an exit that took part of its cost from an estimate keeps what it used; one fully covered at actual cost is
      // re-costed by this replay, so a later source correction reaches the metres already sold (spec «تتبع القيمة
      // وإعادة التقييم»): the difference lands in cost of goods sold, not in the remaining stock
      const frozen = e.kind === 'issue' && (pendingQty !== 0n || pendingCost !== 0n);
      if (frozen) {
        state = applyKnownExit(state, qty, BigInt(e.cost), pendingQty, pendingCost);
        cogs += BigInt(e.cost);
        exits.set(e.id, BigInt(e.cost));
      } else {
        const exit = exitCost(state, qty, card);
        state = applyExit(state, qty, card);
        if (e.kind === 'issue') cogs += exit.coveredCost;
        else loss += exit.coveredCost;
        exits.set(e.id, exit.coveredCost);
      }
    } else if (e.kind === 'customer_return') {
      const pendingQty = BigInt(e.pending_qty ?? 0);
      const pendingCost = BigInt(e.pending_cost ?? 0);
      const actualQty = qty - pendingQty;
      if (pendingQty > 0n) {
        state = {
          ...state,
          quantity: state.quantity + pendingQty,
          value: state.value + pendingCost,
          pendingQty: state.pendingQty - pendingQty,
          pendingValue: state.pendingValue - pendingCost,
        };
      }
      // The sound metres that come back at their known cost are real stock again. While the item is short they are
      // exactly what the short sales are waiting for: like a receipt they cover the oldest pending metres first — the
      // estimate is released and the metres' actual cost becomes those sales' cost — and only the rest joins the average.
      // (Received as a plain receipt into negative stock, the whole short value went to rounding and the estimate stayed
      // open: return 136 on the demo, 2026-11-19.)
      if (actualQty > 0n) {
        const got = coverReceipt(state, actualQty, BigInt(e.cost));
        state = got.state;
        cogs += got.actualCogs;
        rounding += got.rounding;
      }
      cogs -= BigInt(e.cost);
    } else {
      const exit = exitCost(state, qty, card);
      if (exit.uncovered > 0n) fail('مرتجع المورد لا ينشئ مخزونًا سالبًا');
      state = applyExit(state, qty, card);
      variance += exit.coveredCost - BigInt(e.claim);
    }
  }
  if (state.quantity === 0n && state.value !== 0n) {
    rounding += state.value;
    state = { ...state, value: 0n, average: 0n };
  }
  return { state, cogs, loss, rounding, variance, exits };
}

async function lockVal(tx: Tx, c: Ctx, itemId: number): Promise<Saved> {
  await tx.query('insert into item_valuations(company_id, item_id) values ($1,$2) on conflict do nothing', [c.companyId, itemId]);
  const { rows: [r] } = await tx.query(
    `select qty::text, value::text, average::text, last_actual::text, pending_qty::text, pending_value::text,
       bucket_cogs::text, bucket_loss::text, bucket_rounding::text, bucket_variance::text, transit_value::text,
       allowance::text, estimate::text, version
     from item_valuations where company_id = $1 and item_id = $2 for update`, [c.companyId, itemId]);
  const state: ItemCost = {
    quantity: BigInt(r.qty), value: BigInt(r.value), average: BigInt(r.average),
    lastActual: r.last_actual == null ? null : BigInt(r.last_actual),
    pendingQty: BigInt(r.pending_qty), pendingValue: BigInt(r.pending_value),
  };
  return {
    state, cogs: BigInt(r.bucket_cogs), loss: BigInt(r.bucket_loss), rounding: BigInt(r.bucket_rounding),
    variance: BigInt(r.bucket_variance), transit: BigInt(r.transit_value), allowance: BigInt(r.allowance),
    estimate: r.estimate == null ? null : BigInt(r.estimate), version: r.version,
  };
}

// Each place's share of the kept value by its metres; the drift lands on the largest place.
function spread(value: bigint, places: { warehouse_id: number; qty: bigint }[]) {
  const rows = places.filter((p) => p.qty !== 0n);
  const out = new Map<number, bigint>();
  if (!rows.length || value === 0n) return out;
  const total = rows.reduce((s, r) => s + r.qty, 0n);
  const priced = rows.map((r) => ({ id: r.warehouse_id, qty: r.qty, part: total <= 0n ? 0n : roundRatio(r.qty * value, total) }));
  const drift = value - priced.reduce((s, r) => s + r.part, 0n);
  priced.sort((a, b) => (a.qty === b.qty ? a.id - b.id : a.qty > b.qty ? -1 : 1));
  priced[0].part += drift;
  for (const row of priced) out.set(row.id, row.part);
  return out;
}

async function placesOf(tx: Tx, c: Ctx, itemId: number) {
  const { rows } = await tx.query(
    'select warehouse_id, qty::text from stock_places where company_id = $1 and item_id = $2 order by warehouse_id',
    [c.companyId, itemId]);
  return rows.map((r) => ({ warehouse_id: r.warehouse_id as number, qty: BigInt(r.qty) }));
}

async function move(tx: Tx, c: Ctx, itemId: number, warehouseId: number, delta: bigint) {
  await tx.query(
    `insert into stock_places(company_id, item_id, warehouse_id, qty) values ($1,$2,$3,$4::bigint)
     on conflict (company_id, item_id, warehouse_id) do update set qty = stock_places.qty + $4::bigint`,
    [c.companyId, itemId, warehouseId, delta.toString()]);
  // the change is logged now and dated by the posting that carries it (stampDates in effectLines)
  if (delta !== 0n) {
    await tx.query('insert into stock_place_log(company_id, item_id, warehouse_id, qty) values ($1,$2,$3,$4::bigint)',
      [c.companyId, itemId, warehouseId, delta.toString()]);
  }
}

// Every posting of an item dates what it moved: its new stock events and its logged place changes take the posting's
// date, so «أرصدة المخزون» can be read as of any day (0058).
async function stampDates(tx: Tx, c: Ctx, itemId: number, date: string) {
  await tx.query(
    `insert into stock_event_dates(company_id, event_id, date)
     select e.company_id, e.id, $3::date from stock_events e
     where e.company_id = $1 and e.item_id = $2 and not exists (select 1 from stock_event_dates d where d.event_id = e.id)`,
    [c.companyId, itemId, date]);
  await tx.query('update stock_place_log set date = $3::date where company_id = $1 and item_id = $2 and date is null', [c.companyId, itemId, date]);
}

// The stock of an item as it stood at the end of a day: the replay of its events dated up to then, and its metres per
// place as today's metres less every logged change dated after it.
export async function stockAsOf(tx: Tx, c: Ctx, itemId: number, date: string) {
  const { rows: [v] } = await tx.query('select estimate::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const card = v?.estimate != null && BigInt(v.estimate) > 0n ? BigInt(v.estimate) : null;
  const then = await fold(tx, c, itemId, card, [], date);
  const { rows } = await tx.query(
    `select p.warehouse_id, (p.qty - coalesce((select sum(l.qty) from stock_place_log l where l.company_id = p.company_id and l.item_id = p.item_id
        and l.warehouse_id = p.warehouse_id and l.date > $3::date), 0))::text as qty
     from stock_places p where p.company_id = $1 and p.item_id = $2 order by p.warehouse_id`, [c.companyId, itemId, date]);
  const places = rows.map((r) => ({ warehouse_id: r.warehouse_id as number, qty: BigInt(r.qty) })).filter((p) => p.qty !== 0n);
  return { state: then.state, places, values: spread(then.state.value, places) };
}

async function syncStock(tx: Tx, c: Ctx, itemId: number, state: ItemCost) {
  const places = await placesOf(tx, c, itemId);
  for (const place of places) {
    if (place.warehouse_id === 0) continue;
    const { rows: [w] } = await tx.query('select branch_id from warehouses where id = $1 and company_id = $2', [place.warehouse_id, c.companyId]);
    if (!w) fail('المستودع غير موجود');
    await tx.query(
      `insert into item_stock(company_id, item_id, warehouse_id, branch_id, qty_milli) values ($1,$2,$3,$4,$5::bigint)
       on conflict (item_id, warehouse_id) do update set qty_milli = excluded.qty_milli`,
      [c.companyId, itemId, place.warehouse_id, w.branch_id, roundRatio(place.qty * 1000n, QTY).toString()]);
  }
  await tx.query('update items set total_qty_milli = $3::bigint, stock_value = $4::bigint where id = $2 and company_id = $1',
    [c.companyId, itemId, roundRatio(state.quantity * 1000n, QTY).toString(), state.value.toString()]);
}

async function saveVal(tx: Tx, c: Ctx, itemId: number, fold: Fold, transit: bigint) {
  await tx.query(
    `update item_valuations set qty=$3::bigint, value=$4::bigint, average=$5::bigint, last_actual=$6::bigint,
       pending_qty=$7::bigint, pending_value=$8::bigint, bucket_cogs=$9::bigint, bucket_loss=$10::bigint,
       bucket_rounding=$11::bigint, bucket_variance=$12::bigint, transit_value=$13::bigint
     where company_id=$1 and item_id=$2`,
    [c.companyId, itemId, fold.state.quantity.toString(), fold.state.value.toString(), fold.state.average.toString(),
      fold.state.lastActual == null ? null : fold.state.lastActual.toString(), fold.state.pendingQty.toString(),
      fold.state.pendingValue.toString(), fold.cogs.toString(), fold.loss.toString(), fold.rounding.toString(),
      fold.variance.toString(), transit.toString()]);
  await syncStock(tx, c, itemId, fold.state);
}

function add(net: Map<string, bigint>, account: number, debitPos: bigint, party?: number | null) {
  if (debitPos === 0n) return;
  const key = `${account}:${party ?? 0}`;
  net.set(key, (net.get(key) ?? 0n) + debitPos);
}

async function effectLines(tx: Tx, c: Ctx, itemId: number, date: string, before: Saved, adjustments: { eventId: number; amount: bigint }[] = []): Promise<Line[]> {
  await stampDates(tx, c, itemId, date);
  const card = before.estimate != null && before.estimate > 0n ? before.estimate : null;
  const next = await fold(tx, c, itemId, card, adjustments);
  const places = await placesOf(tx, c, itemId);
  const values = spread(next.state.value, places);
  const transit = values.get(0) ?? 0n;
  const net = new Map<string, bigint>();
  const inv = await role(tx, c, 'inventory', date);
  const transitAcc = await role(tx, c, 'transit', date);
  const cogs = await role(tx, c, 'cogs', date);
  add(net, inv, (next.state.value - transit) - (before.state.value - before.transit));
  add(net, transitAcc, transit - before.transit);
  add(net, cogs, next.cogs - before.cogs);
  const lossDelta = next.loss - before.loss;
  const roundDelta = next.rounding - before.rounding;
  const varDelta = next.variance - before.variance;
  const pendDelta = next.state.pendingValue - before.state.pendingValue;
  if (lossDelta !== 0n) add(net, await role(tx, c, 'loss', date), lossDelta);
  if (roundDelta !== 0n) add(net, await role(tx, c, 'rounding', date), roundDelta);
  if (varDelta !== 0n) add(net, await role(tx, c, 'return_variance', date), varDelta);
  if (pendDelta !== 0n) add(net, await role(tx, c, 'pending_cogs', date), pendDelta);
  await saveVal(tx, c, itemId, next, transit);
  const lines: Line[] = [];
  for (const [key, amount] of net) {
    const [account, party] = key.split(':');
    const line: Line = { account_id: Number(account) };
    if (amount > 0n) line.debit = text(amount);
    else line.credit = text(-amount);
    if (party !== '0') line.party_id = Number(party);
    lines.push(line);
  }
  return lines;
}

async function postJournal(tx: Tx, c: Ctx, doc: { kind: string; date: string; branchId: number; partyId: number | null; requestId: string | null; description: string; lines: Line[]; shipmentId?: number | null; fingerprint: string; currency?: string; rate?: bigint; external?: string | null; dates?: DocDates; orderId?: number | null; sourceDocumentId?: number | null }) {
  const alive = doc.lines.filter((l) => l.debit || l.credit);
  let entry: { id: number; number: number } | null = null;
  if (alive.length) {
    const number = await nextNumber(tx, c, doc.kind);
    entry = await postOwnedEntry(tx, c, {
      date: doc.date, description: doc.description, purpose: 'normal', branch_id: doc.branchId,
      request_id: doc.requestId ? `pur:${doc.requestId}` : undefined, reference: `${doc.kind}:${number}`,
      lines: alive.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
    const saved = await insertDoc(tx, c, { ...doc, number, entryId: entry.id });
    return { ...saved, entry_number: entry.number };
  }
  const number = await nextNumber(tx, c, doc.kind);
  return insertDoc(tx, c, { ...doc, number, entryId: null });
}

type DocDates = { issue?: string | null; supply?: string | null; due?: string | null; taxPoint?: string | null; snapshot?: unknown };

async function insertDoc(tx: Tx, c: Ctx, doc: { kind: string; number: number; date: string; branchId: number; partyId: number | null; requestId: string | null; shipmentId?: number | null; entryId: number | null; fingerprint: string; currency?: string; rate?: bigint; external?: string | null; dates?: DocDates; orderId?: number | null; reverses?: number | null; sourceDocumentId?: number | null }) {
  const d = doc.dates ?? {};
  const { rows: [saved] } = await tx.query(
    `insert into pur_documents(company_id, kind, number, date, branch_id, party_id, shipment_id, entry_id, request_id,
       external_ref, currency, fx_rate, payload, created_by, issue_date, supply_date, due_date, tax_point_date, supplier_snapshot, order_id, reverses, source_document_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::date,$16::date,$17::date,$18::date,$19,$20,$21,$22) returning id, kind, number, entry_id`,
    [c.companyId, doc.kind, doc.number, doc.date, doc.branchId, doc.partyId, doc.shipmentId ?? null, doc.entryId,
      doc.requestId, doc.external ?? null, doc.currency ?? 'SAR', (doc.rate ?? RATE).toString(),
      JSON.stringify({ fingerprint: doc.fingerprint }), c.userId,
      d.issue ?? doc.date, d.supply ?? null, d.due ?? null, d.taxPoint ?? null,
      d.snapshot == null ? null : JSON.stringify(d.snapshot), doc.orderId ?? null, doc.reverses ?? null, doc.sourceDocumentId ?? null]);
  await audit(tx, c, `pur.${doc.kind}`, 'pur_document', saved.id, { after: { number: doc.number, entry_id: doc.entryId } });
  return saved;
}

async function nextNumber(tx: Tx, c: Ctx, kind: string) {
  const { rows: [n] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2)
     on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`,
    [c.companyId, `pur_${kind}`]);
  return n.n as number;
}

async function replay(tx: Tx, c: Ctx, requestId: string | null, fingerprint: string) {
  if (!requestId) return null;
  const { rows: [d] } = await tx.query('select * from pur_documents where company_id = $1 and request_id = $2', [c.companyId, requestId]);
  if (!d) return null;
  if (d.payload?.fingerprint !== fingerprint) fail('رقم الطلب مستخدم لبيانات مختلفة');
  return d;
}

function dated(input: { date?: string }) {
  if (!isDate(input.date ?? '')) fail('التاريخ المحاسبي غير صالح');
  return input.date as string;
}

// fresh: the document opens new business with the supplier, so a stopped card or a branch outside its scope is refused.
// Payments, returns, notes and settlements of earlier documents do not pass fresh and stay available.
async function party(tx: Tx, c: Ctx, id: unknown, fresh?: { branchId: number | null }) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد المورد');
  const { rows } = await tx.query(`select id from parties where id = $1 and company_id = $2 and kind = 'supplier' and active`, [n, c.companyId]);
  if (!rows.length) fail('المورد غير موجود أو موقوف');
  if (fresh) await supplierOpen(tx, c, n, fresh.branchId);
  return n;
}

type LotRow = {
  id: number; party_id: number; document_id: number | null; shipment_id: number | null;
  currency: string; kind: string; original: bigint; remaining_original: bigint;
  carrying_base: bigint; historical_base: bigint; rate: bigint;
};

function asLot(row: { remaining_original: unknown; carrying_base: unknown; historical_base: unknown; original?: unknown }): Lot {
  const n = (v: unknown) => BigInt(String(v ?? '0'));
  return {
    original: n(row.original ?? row.remaining_original),
    remainingOriginal: n(row.remaining_original),
    carrying: n(row.carrying_base),
    historical: n(row.historical_base),
  };
}

async function insertLot(tx: Tx, c: Ctx, input: {
  partyId: number; documentId: number; shipmentId?: number | null; currency: string; kind: LotKind;
  original: bigint; carrying: bigint; historical: bigint; rate: bigint; date: string; accountId?: number;
}) {
  const { rows: [row] } = await tx.query(
    `insert into supplier_open(company_id, party_id, document_id, shipment_id, currency, kind, original, remaining_original, carrying_base, historical_base, rate, account_id)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$7::bigint,$8::bigint,$9::bigint,$10::bigint,$11) returning id`,
    [c.companyId, input.partyId, input.documentId, input.shipmentId ?? null, input.currency, input.kind,
      input.original.toString(), input.carrying.toString(), input.historical.toString(), input.rate.toString(), input.accountId ?? null]);
  await tx.query(
    `insert into lot_ledger(company_id, lot_id, document_id, date, original_delta, remaining_delta, carrying_delta, historical_delta)
     values ($1,$2,$3,$4,$5::bigint,$5::bigint,$6::bigint,$7::bigint)`,
    [c.companyId, row.id, input.documentId, input.date, input.original.toString(), input.carrying.toString(), input.historical.toString()]);
  return row.id as number;
}

async function applyLotDelta(tx: Tx, c: Ctx, lotId: number, date: string, documentId: number | null, delta: {
  remaining: bigint; carrying: bigint; historical?: bigint;
}) {
  const hist = delta.historical ?? 0n;
  await tx.query(
    `update supplier_open set remaining_original = remaining_original + $2::bigint, carrying_base = carrying_base + $3::bigint,
       historical_base = historical_base + $4::bigint where id = $1`,
    [lotId, delta.remaining.toString(), delta.carrying.toString(), hist.toString()]);
  await tx.query(
    `insert into lot_ledger(company_id, lot_id, document_id, date, remaining_delta, carrying_delta, historical_delta)
     values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint)`,
    [c.companyId, lotId, documentId, date, delta.remaining.toString(), delta.carrying.toString(), hist.toString()]);
}

function fxLines(gain: number, loss: number, amount: bigint): Line[] {
  if (amount === 0n) return [];
  if (amount > 0n) return [{ account_id: loss, debit: text(amount) }];
  return [{ account_id: gain, credit: text(-amount) }];
}

async function warehouse(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) fail('حدد المستودع');
  const { rows: [w] } = await tx.query('select id, branch_id from warehouses where id = $1 and company_id = $2', [n, c.companyId]);
  if (!w) fail('المستودع غير موجود');
  return w as { id: number; branch_id: number };
}

async function itemOf(tx: Tx, c: Ctx, id: unknown) {
  const n = Number(id);
  const { rows: [item] } = await tx.query('select id, code, name_ar from items where id = $1 and company_id = $2 and active', [n, c.companyId]);
  if (!item) fail('الصنف غير موجود أو موقوف');
  return item as { id: number; code: string; name_ar: string };
}

async function addEvent(tx: Tx, c: Ctx, e: { itemId: number; kind: string; qty: bigint; cost?: bigint; claim?: bigint; warehouseId?: number; shipmentId?: number | null; pendingQty?: bigint; pendingCost?: bigint }) {
  const { rows: [n] } = await tx.query('select coalesce(max(seq),0)+1 as n from stock_events where company_id = $1 and item_id = $2', [c.companyId, e.itemId]);
  const { rows: [row] } = await tx.query(
    `insert into stock_events(company_id, item_id, seq, kind, qty, cost, claim, warehouse_id, shipment_id, pending_qty, pending_cost)
     values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8,$9,$10::bigint,$11::bigint) returning id`,
    [c.companyId, e.itemId, n.n, e.kind, e.qty.toString(), (e.cost ?? 0n).toString(), (e.claim ?? 0n).toString(), e.warehouseId ?? 0, e.shipmentId ?? null,
      (e.pendingQty ?? 0n).toString(), (e.pendingCost ?? 0n).toString()]);
  return row.id as number;
}

// Sales and purchasing share this replay. A valuation written before any event is opened once, then the sale is one issue.
async function bridgeValuation(tx: Tx, c: Ctx, itemId: number, warehouseId: number, saved: Saved) {
  const { rows: [n] } = await tx.query('select count(*)::int as n from stock_events where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  if (n.n > 0) return;
  if (saved.state.pendingQty > 0n) {
    await addEvent(tx, c, {
      itemId, kind: 'issue', qty: saved.state.pendingQty, cost: 0n, warehouseId,
      pendingQty: saved.state.pendingQty, pendingCost: saved.state.pendingValue,
    });
  }
  if (saved.state.quantity > 0n) {
    await addEvent(tx, c, { itemId, kind: 'receipt', qty: saved.state.quantity, cost: saved.state.value, warehouseId });
    await move(tx, c, itemId, warehouseId, saved.state.quantity);
  }
}

// An item that holds stock from the older invoice documents (items.stock_value and item_stock) but has no engine history:
// its balance is opened once as the engine's first receipt per warehouse, with no journal (the value is already in the books).
async function openLegacy(tx: Tx, c: Ctx, itemId: number, saved: Saved): Promise<Saved> {
  const { rows: [n] } = await tx.query('select count(*)::int as n from stock_events where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  if (n.n > 0 || saved.state.quantity !== 0n || saved.state.pendingQty !== 0n) return saved;
  const { rows: [it] } = await tx.query('select total_qty_milli::text as q, stock_value::text as v from items where id = $1 and company_id = $2', [itemId, c.companyId]);
  const qty = BigInt(it?.q ?? '0') * QTY / 1000n, value = BigInt(it?.v ?? '0');
  if (qty <= 0n) return saved;
  const { rows: places } = await tx.query('select warehouse_id, qty_milli::text as q from item_stock where item_id = $1 and company_id = $2 and qty_milli > 0 order by warehouse_id', [itemId, c.companyId]);
  const rows = places.map((p) => ({ key: String(p.warehouse_id), weight: BigInt(p.q) * QTY / 1000n })).filter((r) => r.weight > 0n);
  if (!rows.length) return saved;
  const values = allocate(value, rows);
  for (const r of rows) {
    await addEvent(tx, c, { itemId, kind: 'receipt', qty: r.weight, cost: values.find((x) => x.key === r.key)!.amount, warehouseId: Number(r.key) });
    await tx.query(
      `insert into stock_places(company_id, item_id, warehouse_id, qty) values ($1,$2,$3,$4::bigint)
       on conflict (company_id, item_id, warehouse_id) do update set qty = $4::bigint`, [c.companyId, itemId, Number(r.key), r.weight.toString()]);
    await tx.query('insert into stock_place_log(company_id, item_id, warehouse_id, qty) values ($1,$2,$3,$4::bigint)', [c.companyId, itemId, Number(r.key), r.weight.toString()]);
  }
  // the opened balance stood before this posting: it is dated by the item's first older invoice when there is one
  const { rows: [first] } = await tx.query(
    `select min(v.date)::text as d from invoice_lines l join invoices v on v.id = l.invoice_id where l.company_id = $1 and l.item_id = $2`, [c.companyId, itemId]);
  if (first?.d) await stampDates(tx, c, itemId, first.d);
  const opened = await fold(tx, c, itemId, saved.estimate);
  await saveVal(tx, c, itemId, opened, 0n);
  return lockVal(tx, c, itemId);
}

export type LegacyMove =
  | { kind: 'in'; metres: bigint; cost: bigint }
  | { kind: 'out'; metres: bigint }
  | { kind: 'customer_return'; metres: bigint; cost: bigint }
  | { kind: 'supplier_return'; metres: bigint; claim: bigint }
  // an older purchase return takes out its source purchase line's cost (capped at what is on hand; the last units take it all)
  | { kind: 'source_return'; metres: bigint; cost: bigint };

// The stock side of an older invoice document (purchase, sale and their returns) on the one engine, so there is one
// quantity and one cost per item. The caller posts the supplier, customer, VAT and cash lines; these are the inventory,
// cost-of-sales and variance lines, and `cost` is what moved.
export async function legacyStock(tx: Tx, c: Ctx, a: { date: string; itemId: number; warehouseId: number; move: LegacyMove }) {
  if (a.move.metres <= 0n) fail('الكمية موجبة');
  const saved = await openLegacy(tx, c, a.itemId, await lockVal(tx, c, a.itemId));
  let cost = 0n;
  const m = a.move;
  if (m.kind === 'in') {
    await addEvent(tx, c, { itemId: a.itemId, kind: 'receipt', qty: m.metres, cost: m.cost, warehouseId: a.warehouseId });
    await move(tx, c, a.itemId, a.warehouseId, m.metres);
    cost = m.cost;
  } else if (m.kind === 'out') {
    const card = saved.estimate != null && saved.estimate > 0n ? saved.estimate : null;
    let exit: ReturnType<typeof exitCost>;
    try { exit = exitCost(saved.state, m.metres, card); }
    catch (e) { return fail(e instanceof Error ? e.message : 'تعذر حساب الحركة'); }
    const ev = await addEvent(tx, c, { itemId: a.itemId, kind: 'issue', qty: m.metres, cost: exit.coveredCost, warehouseId: a.warehouseId, pendingQty: exit.uncovered, pendingCost: exit.uncoveredCost });
    await takeRolls(tx, c, { itemId: a.itemId, warehouseId: a.warehouseId, metres: m.metres, eventId: ev, reason: 'legacy_sale' });
    await move(tx, c, a.itemId, a.warehouseId, -m.metres);
    cost = exit.coveredCost + exit.uncoveredCost;
  } else if (m.kind === 'customer_return') {
    const ev = await addEvent(tx, c, { itemId: a.itemId, kind: 'customer_return', qty: m.metres, cost: m.cost, warehouseId: a.warehouseId });
    await restoreRolls(tx, c, { itemId: a.itemId, warehouseId: a.warehouseId, metres: m.metres, eventId: ev, reason: 'customer_return' });
    await move(tx, c, a.itemId, a.warehouseId, m.metres);
    cost = m.cost;
  } else if (m.kind === 'source_return') {
    const onHand = saved.state.value > 0n ? saved.state.value : 0n;
    cost = m.metres >= saved.state.quantity ? onHand : (m.cost < onHand ? m.cost : onHand);
    const ev = await addEvent(tx, c, { itemId: a.itemId, kind: 'receipt', qty: -m.metres, cost: -cost, warehouseId: a.warehouseId });
    await takeRolls(tx, c, { itemId: a.itemId, warehouseId: a.warehouseId, metres: m.metres, eventId: ev, reason: 'supplier_return', statuses: ['available', 'quarantine'] });
    await move(tx, c, a.itemId, a.warehouseId, -m.metres);
  } else {
    if (m.metres > saved.state.quantity) fail('مرتجع المورد لا ينشئ مخزونًا سالبًا');
    cost = shareOf(saved.state.value, saved.state.quantity, m.metres);
    const ev = await addEvent(tx, c, { itemId: a.itemId, kind: 'supplier_return', qty: m.metres, claim: m.claim, warehouseId: a.warehouseId });
    await takeRolls(tx, c, { itemId: a.itemId, warehouseId: a.warehouseId, metres: m.metres, eventId: ev, reason: 'supplier_return', statuses: ['available', 'quarantine'] });
    await move(tx, c, a.itemId, a.warehouseId, -m.metres);
  }
  return { lines: await effectLines(tx, c, a.itemId, a.date, saved), cost };
}

// The account a stock role posts to on a date (binding, chart code, or the company's linked account).
export const roleAccount = (tx: Tx, c: Ctx, key: string, date: string) => role(tx, c, key, date);

// A sale's exit. `allow` lets the exit take the metres its own reservation holds on named rolls (FUL05); no other exit
// can. Returns the event and the rolls it took, so returns can put metres back on those same rolls.
export async function sellMetres(tx: Tx, c: Ctx, input: { date: string; itemId: number; warehouseId: number; metres: bigint; rolls?: RollPick[]; allow?: Allow; reason?: string }) {
  const saved = await lockVal(tx, c, input.itemId);
  const allowed = [...(input.allow?.values() ?? [])].reduce((s, x) => s + x, 0n);
  await guardHeld(tx, c, input.itemId, input.warehouseId, input.metres, allowed);
  await bridgeValuation(tx, c, input.itemId, input.warehouseId, saved);
  const card = saved.estimate != null && saved.estimate > 0n ? saved.estimate : null;
  let exit: ReturnType<typeof exitCost>;
  try { exit = exitCost(saved.state, input.metres, card); }
  catch (e) { fail(e instanceof Error ? e.message : 'تعذر حساب الحركة'); }
  const ev = await addEvent(tx, c, {
    itemId: input.itemId, kind: 'issue', qty: input.metres, cost: exit.coveredCost, warehouseId: input.warehouseId,
    pendingQty: exit.uncovered, pendingCost: exit.uncoveredCost,
  });
  const taken = await takeRolls(tx, c, { itemId: input.itemId, warehouseId: input.warehouseId, metres: input.metres, eventId: ev, reason: input.reason ?? 'sale', picks: input.rolls, allow: input.allow });
  await move(tx, c, input.itemId, input.warehouseId, -input.metres);
  const lines = await effectLines(tx, c, input.itemId, input.date, saved);
  return { lines, eventId: ev, rolls: taken, covered: exit.covered, uncovered: exit.uncovered, coveredCost: exit.coveredCost, uncoveredCost: exit.uncoveredCost,
    unit: exit.unit, source: exit.uncovered === 0n ? 'actual' as const : exit.source };
}

// A customer return. Metres go back onto the rolls the sale took (`rolls`), or, when the piece waits for inspection,
// onto a new piece roll in quarantine linked to its parent roll; without either, onto the latest rolls the item sold.
export async function returnMetres(tx: Tx, c: Ctx, input: { date: string; itemId: number; warehouseId: number; metres: bigint; actualQty: bigint; actualCost: bigint; pendingQty: bigint; pendingCost: bigint;
  rolls?: { roll_id: number; metres: bigint }[]; quarantine?: boolean }) {
  const saved = await lockVal(tx, c, input.itemId);
  const { rows: [n] } = await tx.query('select count(*)::int as n from stock_events where company_id = $1 and item_id = $2', [c.companyId, input.itemId]);
  if (n.n === 0) fail('المرتجع يحتاج خروج مبيعات مسجلاً');
  const ev = await addEvent(tx, c, {
    itemId: input.itemId, kind: 'customer_return', qty: input.metres, cost: input.actualCost, warehouseId: input.warehouseId,
    pendingQty: input.pendingQty, pendingCost: input.pendingCost,
  });
  const pieces: { roll_id: number; metres: bigint; parent_id: number | null }[] = [];
  if (input.quarantine || input.rolls?.length) {
    let left = input.metres;
    for (const part of input.rolls ?? []) {
      if (left <= 0n) break;
      const x = part.metres < left ? part.metres : left;
      const { rows: [roll] } = await tx.query('select * from rolls where id = $1 and company_id = $2 for update', [part.roll_id, c.companyId]);
      if (!roll) fail('لفة أصل المرتجع غير موجودة', 400, { code: 'source_missing' });
      // a whole empty roll comes back as itself; otherwise the returned length is its own piece, linked to the roll
      if (!input.quarantine && BigInt(roll.remaining_length) === 0n) {
        await tx.query(`update rolls set remaining_length = $2::bigint, status = 'available', warehouse_id = $3 where id = $1`, [roll.id, x.toString(), input.warehouseId]);
        await tx.query(`insert into roll_moves(company_id, roll_id, document_id, qty, reason, event_id) values ($1,$2,null,$3::bigint,'customer_return',$4)`, [c.companyId, roll.id, x.toString(), ev]);
        pieces.push({ roll_id: roll.id, metres: x, parent_id: null });
      } else {
        const child = await receiveRoll(tx, c, { itemId: input.itemId, shipmentId: roll.shipment_id, warehouseId: input.warehouseId, documentId: null, metres: x,
          status: input.quarantine ? 'quarantine' : 'available', reason: 'customer_return', supplierNo: roll.supplier_roll_no, energy: roll.energy_group,
          barcode: `${roll.barcode}-R${ev}${pieces.length ? '-' + pieces.length : ''}` });
        await tx.query(`insert into roll_events(company_id, roll_id, kind, metres, from_status, to_status, new_roll_id, reason, created_by) values ($1,$2,'return',$3::bigint,'sold',$4,$5,'customer_return',$6)`,
          [c.companyId, roll.id, x.toString(), input.quarantine ? 'quarantine' : 'available', child, c.userId]);
        pieces.push({ roll_id: child, metres: x, parent_id: roll.id });
      }
      left -= x;
    }
    // metres the sale took from no roll (untracked stock) come back as a new piece in quarantine, or as untracked stock
    if (left > 0n && input.quarantine) {
      const child = await receiveRoll(tx, c, { itemId: input.itemId, shipmentId: null, warehouseId: input.warehouseId, documentId: null, metres: left, status: 'quarantine', reason: 'customer_return' });
      pieces.push({ roll_id: child, metres: left, parent_id: null });
    }
  } else {
    await restoreRolls(tx, c, { itemId: input.itemId, warehouseId: input.warehouseId, metres: input.metres, eventId: ev, reason: 'customer_return' });
  }
  await move(tx, c, input.itemId, input.warehouseId, input.metres);
  return { lines: await effectLines(tx, c, input.itemId, input.date, saved), eventId: ev, pieces };
}

// Moves owned metres between places (a warehouse and the owned in-transit place 0) on named rolls; value follows the
// metres, and only differing place accounts make a ledger line.
export async function relocateMetres(tx: Tx, c: Ctx, input: { date: string; itemId: number; fromId: number; toId: number; metres: bigint; picks?: RollPick[]; allow?: Allow; reason?: string }) {
  const saved = await lockVal(tx, c, input.itemId);
  await bridgeValuation(tx, c, input.itemId, input.fromId, saved);
  const places = await placesOf(tx, c, input.itemId);
  const here = places.find((p) => p.warehouse_id === input.fromId)?.qty ?? 0n;
  if (here < input.metres) fail('الكمية غير موجودة في موقع الصرف', 409, { code: 'insufficient_remaining' });
  const allowed = [...(input.allow?.values() ?? [])].reduce((s, x) => s + x, 0n);
  if (input.fromId !== 0) await guardHeld(tx, c, input.itemId, input.fromId, input.metres, allowed);
  const moved = await moveRolls(tx, c, { itemId: input.itemId, fromId: input.fromId, toId: input.toId, metres: input.metres, reason: input.reason ?? 'relocate', picks: input.picks, allow: input.allow });
  await move(tx, c, input.itemId, input.fromId, -input.metres);
  await move(tx, c, input.itemId, input.toId, input.metres);
  return { lines: await effectLines(tx, c, input.itemId, input.date, saved), moved };
}

// What an exit costs now: a fully covered exit is re-costed by the replay when a later source correction reaches its
// metres (FUL12), so a return reads the adjusted cost of its own exit, never today's average or the sale price.
export async function exitCostsNow(tx: Tx, c: Ctx, itemId: number) {
  const { rows: [v] } = await tx.query('select estimate::text from item_valuations where company_id = $1 and item_id = $2', [c.companyId, itemId]);
  const card = v?.estimate != null && BigInt(v.estimate) > 0n ? BigInt(v.estimate) : null;
  return (await fold(tx, c, itemId, card)).exits ?? new Map<number, bigint>();
}

// Free metres of an item per roll in a warehouse: length, held for inspection, reserved for others, free (FUL05).
export async function rollAvailability(tx: Tx, c: Ctx, itemId: number, warehouseId: number, exceptReservation?: number | null) {
  const { rows } = await tx.query(
    `select r.id, r.barcode, r.status, r.remaining_length::text as len, r.shipment_id, s.number as shipment_number,
       coalesce((select sum(x.metres - x.used - x.released) from sales_reservation_rolls x where x.roll_id = r.id and x.reservation_id is distinct from $4), 0)::text as reserved,
       coalesce((select sum(x.metres - x.used - x.released) from sales_reservation_rolls x where x.roll_id = r.id and x.reservation_id = $4), 0)::text as mine
     from rolls r left join shipments s on s.id = r.shipment_id
     where r.company_id = $1 and r.item_id = $2 and r.warehouse_id is not distinct from $3 and r.remaining_length > 0 order by r.id`,
    [c.companyId, itemId, warehouseId || null, exceptReservation ?? null]);
  const { rows: [p] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, warehouseId]);
  const place = p ? BigInt(p.qty) : 0n;
  const tracked = rows.reduce((t, r) => t + BigInt(r.len), 0n);
  const shaped = rows.map((r) => {
    const len = BigInt(r.len), reserved = BigInt(r.reserved), mine = BigInt(r.mine);
    const free = r.status === 'available' ? len - reserved - mine : 0n;
    return { id: r.id as number, barcode: r.barcode as string, status: r.status as string, shipment: r.shipment_number ?? null,
      length: len, reserved, mine, free: free > 0n ? free : 0n };
  });
  return { place, untracked: place > tracked ? place - tracked : 0n, rolls: shaped };
}

export async function bindRole(tx: Tx, c: Ctx, input: { role_key: string; account_id: number; date?: string }) {
  if (!isManager(c)) fail('ربط الحسابات لمدير الشركة', 403);
  requireOp(c, 'fabric');
  if (!ROLES[input.role_key]) fail('دور الربط غير معروف');
  const date = input.date ?? new Date().toISOString().slice(0, 10);
  const account = await tx.query('select id from accounts where id = $1 and company_id = $2 and deleted_at is null and not is_group', [input.account_id, c.companyId]);
  if (!account.rows.length) fail('الحساب ليس حساب ترحيل في هذه الشركة');
  await tx.query(
    `update account_role_bindings set effective_to = $3::date - 1 where company_id = $1 and role_key = $2 and effective_to is null and effective_from < $3`,
    [c.companyId, input.role_key, date]);
  await tx.query(
    `insert into account_role_bindings(company_id, role_key, account_id, effective_from) values ($1,$2,$3,$4)
     on conflict (company_id, role_key, effective_from) do update set account_id = excluded.account_id`,
    [c.companyId, input.role_key, input.account_id, date]);
  return { role_key: input.role_key, account_id: input.account_id, effective_from: date };
}

const ROLE_LABELS: Record<string, string> = {
  inventory: 'مخزون الأقمشة', transit: 'مخزون في الطريق', clearing: 'تصفية مشتريات قيد الاستلام',
  payables: 'ذمم الموردين', payables_foreign: 'ذمم الموردين الخارجيين', advances: 'دفعات مقدمة لموردين', input_vat: 'ضريبة مدخلات قابلة للاسترداد',
  grni: 'بضاعة مستلمة غير مفوترة', cogs: 'تكلفة المبيعات', loss: 'عجز وتلف مخزون',
  writedown: 'خسارة انخفاض قيمة المخزون', allowance: 'مخصص انخفاض قيمة المخزون',
  fx_gain: 'أرباح فروق عملة', fx_loss: 'خسائر فروق عملة', ineligible: 'تكاليف غير مؤهلة للرسملة',
  tax_conversion: 'فروق تحويل الضريبة', withholding: 'ضريبة مستقطعة مستحقة',
  ...RESULTS,
};

// What the posting engine still cannot reach. A role with no binding and no
// account behind its suggested code blocks the documents that need it.
export async function roleReadiness(tx: Tx, c: Ctx, on?: string) {
  requireOp(c, 'fabric');
  const date = on && isDate(on) ? on : new Date().toISOString().slice(0, 10);
  const { rows: bound } = await tx.query(
    `select b.role_key, b.account_id, b.effective_from, d.code, d.name
     from account_role_bindings b
     join accounts a on a.id = b.account_id
     left join account_definitions d on d.account_id = a.id and d.valid_to is null
     where b.company_id = $1 and b.effective_from <= $2 and (b.effective_to is null or b.effective_to >= $2)`,
    [c.companyId, date]);
  const live = new Map(bound.map((r) => [r.role_key, r]));
  const { rows: byCodeRows } = await tx.query(
    `select d.code, a.id, d.name, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and d.code = any($2::text[]) and a.deleted_at is null`,
    [c.companyId, [...Object.values(ROLES), ...Object.values(DEFAULT_RESULT)]]);
  const byCodeMap = new Map(byCodeRows.map((r) => [r.code, r]));
  // Supplier control accounts resolve through the company's links (local and foreign), not a fixed code.
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1', [c.companyId]);
  const linkOf: Record<string, number | undefined> = { payables: co?.pack_accounts?.suppliers, payables_foreign: co?.pack_accounts?.suppliers_foreign };
  const linked = new Map((await tx.query(
    `select a.id, d.code, d.name, a.is_group from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and a.id = any($2::int[])`, [c.companyId, Object.values(linkOf).filter(Boolean)])).rows.map((r) => [r.id, r]));
  const roles = Object.keys(ROLES).map((key) => {
    const b = live.get(key);
    const fallback = key in linkOf ? (linkOf[key] ? linked.get(linkOf[key]) : undefined) ?? (key === 'payables' ? byCodeMap.get(ROLES[key]) : undefined)
      : byCodeMap.get(DEFAULT_RESULT[key]) ?? byCodeMap.get(ROLES[key]);
    // Result accounts and the two exchange accounts are created on first need by a
    // manager. Everything else has to exist before a document can reach it.
    const auto = isManager(c) && (Boolean(RESULTS[key]) || key === 'fx_gain' || key === 'fx_loss');
    return {
      role_key: key, label: ROLE_LABELS[key], suggested_code: ROLES[key], result_account: Boolean(RESULTS[key]),
      bound: Boolean(b), account_id: b?.account_id ?? fallback?.id ?? null,
      code: b?.code ?? fallback?.code ?? null, name: b?.name ?? fallback?.name ?? null,
      effective_from: b ? String(b.effective_from instanceof Date ? b.effective_from.toISOString() : b.effective_from).slice(0, 10) : null,
      ready: Boolean(b) || Boolean(fallback && !fallback.is_group), auto,
    };
  });
  return {
    date, roles,
    unbound: roles.filter((r) => !r.ready && r.auto).map((r) => r.role_key),
    // Foreign suppliers are optional: only their own documents need the account.
    missing: roles.filter((r) => !r.ready && !r.auto && r.role_key !== 'payables_foreign').map((r) => r.role_key),
  };
}

export async function saveProfile(tx: Tx, c: Ctx, input: { item_id: number; model?: string; color?: string; width_cm?: number }) {
  requireOp(c, 'fabric');
  const item = await itemOf(tx, c, input.item_id);
  const width = input.width_cm == null ? null : Number(input.width_cm);
  if (width != null && (!Number.isInteger(width) || width <= 0)) fail('العرض بالسنتيمتر عدد صحيح موجب');
  await tx.query('update items set model = coalesce($3, model), color = coalesce($4, color), width_cm = coalesce($5, width_cm) where id = $2 and company_id = $1',
    [c.companyId, item.id, input.model?.trim() || null, input.color?.trim() || null, width]);
  const { rows: dup } = await tx.query(
    `select id, code from items where company_id = $1 and id <> $2 and model = $3 and color = $4 and width_cm = $5 and active`,
    [c.companyId, item.id, input.model?.trim() || null, input.color?.trim() || null, width]);
  await audit(tx, c, 'item.profile', 'item', item.id, { after: input });
  return { item_id: item.id, warning: dup.length ? `صنف آخر بنفس الموديل واللون والعرض: ${dup[0].code}` : null };
}

export async function savePlan(tx: Tx, c: Ctx, input: { kind: string; party_id?: number; branch_id?: number; note?: string; status?: string }) {
  requireOp(c, 'fabric');
  if (!['request', 'quote', 'order'].includes(input.kind)) fail('نوع الخطة غير معروف');
  const status = input.status ?? 'draft';
  if (!['draft', 'approved', 'cancelled'].includes(status)) fail('حالة الخطة غير معروفة');
  const branchId = input.branch_id ? await branchOf(tx, c, input.branch_id) : null;
  const number = await nextNumber(tx, c, input.kind);
  const { rows: [row] } = await tx.query(
    `insert into trade_plans(company_id, kind, number, party_id, branch_id, status, note) values ($1,$2,$3,$4,$5,$6,$7) returning id, kind, number, status`,
    [c.companyId, input.kind, number, input.party_id ?? null, branchId, status, input.note ?? null]);
  return row;
}

export async function openShipment(tx: Tx, c: Ctx, input: { name: string; party_id?: number; branch_id: number; ownership?: string }) {
  requireOp(c, 'fabric');
  const branchId = await branchOf(tx, c, input.branch_id);
  // with the control rule off nothing opens «before control»
  const ownership = !FEATURES.control && (input.ownership ?? 'before_control') === 'before_control' ? 'in_transit' : input.ownership ?? 'before_control';
  if (!['before_control', 'in_transit', 'received'].includes(ownership)) fail('حالة الملكية غير معروفة');
  if (input.party_id) await party(tx, c, input.party_id, { branchId });
  const number = await nextNumber(tx, c, 'shipment');
  const { rows: [row] } = await tx.query(
    `insert into shipments(company_id, number, name, supplier_id, branch_id, ownership) values ($1,$2,$3,$4,$5,$6) returning id, number, name, ownership, supplier_id`,
    [c.companyId, number, String(input.name ?? '').trim() || `شحنة ${number}`, input.party_id ?? null, branchId, ownership]);
  return row;
}

export async function setOwnership(tx: Tx, c: Ctx, id: number, ownership: string) {
  return updateShipment(tx, c, id, { ownership });
}

const LOGISTICS = ['planned', 'shipped', 'arrived', 'cleared', 'delivered'];
const OWNERSHIPS = ['before_control', 'in_transit', 'received'];

export type ShipmentPatch = {
  name?: string; ownership?: string; logistics_status?: string; cost_status?: string;
  carrier?: string; tracking_no?: string; bill_of_lading?: string; from_place?: string; to_place?: string;
  date?: string; etd?: string; eta?: string; arrived_on?: string; notes?: string;
  // a change of ownership states why and on which document (bill of lading, delivery note…) it rests
  ownership_reason?: string; ownership_evidence?: string;
};

// Ownership, logistics and cost completeness move on their own. Closing checks the
// quantities and the costs; paying the supplier is a settlement matter and not one of these.
export async function updateShipment(tx: Tx, c: Ctx, id: number, patch: ShipmentPatch) {
  requireOp(c, 'fabric');
  const ship = await shipment(tx, c, id);
  if (patch.ownership && !OWNERSHIPS.includes(patch.ownership)) fail('حالة الملكية غير معروفة');
  if (!FEATURES.control && patch.ownership === 'before_control') fail('حالة الملكية غير متاحة');
  if (patch.logistics_status && !LOGISTICS.includes(patch.logistics_status)) fail('حالة النقل غير معروفة');
  if (patch.cost_status && !['open', 'complete'].includes(patch.cost_status)) fail('حالة اكتمال التكلفة غير معروفة');
  for (const field of ['date', 'etd', 'eta', 'arrived_on'] as const) {
    if (patch[field] != null && patch[field] !== '' && !isDate(patch[field]!)) fail(`تاريخ ${field} غير صالح`);
  }
  const text_ = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null);
  if (patch.ownership && patch.ownership !== ship.ownership) {
    const reason = String(patch.ownership_reason ?? '').trim();
    if (!reason) fail('اذكر سبب تغيير الملكية والمستند الذي يثبته', 400, { field: 'ownership_reason' });
    if (patch.ownership === 'before_control') {
      const { rows: used } = await tx.query(
        `select 1 from pur_documents where shipment_id = $1 and kind in ('invoice','receipt','grni_receipt') and reversed_by is null limit 1`, [ship.id]);
      if (used.length) fail('لا تُعاد الشحنة إلى «قبل السيطرة» بعد فاتورة أو استلام عليها');
    }
    await tx.query(
      `insert into shipment_events(company_id, shipment_id, action, reason, evidence, before, after, created_by) values ($1,$2,'ownership',$3,$4,$5,$6,$7)`,
      [c.companyId, ship.id, reason, String(patch.ownership_evidence ?? '').trim() || null, JSON.stringify({ ownership: ship.ownership }),
        JSON.stringify({ ownership: patch.ownership }), c.userId]);
  }
  await tx.query(
    `update shipments set
       name = coalesce($3, name), ownership = coalesce($4, ownership),
       logistics_status = coalesce($5, logistics_status), cost_status = coalesce($6, cost_status),
       carrier = coalesce($7, carrier), tracking_no = coalesce($8, tracking_no), bill_of_lading = coalesce($9, bill_of_lading),
       from_place = coalesce($10, from_place), to_place = coalesce($11, to_place), notes = coalesce($12, notes),
       date = coalesce($13::date, date), etd = coalesce($14::date, etd), eta = coalesce($15::date, eta),
       arrived_on = coalesce($16::date, arrived_on)
     where id = $2 and company_id = $1`,
    [c.companyId, ship.id, patch.name?.trim() || null, patch.ownership ?? null,
      patch.logistics_status ?? null, patch.cost_status ?? null,
      text_(patch.carrier), text_(patch.tracking_no), text_(patch.bill_of_lading),
      text_(patch.from_place), text_(patch.to_place), text_(patch.notes),
      patch.date || null, patch.etd || null, patch.eta || null, patch.arrived_on || null]);
  await audit(tx, c, 'shipment.update', 'shipment', ship.id, { before: { ownership: ship.ownership }, after: patch });
  const { rows: [row] } = await tx.query('select * from shipments where id = $1', [ship.id]);
  return row;
}

async function shipment(tx: Tx, c: Ctx, id: number) {
  const { rows: [s] } = await tx.query('select * from shipments where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!s) fail('الشحنة غير موجودة');
  if (s.closed) fail('الشحنة مقفلة');
  return s;
}

async function upsertCap(tx: Tx, c: Ctx, shipmentId: number, itemId: number, patch: { metres?: bigint; rolls?: number; goods?: bigint; pricing?: string; revenue?: bigint }) {
  await tx.query(
    `insert into item_caps(company_id, shipment_id, item_id, pricing_unit, metres, rolls, goods_base, revenue)
     values ($1,$2,$3,$4,$5::bigint,$6,$7::bigint,$8::bigint)
     on conflict (shipment_id, item_id) do update set
       metres = item_caps.metres + excluded.metres,
       rolls = item_caps.rolls + excluded.rolls,
       goods_base = item_caps.goods_base + excluded.goods_base,
       revenue = case when excluded.revenue > 0 then excluded.revenue else item_caps.revenue end,
       pricing_unit = case when item_caps.goods_base = 0 then excluded.pricing_unit else item_caps.pricing_unit end`,
    [c.companyId, shipmentId, itemId, patch.pricing ?? 'metre', (patch.metres ?? 0n).toString(), patch.rolls ?? 0, (patch.goods ?? 0n).toString(), (patch.revenue ?? 0n).toString()]);
}

function signatureOf(rows: { id: number; base_amount: string; metres: string; rolls: number }[]) {
  return rows.map((r) => `${r.id}:${r.base_amount}:${r.metres}:${r.rolls}`).join('|');
}

function dateOr(value: string | undefined, fallback: string | null) {
  if (value == null || String(value).trim() === '') return fallback;
  const text_ = String(value).trim();
  if (!isDate(text_)) fail(`تاريخ غير صالح: ${text_}`);
  return text_;
}

// The supplier as the document saw them. A later edit to the party record must
// not change what an issued invoice says about who was billed.
async function supplierSnapshot(tx: Tx, c: Ctx, partyId: number) {
  const { rows: [p] } = await tx.query(
    `select name, vat_number, address, phone, email, reference, scope, currency, terms_mode, terms_days,
            billing->>'legalName' as legal_name, billing->>'country' as country
     from parties where id = $1 and company_id = $2`,
    [partyId, c.companyId]);
  return p ?? { name: null };
}

// A document without its own due date takes the supplier's terms at the moment it is issued; later changes to the
// card or to the purchasing default never move it.
async function dueFromTerms(tx: Tx, c: Ctx, supplierId: number, from: string) {
  const days = await supplierDueDays(tx, c, supplierId);
  return days == null ? null : addDays(from, days);
}

// Where a cost landed once the metres had already moved. The buckets are the
// replay's own answer, kept so a report can explain a difference without redoing it.
async function bucketCost(tx: Tx, c: Ctx, documentId: number, shipmentId: number | null, itemId: number | null,
  parts: { bucket: string; amount: bigint; sourceDocumentId?: number }[]) {
  for (const part of parts) {
    if (part.amount === 0n) continue;
    await tx.query(
      `insert into source_cost_adjustments(company_id, document_id, source_document_id, shipment_id, item_id, bucket, amount)
       values ($1,$2,$3,$4,$5,$6,$7::bigint)`,
      [c.companyId, documentId, part.sourceDocumentId ?? null, shipmentId, itemId, part.bucket, part.amount.toString()]);
  }
}

// A tax component is recorded as it arrived, never derived from a rate constant.
// The conversion difference is the gap between the supplier's converted tax and
// the SAR amount the tax authority recognises (SET-10, SET-11).
async function saveTaxComponent(tx: Tx, c: Ctx, documentId: number, input: TaxComponentInput, rate: bigint) {
  const kind = String(input.kind ?? 'vat');
  if (!['vat', 'import_vat', 'reverse_charge', 'withholding', 'other'].includes(kind)) fail('نوع المكوّن الضريبي غير معروف');
  const amount = amt(input.amount, 'مبلغ الضريبة');
  const taxable = amt(input.taxable ?? '0', 'الوعاء الضريبي');
  const converted = toBase(amount, rate);
  const declared = input.amount_base == null ? converted : amt(input.amount_base, 'مبلغ الضريبة بالريال');
  const pct = input.recoverable_percent == null ? 100n : BigInt(input.recoverable_percent);
  if (pct < 0n || pct > 100n) fail('نسبة استرداد الضريبة بين 0 و 100');
  await tx.query(
    `insert into document_tax_components(company_id, document_id, kind, code, rate_ppm, original_base, original_amount,
       taxable_base, amount_base, recoverable_base, conversion_difference)
     values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10::bigint,$11::bigint)`,
    [c.companyId, documentId, kind, input.code?.trim() || null, BigInt(input.rate_ppm ?? 0).toString(),
      taxable.toString(), amount.toString(), toBase(taxable, rate).toString(), declared.toString(),
      roundRatio(declared * pct, 100n).toString(), (declared - converted).toString()]);
}

// Where one invoice line lands. With no `shipments` list it follows the document.
// With one, the parts must add up to the line, and a part may name the unallocated
// scope instead of a shipment: eligible cost nobody has assigned yet (PUR-S07).
async function splitLine(tx: Tx, c: Ctx, arg: {
  kind: string; line: InvoiceLineInput; cost: bigint; metres: bigint; rolls: number; fallback: { id: number } | null;
}) {
  const asked = Array.isArray(arg.line.shipments) ? arg.line.shipments : [];
  if (!asked.length) {
    if (arg.kind === 'ineligible') return [{ shipmentId: null, base: arg.cost, metres: 0n, rolls: 0 }];
    if (!arg.fallback) fail('اربط البند المؤهل بشحنة أو بنطاق غير الموزَّع');
    return [{ shipmentId: arg.fallback!.id, base: arg.cost, metres: arg.metres, rolls: arg.rolls }];
  }
  if (arg.kind === 'ineligible') fail('البند غير المؤهل لا يُقسَّم على شحنات');
  const parts: { shipmentId: number | null; base: bigint; metres: bigint; rolls: number }[] = [];
  let base = 0n, metres = 0n, rolls = 0;
  for (const part of asked) {
    const unallocated = part.scope === 'unallocated' || part.shipment_id == null;
    if (unallocated && (arg.kind === 'goods')) fail('بند البضاعة يحتاج شحنة محددة');
    const amount = amt(part.amount, 'حصة الشحنة');
    const partMetres = mtr(part.metres ?? '0', 'أمتار الحصة');
    const partRolls = whole(part.rolls ?? 0, 'لفات الحصة');
    const id = unallocated ? null : (await shipment(tx, c, whole(part.shipment_id!, 'الشحنة'))).id;
    parts.push({ shipmentId: id, base: amount, metres: partMetres, rolls: partRolls });
    base += amount; metres += partMetres; rolls += partRolls;
  }
  if (base !== arg.cost) fail(`مجموع حصص الشحنات ${text(base)} لا يساوي البند ${text(arg.cost)}`);
  if (arg.metres !== 0n && metres !== arg.metres) fail('مجموع أمتار الحصص لا يساوي أمتار البند');
  if (arg.rolls !== 0 && rolls !== arg.rolls) fail('مجموع لفات الحصص لا يساوي لفات البند');
  return parts;
}

type Treatment = Awaited<ReturnType<typeof taxTreatment>>;

// Checks a purchase invoice's VAT treatment and works out the parts that do not sit on the supplier's lines:
// customs VAT (paid) or reverse-charge VAT, split into the deductible part (input account) and the rest (cost,
// spread over the lines by their SAR value). An unpaid import adds nothing to the entry; it only prepares the disclosure.
// One line's domestic treatment: its rule and version on the tax point, the reason a zero, exempt or out-of-scope
// line needs, and the deductible share (confirmed, and backed by the supplier's registration when it claims VAT).
async function lineTax(tx: Tx, c: Ctx, t: NonNullable<InvoiceLineInput['tax']>, a: { date: string; supplierId: number; n: number }) {
  const { definition, version, rateH } = await versionFor(tx, c, t.definition_id, a.date, 'purchase');
  const field = `lines.${a.n}.tax`;
  if (definition.mechanism !== 'domestic') fail(`البند ${a.n + 1}: الاستيراد والاحتساب العكسي معالجة على مستوى الفاتورة لا البند`, 400, { field, code: 'field_invalid' });
  const reason = String(t.reason ?? '').trim();
  // the typed reason of a treatment is optional on a purchase invoice (final fix file §10); it comes from the order line
  // when one was written there, and its absence alone never stops a save or a preview
  const pctH = t.deductible_percent == null || String(t.deductible_percent).trim() === '' ? 0n : parsePercent(t.deductible_percent, `${field}.deductible_percent`, 'نسبة الخصم المؤهلة');
  if (pctH > 0n && t.deductible_confirmed !== true) fail(`البند ${a.n + 1}: أكد مراجعة أهلية الخصم قبل نسبة موجبة`, 400, { field: `${field}.deductible_confirmed`, code: 'field_invalid' });
  if (pctH > 0n && rateH > 0n) {
    const gaps = await deductionGaps(tx, c, a.supplierId);
    if (gaps.length) fail(`أهلية خصم ضريبة المدخلات غير مكتملة في بطاقة المورد: ${gaps.join('، ')}`, 400, { field: `${field}.deductible_percent`, missing: gaps });
  }
  return { definition, version, rateH, pctH, reason: reason || null, inputAccount: version.input_account_id as number };
}

async function taxTreatment(tx: Tx, c: Ctx, input: InvoiceInput, ctx: { date: string; supplierId: number; rate: bigint; lines: InvoiceLineInput[] }) {
  const t = input.tax!;
  const { definition, version, rateH } = await versionFor(tx, c, t.definition_id, ctx.date, 'purchase');
  const mechanism = definition.mechanism as 'domestic' | 'import_paid' | 'reverse_charge' | 'import_return';
  const reason = String(t.reason ?? '').trim();
  const pctH = t.deductible_percent == null || String(t.deductible_percent).trim() === '' ? 0n : parsePercent(t.deductible_percent, 'tax.deductible_percent', 'نسبة الخصم المؤهلة');
  if (pctH > 0n && t.deductible_confirmed !== true) fail('أكد مراجعة أهلية الخصم ومستنداته قبل اعتماد نسبة خصم موجبة', 400, { field: 'tax.deductible_confirmed' });
  // a domestic claim also needs the supplier's registration on the card; the box alone is not the evidence
  if (pctH > 0n && mechanism === 'domestic' && rateH > 0n) {
    const gaps = await deductionGaps(tx, c, ctx.supplierId);
    if (gaps.length) fail(`أهلية خصم ضريبة المدخلات غير مكتملة في بطاقة المورد: ${gaps.join('، ')}. احفظ الفاتورة بخصم 0% أو أكمل البطاقة`, 400, { field: 'tax.deductible_percent', missing: gaps });
  }
  if (mechanism !== 'domestic') {
    const { rows: [p] } = await tx.query('select scope from parties where id = $1 and company_id = $2', [ctx.supplierId, c.companyId]);
    if (p?.scope !== 'foreign') fail('معالجة الاستيراد أو الاحتساب العكسي مع مورد مصنف محليًا؛ راجع بطاقة المورد أو اختر الطرف الصحيح', 400, { field: 'tax' });
  }
  const bases = ctx.lines.map((l) => toBase(amt(l.amount, 'الصافي') - amt(l.discount ?? '0', 'الخصم'), ctx.rate));
  const sumBase = bases.reduce((s, b) => s + b, 0n);
  let customs: { key: string; reference: string; date: string; base: bigint; tax: bigint } | null = null;
  if (mechanism === 'import_paid' || mechanism === 'import_return') {
    const cu = t.customs ?? {};
    const reference = String(cu.reference ?? '').trim();
    if (!reference) fail('أدخل رقم البيان الجمركي', 400, { field: 'tax.customs.reference' });
    const cdate = String(cu.date ?? '').trim();
    if (!isDate(cdate)) fail('أدخل تاريخ البيان الجمركي صحيحًا', 400, { field: 'tax.customs.date' });
    if (cdate > ctx.date) fail('تاريخ البيان لا يتجاوز تاريخ مستند الفاتورة في هذا الإصدار', 400, { field: 'tax.customs.date' });
    if (cu.base == null || String(cu.base).trim() === '') fail('أدخل وعاء ضريبة البيان بالريال من مستند الجمارك', 400, { field: 'tax.customs.base' });
    if (cu.tax == null || String(cu.tax).trim() === '') fail('أدخل ضريبة البيان بالريال', 400, { field: 'tax.customs.tax' });
    const base = amt(cu.base, 'وعاء البيان');
    const tax = amt(cu.tax, 'ضريبة البيان');
    if (base <= 0n) fail('وعاء ضريبة البيان موجب', 400, { field: 'tax.customs.base' });
    const expected = roundRatio(base * rateH, 10000n);
    if (tax - expected > 1n || expected - tax > 1n) fail(`ضريبة البيان لا تطابق الوعاء والنسبة (المتوقع ${text(expected)} بسماح هللة واحدة)`, 400, { field: 'tax.customs.tax' });
    if (cu.importer_confirmed !== true) fail('أكد أن المنشأة هي المستورد وفق البيان', 400, { field: 'tax.customs.importer_confirmed' });
    const key = customsKey(reference);
    const { rows: [used] } = await tx.query('select document_id from customs_declarations where company_id = $1 and customs_key = $2', [c.companyId, key]);
    if (used) fail('البيان الجمركي مستخدم في مستند معتمد سابق؛ لا يُستخدم مرة ثانية', 409, { field: 'tax.customs.reference' });
    customs = { key, reference, date: cdate, base, tax };
  }
  if (mechanism === 'reverse_charge') {
    const r = t.rcm ?? {};
    if (r.non_resident !== true || r.service !== true || r.place_in_kingdom !== true)
      fail('أكد أن المورد غير مقيم، وأن المعاملة خدمة، وأن مكان التوريد في المملكة', 400, { field: 'tax.rcm' });
    if (t.nature !== 'service') fail('الاحتساب العكسي لمشتريات مصنفة خدمة', 400, { field: 'tax.nature' });
    if (ctx.lines.some((l) => (l.kind ?? 'goods') === 'goods' || l.kind === 'direct')) fail('بنود البضاعة لا تدخل الاحتساب العكسي للخدمات', 400, { field: 'tax.nature' });
  }
  // extra VAT outside the supplier's lines
  let extra = 0n, credit: { account: number; amount: bigint } | null = null;
  if (mechanism === 'import_paid') {
    extra = customs!.tax;
    const acc = await vatAccounts(tx, c);
    const pay = Number(t.payment_account_id ?? acc.defaults.payment?.id);
    if (!acc.payment.some((a) => a.id === pay)) fail('اختر حساب البنك أو الصندوق الذي سددت منه ضريبة الجمارك فعليًا', 400, { field: 'tax.payment_account_id' });
    credit = { account: pay, amount: extra };
  }
  if (mechanism === 'reverse_charge') {
    extra = roundRatio(sumBase * rateH, 10000n);
    credit = { account: version.output_account_id, amount: extra };
  }
  const extraRec = roundRatio(extra * pctH, 10000n);
  const extraNon = extra - extraRec;
  const extraShares = extraNon > 0n && sumBase > 0n
    ? allocate(extraNon, bases.map((b, i) => ({ key: String(i), weight: b }))).map((x) => x.amount)
    : bases.map(() => 0n);
  if (extraNon > 0n && sumBase <= 0n) fail('لا يوجد أساس لتوزيع الضريبة غير القابلة للخصم على البنود');
  return {
    mechanism, definition, version, rateH, pctH, confirmed: t.deductible_confirmed === true, reason: reason || null, nature: t.nature ?? null,
    customs, rcm: t.rcm ?? null, extraRec: mechanism === 'import_return' ? 0n : extraRec, extraNon: mechanism === 'import_return' ? 0n : extraNon,
    extraShares: mechanism === 'import_return' ? bases.map(() => 0n) : extraShares, credit, inputAccount: version.input_account_id as number,
  };
}

// The invoice's tax snapshot, the customs declaration (once per company), and for the unpaid import the disclosure
// prepared for the return: amounts in halalas as integer strings, never posted from the invoice.
async function recordTax(tx: Tx, c: Ctx, documentId: number, t: Treatment, d: {
  supplierId: number; branchId: number | null; shipmentId: number | null; currency: string; rate: bigint; date: string; external: string | null; lineVat: bigint; lineVatTotal: bigint;
}) {
  const v = t.version;
  const version = { id: v.id, effective_from: v.effective_from, rate: String(v.rate), name_ar: v.name_ar, name_en: v.name_en, for_purchase: v.for_purchase,
    for_sale: v.for_sale, reason_required: v.reason_required, input_account_id: v.input_account_id, output_account_id: v.output_account_id };
  const snapshot = {
    definition: { id: t.definition.id, code: t.definition.code, category: t.definition.category, mechanism: t.mechanism }, version,
    deductibility: { percent: (Number(t.pctH) / 100).toString(), confirmed: t.confirmed }, reason: t.reason, nature: t.nature,
    customs: t.customs && { reference: t.customs.reference, date: t.customs.date, base: t.customs.base.toString(), tax: t.customs.tax.toString() },
    rcm: t.rcm, posted: { lineVat: d.lineVatTotal.toString(), deductible: (d.lineVat + t.extraRec).toString(), extraNonDeductible: t.extraNon.toString(), credit: t.credit && { account_id: t.credit.account, amount: t.credit.amount.toString() } },
    currency: d.currency, rate: d.rate.toString(),
  };
  let disclosure = null;
  if (t.customs) {
    try {
      await tx.query(
        `insert into customs_declarations(company_id, customs_key, reference, declaration_date, document_id, mechanism, base_halalas, tax_halalas)
         values ($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint)`,
        [c.companyId, t.customs.key, t.customs.reference, t.customs.date, documentId, t.mechanism, t.customs.base.toString(), t.customs.tax.toString()]);
    } catch (e: any) {
      if (e?.code === '23505') fail('البيان الجمركي مستخدم في مستند معتمد سابق؛ لا يُستخدم مرة ثانية', 409, { field: 'tax.customs.reference' });
      throw e;
    }
  }
  if (t.mechanism === 'import_return') {
    const tax = t.customs!.tax;
    const input = roundRatio(tax * t.pctH, 10000n);
    const auth = await authorizationAt(tx, c, t.customs!.date);
    const { rows: [doc] } = await tx.query('select number, supplier_snapshot from pur_documents where id = $1', [documentId]);
    const warnings: string[] = [];
    if (!auth.valid) warnings.push('لا توجد موافقة سارية مسجلة لسداد ضريبة الاستيراد عبر الإقرار بتاريخ البيان؛ تحتاج مراجعة قبل الإقرار الفعلي');
    if (!t.confirmed) warnings.push('أهلية الخصم غير مؤكدة؛ الخصم المحتمل صفر');
    disclosure = {
      mechanism: 'import_return', draftOnly: true, nonPosting: true, authorizationValid: auth.valid, authorizationReference: auth.valid ? auth.record?.reference : null,
      customsKey: t.customs!.key,
      source: { invoiceId: documentId, invoiceReference: String(doc.number), externalReference: d.external, invoiceDate: d.date, partyId: d.supplierId,
        supplierName: doc.supplier_snapshot?.name ?? null, branchId: d.branchId, shipmentId: d.shipmentId, customsReference: t.customs!.reference,
        customsDate: t.customs!.date, taxId: t.definition.id, taxVersionId: v.id, currency: d.currency, rate: d.rate.toString() },
      amounts: { taxableBaseSAR: t.customs!.base.toString(), taxSAR: tax.toString(), inputSAR: input.toString(), outputSAR: tax.toString(), nonDeductibleSAR: (tax - input).toString() },
      deductibility: { percent: (Number(t.pctH) / 100).toString(), confirmed: t.confirmed }, snapshot: version, warnings,
    };
  }
  await tx.query(
    `insert into purchase_tax_snapshots(company_id, document_id, definition_id, version_id, mechanism, snapshot, disclosure) values ($1,$2,$3,$4,$5,$6,$7)`,
    [c.companyId, documentId, t.definition.id, v.id, t.mechanism, JSON.stringify(snapshot), disclosure && JSON.stringify(disclosure)]);
}

// The purchase orders an invoice bills (file 05 §6). Each order line is named by its identity, belongs to an approved
// order of this supplier, branch and currency, keeps its kind, item and unit, and is billed at most up to what is left.
// The orders are locked, so two invoices cannot both take the last quantity (CORE-01). When the orders sit on shipments
// the invoice inherits the one shipment, or the user names one of them; it never picks the first silently.
async function ordersOf(tx: Tx, c: Ctx, input: InvoiceInput, lines: InvoiceLineInput[], inv: { supplierId: number; branchId: number; currency: string }) {
  const named = lines.map((l) => (l.order_line_id == null || String(l.order_line_id).trim() === '' ? null : whole(l.order_line_id, 'بند الأمر')));
  const none = { shipmentId: null as number | null, single: null as number | null, orderIds: [] as number[], take: (_l: InvoiceLineInput, kind: string, _i: number | null, _n: number) => {
    if (input.order_id != null && String(input.order_id) !== '' && (kind === 'goods' || kind === 'direct')) fail('بنود البضاعة في فاتورة أمر الشراء تأتي من بنود الأمر');
    return null as { orderId: number; lineId: number; quantity: string | null; priceReason: string | null } | null;
  } };
  if (!named.some((x) => x != null)) {
    if (input.order_id != null && String(input.order_id) !== '') fail('اختر بنود أمر الشراء التي تفوترها هذه الفاتورة');
    return none;
  }
  const { rows: owners } = await tx.query('select id, order_id from purchase_order_lines where id = any($1::int[]) and company_id = $2', [named.filter((x) => x != null), c.companyId]);
  const ownerOf = new Map(owners.map((r) => [r.id as number, r.order_id as number]));
  for (const id of named) if (id != null && !ownerOf.has(id)) fail('بند أمر الشراء غير موجود');
  const orderIds = [...new Set(owners.map((r) => r.order_id as number))].sort((a, b) => a - b);
  if (input.order_id != null && String(input.order_id) !== '' && orderIds.some((o) => o !== Number(input.order_id))) fail('بند من أمر شراء آخر غير الأمر المختار');
  const locked = new Map<number, Awaited<ReturnType<typeof lockOrderForInvoice>>>();
  for (const id of orderIds) locked.set(id, await lockOrderForInvoice(tx, c, id, inv));
  const linked = [...new Set([...locked.values()].flatMap((o) => o.shipments))];
  let shipmentId: number | null = null;
  const asked = input.shipment_id != null && String(input.shipment_id) !== '' ? Number(input.shipment_id) : null;
  if (linked.length) {
    if (asked != null && !linked.includes(asked)) fail('الشحنة المختارة ليست من شحنات أمر الشراء');
    if (asked == null && linked.length > 1) fail('أمر الشراء مرتبط بأكثر من شحنة؛ اختر الشحنة صراحة');
    shipmentId = asked ?? linked[0];
  }
  return {
    shipmentId, single: orderIds.length === 1 ? orderIds[0] : null, orderIds,
    take: (line: InvoiceLineInput, kind: string, itemId: number | null, n: number) => {
      const id = named[n];
      if (id == null) {
        if (kind === 'goods' || kind === 'direct') fail(`البند ${n + 1}: صنف خارج أمر الشراء؛ أضفه إلى أمر معتمد أولًا`);
        return null;
      }
      const order = locked.get(ownerOf.get(id)!)!;
      const ol = order.remaining.get(id)!;
      const label = `البند ${n + 1} (أمر ${order.order.reference})`;
      // a direct cost on an order line names the line it serves (its allocation group); it bills none of its quantity
      if (kind === 'direct') {
        if (ol.kind !== 'fabric' || itemId !== ol.item_id) fail(`${label}: التكلفة المباشرة تخص صنف بند الأمر نفسه`);
        return { orderId: order.order.id as number, lineId: id, quantity: null as string | null, priceReason: null as string | null };
      }
      if (ol.kind === 'fabric') {
        if (kind !== 'goods' && kind !== 'direct') fail(`${label}: بند قماش في الأمر يُفوتر بضاعة`);
        if (itemId !== ol.item_id) fail(`${label}: الصنف لا يطابق بند الأمر`);
        if (line.unit_id == null || Number(line.unit_id) !== ol.unit_id) fail(`${label}: وحدة الفاتورة لا تطابق وحدة الأمر؛ لا يُحوّل بين الوحدات لحل التعارض`);
      } else {
        if (kind !== 'shared' && kind !== 'ineligible') fail(`${label}: بند خدمة في الأمر لا يصبح بضاعة`);
        if (Number(line.service_id) !== ol.item_id) fail(`${label}: الخدمة لا تطابق بند الأمر`);
      }
      const q = String(line.quantity ?? '').trim();
      if (!/^\d+(\.\d{1,3})?$/.test(q) || orderMilli(q) <= 0n) fail(`${label}: أدخل كمية هذه الفاتورة بوحدة الأمر`);
      const want = orderMilli(q);
      if (want > ol.remaining) fail(`${label}: الكمية ${orderQty(want)} تتجاوز المتبقي للفوترة ${orderQty(ol.remaining > 0n ? ol.remaining : 0n)}`, 409, { code: 'insufficient_remaining', field: `lines.${n}.quantity` });
      // the order's price and its discount share for this quantity; anything else is a variance with a reason
      let priceReason: string | null = null;
      if (ol.price != null) {
        const gross = amt(line.amount, 'القيمة');
        const disc = amt(line.discount ?? '0', 'الخصم');
        const expect = roundRatio(want * ol.price, 1000n);
        const expectDisc = discountShare({ ordered: ol.ordered, billed: ol.billed, discount: ol.discount, discountTaken: ol.discountTaken }, want);
        if (gross !== expect || disc !== expectDisc) {
          priceReason = String(line.price_reason ?? '').trim() || null;
          if (!priceReason) fail(`${label}: القيمة ${text(gross)} والخصم ${text(disc)} يختلفان عن أمر الشراء (${text(expect)} وخصم ${text(expectDisc)}). اذكر سبب الفرق`, 400, { code: 'price_variance', field: `lines.${n}.price_reason` });
          if (!isManager(c)) fail(`${label}: فرق السعر أو الخصم عن أمر الشراء يعتمده مدير الشركة`, 403, { code: 'not_permitted' });
        }
        ol.discountTaken += disc;
      }
      ol.remaining -= want;
      ol.billed += want;
      return { orderId: order.order.id as number, lineId: id, quantity: orderQty(want) as string | null, priceReason };
    },
  };
}

// A direct purchase: the goods are bought and received at once, with no shipment to gather costs on. It runs the same
// cycle a shipment runs, in one transaction: a shipment of its own (received), the invoice on it, the allocation (each
// line's cost on its own item) and the receipt into the warehouse. The supplier's invoice is still the only cost source.
export async function postInvoice(tx: Tx, c: Ctx, input: InvoiceInput) {
  if (!input.receive_now || input.shipment_id) return postInvoiceOn(tx, c, input);
  requireOp(c, 'fabric');
  const requestId = input.request_id ? String(input.request_id) : null;
  if (requestId) {
    const { rows: [done] } = await tx.query(`select shipment_id from pur_documents where company_id = $1 and request_id = $2 and kind = 'invoice'`, [c.companyId, requestId]);
    if (done) return postInvoiceOn(tx, c, { ...input, shipment_id: done.shipment_id }); // the saved invoice comes back as it was
  }
  const branchId = await branchOf(tx, c, input.branch_id);
  const wh = input.warehouse_id
    ? await warehouse(tx, c, input.warehouse_id)
    : (await tx.query('select id, branch_id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branchId])).rows[0];
  if (!wh) fail('لا يوجد مستودع في هذا الفرع لاستلام البضاعة', 400, { field: 'warehouse_id' });
  if (wh.branch_id !== branchId) fail('المستودع من فرع آخر', 400, { field: 'warehouse_id' });
  const ship = await openShipment(tx, c, { name: `شراء مباشر${input.external_ref ? ' — ' + String(input.external_ref).trim() : ''}`, party_id: Number(input.party_id), branch_id: branchId, ownership: 'received' });
  const saved = await postInvoiceOn(tx, c, { ...input, shipment_id: ship.id });
  const { rows: goods } = await tx.query(
    `select item_id, sum(metres)::bigint::text as metres, sum(rolls)::int as rolls from purchasing_document_lines
     where document_id = $1 and kind = 'goods' and item_id is not null group by item_id order by item_id`, [saved.id]);
  if (goods.length) {
    const short = goods.find((g) => BigInt(g.metres) <= 0n);
    if (short) fail('أدخل مجموع أمتار اللفات الفعلي حتى تدخل البضاعة المخزون مباشرة', 400, { field: 'lines.metres' });
    await approveAllocation(tx, c, { shipment_id: ship.id, method: 'financial' });
    await postReceipt(tx, c, { date: input.date, warehouse_id: wh.id, shipment_id: ship.id,
      lines: goods.map((g) => ({ item_id: g.item_id, metres: qtyText(BigInt(g.metres)), rolls_count: g.rolls || undefined })) } as ReceiptInput);
  }
  return { ...saved, shipment_id: ship.id, received_into: goods.length ? wh.id : null };
}

async function postInvoiceOn(tx: Tx, c: Ctx, input: InvoiceInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const supplierId = await party(tx, c, input.party_id, requestId ? undefined : { branchId });
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const fingerprint = JSON.stringify({ invoice: input.external_ref ?? null, currency, rate: rate.toString(), lines: input.lines ?? [], tax: input.tax ?? null });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  if (requestId) await supplierOpen(tx, c, supplierId, branchId);
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  if (!linesIn.length) fail('أدخل بنود الفاتورة');
  const orders = await ordersOf(tx, c, input, linesIn, { supplierId, branchId: branchId!, currency });
  const ship = orders.shipmentId ? await shipment(tx, c, orders.shipmentId) : input.shipment_id ? await shipment(tx, c, Number(input.shipment_id)) : null;
  // an order billed on a shipment is that shipment's order: the link the order and shipment screens show follows the invoice
  if (ship) for (const orderId of orders.orderIds) {
    const { rowCount } = await tx.query(
      `insert into purchase_order_shipments(company_id, order_id, shipment_id, order_revision, linked_by)
       select company_id, id, $2, revision, $3 from purchase_orders where id = $1 on conflict do nothing`, [orderId, ship.id, c.userId]);
    if (rowCount) await tx.query(`insert into shipment_events(company_id, shipment_id, action, after, created_by) select $1, $2, 'link_order', json_build_object('order_id', id, 'reference', reference, 'by', 'invoice'), $3 from purchase_orders where id = $4`,
      [c.companyId, ship.id, c.userId, orderId]);
  }
  const treat = input.tax ? await taxTreatment(tx, c, input, { date, supplierId, rate, lines: linesIn }) : null;
  if (input.external_ref) {
    // the same number whatever its spaces, letter case or Unicode form (PINV-17); the unique index backs this under concurrency
    const { rows } = await tx.query(
      `select number from pur_documents where company_id = $1 and party_id = $2 and kind = 'invoice'
         and lower(normalize(regexp_replace(external_ref, '\\s+', '', 'g'), NFKC)) = lower(normalize(regexp_replace($3, '\\s+', '', 'g'), NFKC))`,
      [c.companyId, supplierId, String(input.external_ref)]);
    if (rows.length) fail(`رقم فاتورة المورد مسجل سابقًا لهذا المورد (فاتورة المشتريات ${rows[0].number})`, 409, { field: 'external_ref' });
  }
  let eligible = 0n, vatRec = 0n, expense = 0n, original = 0n, originalNet = 0n, originalTax = 0n;
  const ownExpense = new Map<number, bigint>();
  // input VAT of lines with their own treatment, by that treatment's input account
  const lineInputs = new Map<number, bigint>();
  type Split = { shipmentId: number | null; base: bigint; metres: bigint; rolls: number };
  type Kept = {
    kind: string; itemId: number | null; base: bigint; metres: bigint; rolls: number; pricing: string;
    splits: Split[]; description: string | null; method: string | null; group: string | null;
    originalNet: bigint; originalDiscount: bigint; originalTax: bigint;
    netBase: bigint; discountBase: bigint; taxBase: bigint; recoverablePpm: bigint; unitSnapshot: Record<string, unknown> | null; itemSnapshot: Record<string, unknown> | null;
    orderId: number | null; orderLineId: number | null; orderQuantity: string | null; priceReason: string | null; beneficiary: number | null;
    taxSnapshot: Record<string, unknown> | null;
  };
  const stored: Kept[] = [];
  // a cost on one item («direct») belongs to goods of this purchase: the shipment's items or a goods line of this invoice
  const invoiceGoods = new Set(linesIn.filter((l) => String(l.kind ?? 'goods') === 'goods').map((l) => Number(l.item_id)));
  const shipmentGoods = ship ? new Set((await tx.query('select item_id from item_caps where shipment_id = $1', [ship.id])).rows.map((r) => r.item_id as number)) : new Set<number>();
  for (const line of linesIn) {
    const kind = String(line.kind ?? 'goods');
    if (!['goods', 'direct', 'shared', 'ineligible'].includes(kind)) fail('نوع بند الفاتورة غير معروف');
    const net = amt(line.amount, 'الصافي');
    const discount = amt(line.discount ?? '0', 'الخصم');
    if (discount > net) fail('الخصم أكبر من صافي البند');
    // under a treatment the line VAT comes from the definition's rate (domestic) or is not on the supplier at all
    // a line's own domestic treatment wins over the invoice's; import and reverse charge are invoice-level only
    // a line billed from an order line inherits that line's reason when the invoice line states none and the treatment is the same
    if (line.tax?.definition_id != null && line.order_line_id && !String(line.tax.reason ?? '').trim()) {
      const { rows: [ol] } = await tx.query('select tax_definition_id, tax_reason from purchase_order_lines where id = $1 and company_id = $2', [Number(line.order_line_id), c.companyId]);
      if (ol?.tax_reason && Number(ol.tax_definition_id) === Number(line.tax.definition_id)) line.tax = { ...line.tax, reason: ol.tax_reason };
    }
    const lt = line.tax?.definition_id != null && String(line.tax.definition_id) !== '' ? await lineTax(tx, c, line.tax, { date, supplierId, n: stored.length }) : null;
    if (lt && treat && treat.mechanism !== 'domestic') fail('لا تُخلط معالجة بند محلية مع معالجة استيراد أو احتساب عكسي للفاتورة', 400, { code: 'field_invalid', field: `lines.${stored.length}.tax` });
    const vat = lt ? roundRatio((net - discount) * lt.rateH, 10000n) : treat ? (treat.mechanism === 'domestic' ? roundRatio((net - discount) * treat.rateH, 10000n) : 0n) : amt(line.vat ?? '0', 'الضريبة');
    const pctH = lt ? lt.pctH : treat ? treat.pctH : (line.recoverable_percent == null ? (line.recoverable === false ? 0n : 100n) : BigInt(line.recoverable_percent)) * 100n;
    if (pctH < 0n || pctH > 10000n) fail('نسبة استرداد الضريبة بين 0 و 100');
    const base = toBase(net - discount, rate);
    const vatBase = toBase(vat, rate);
    const rec = roundRatio(vatBase * pctH, 10000n);
    if (lt && rec > 0n) lineInputs.set(lt.inputAccount, (lineInputs.get(lt.inputAccount) ?? 0n) + rec);
    // the non-deductible part of customs or reverse-charge VAT joins this line's cost, never the supplier's amount
    const non = vatBase - rec + (treat?.extraShares[stored.length] ?? 0n);
    let metres = mtr(line.metres ?? '0', 'الأمتار');
    let rolls = whole(line.rolls ?? 0, 'اللفات');
    let pricing = line.pricing_unit === 'roll' ? 'roll' : 'metre';
    let unitSnapshot: Record<string, unknown> | null = null;
    if (line.unit_id != null && String(line.unit_id) !== '') {
      if (!line.item_id) fail('الوحدة لبند صنف');
      const lu = await lineUnit(tx, c, Number(line.item_id), line.unit_id, line.quantity);
      if (lu.unit.conversion === 'variable') {
        // a roll count says nothing about length: the metres are the real lengths, when known
        rolls = Number(lu.quantity); pricing = 'roll';
      } else {
        // the engine keeps metres to two places; the exact conversion stays in the line's snapshot
        const engine = metresAtQ(lu.metres!);
        if (line.metres != null && String(line.metres).trim() !== '' && metres !== engine) fail(`الأمتار لا تطابق تحويل الوحدة (${lu.metres} متر)`);
        metres = engine; pricing = 'metre';
      }
      unitSnapshot = { ...lu.snapshot, engine_metres: qtyText(metres) };
    }
    original += net - discount + vat;
    originalNet += net - discount;
    originalTax += vat;
    vatRec += rec;
    const cost = base + non;
    const splits = await splitLine(tx, c, { kind, line, cost, metres, rolls, fallback: ship });
    for (const part of splits) {
      if (part.shipmentId == null) continue;
      const target = part.shipmentId === ship?.id ? ship : await shipment(tx, c, part.shipmentId);
      if (heldBeforeControl(target)) fail('لم تنتقل السيطرة — لا تُثبت تكلفة اقتناء مؤهلة', 409, { code: 'before_control', shipment_id: target.id, shipment_number: target.number });
    }
    if (kind === 'ineligible') expense += cost; else eligible += cost;
    const itemId = kind === 'shared' || kind === 'ineligible' ? null : (await itemOf(tx, c, line.item_id)).id;
    if (itemId) await assertUsable(tx, c, itemId, 'purchase');
    if (kind === 'direct' && itemId && !line.order_line_id && !(Array.isArray(line.shipments) && line.shipments.length)
      && !invoiceGoods.has(itemId) && !shipmentGoods.has(itemId))
      fail(ship ? `البند ${stored.length + 1}: الصنف ليس من بضاعة الشحنة ${ship.number ?? ''}`.trim() : `البند ${stored.length + 1}: الصنف ليس من بضاعة هذه الفاتورة`, 400, { field: `lines.${stored.length}.item_id` });
    let serviceSnap: Record<string, any> | null = null;
    if ((kind === 'shared' || kind === 'ineligible') && line.service_id != null && String(line.service_id) !== '') {
      await assertUsable(tx, c, Number(line.service_id), 'purchase', { service: true });
      const snap: Record<string, any> = { ...(await itemSnapshot(tx, c, Number(line.service_id))), service_id: Number(line.service_id) };
      serviceSnap = snap;
      // a direct (not capitalised) service lands on its own cost or expense account; a shipment-eligible one on the shipment
      // or, as an asset not spread over goods, on the service's own asset account
      if (kind === 'ineligible' && line.asset) {
        if (!snap.service_asset_account_id) fail('بطاقة الخدمة بلا حساب أصل؛ اختر «أصل — بدون توزيع» وحسابه في البطاقة', 400, { field: 'lines.service_id' });
        snap.posting_account_id = snap.service_asset_account_id;
      }
      const own = kind === 'ineligible' ? (snap.posting_account_id ?? snap.expense_account_id) : null;
      if (own) ownExpense.set(own, (ownExpense.get(own) ?? 0n) + cost);
    } else if (line.asset) fail('بند الأصل يحتاج بطاقة خدمة يُؤخذ منها حسابه', 400, { field: 'lines.service_id' });
    else if (line.service_id != null && String(line.service_id) !== '') fail('بطاقة الخدمة على بند تكلفة مشتركة أو غير مؤهلة، لا على بند بضاعة');
    const itemSnap = itemId ? await itemSnapshot(tx, c, itemId) : serviceSnap;
    const billed = orders.take(line, kind, itemId, stored.length);
    let beneficiary: number | null = kind === 'direct' && billed ? billed.lineId : null;
    if (kind === 'direct' && line.beneficiary_order_line_id != null && String(line.beneficiary_order_line_id) !== '') {
      const { rows: [ol] } = await tx.query(
        `select l.id, l.item_id from purchase_order_lines l join purchase_orders o on o.id = l.order_id
         where l.id = $1 and l.company_id = $2 and o.state = 'approved' and l.kind = 'fabric'`, [whole(line.beneficiary_order_line_id, 'بند الأمر المستفيد'), c.companyId]);
      if (!ol || ol.item_id !== itemId) fail(`البند ${stored.length + 1}: بند الأمر المستفيد غير موجود أو لصنف آخر`, 400, { code: 'source_missing' });
      beneficiary = ol.id;
    }
    stored.push({
      orderId: billed?.orderId ?? null, orderLineId: billed?.lineId ?? null, orderQuantity: billed?.quantity ?? null,
      priceReason: billed?.priceReason ?? null, beneficiary,
      taxSnapshot: lt ? { definition_id: lt.definition.id, code: lt.definition.code, category: lt.definition.category, version_id: lt.version.id,
        rate: String(lt.version.rate), tax_point: date, base: text(base), amount: text(vatBase), deductible_percent: (Number(lt.pctH) / 100).toString(),
        recoverable: text(rec), non_recoverable: text(vatBase - rec), reason: lt.reason } : null,
      kind, itemId, base: cost, metres, rolls, pricing, splits,
      description: line.description?.trim() || null,
      method: line.allocation_method ? String(line.allocation_method) : null,
      group: line.margin_group?.trim() || null,
      originalNet: net, originalDiscount: discount, originalTax: vat,
      netBase: base, discountBase: toBase(discount, rate), taxBase: vatBase, recoverablePpm: pctH * 100n, unitSnapshot, itemSnapshot: itemSnap,
    });
  }
  let ap = eligible + vatRec + expense - (treat?.extraNon ?? 0n);
  let taxConv = 0n;
  if (treat && input.tax_amount_base != null) fail('ضريبة الريال النظامية لا تُدخل مع معالجة ضريبية محددة؛ تحسب من التعريف أو البيان');
  if (input.tax_amount_base != null && originalTax > 0n) {
    const declared = amt(input.tax_amount_base, 'الضريبة النظامية');
    const conv = taxConversion({ net: originalNet, tax: originalTax, fx: rate, taxAmountBase: declared });
    const recShare = originalTax === 0n ? 100n : roundRatio(vatRec * 100n, toBase(originalTax, rate) || 1n);
    vatRec = roundRatio(declared * recShare, 100n);
    ap = conv.payable + expense;
    taxConv = conv.difference;
  }
  const clearing = eligible > 0n ? await role(tx, c, 'clearing', date) : 0;
  const extraRec = treat?.extraRec ?? 0n;
  const vatAcc = vatRec + extraRec > 0n ? (treat ? treat.inputAccount : await role(tx, c, 'input_vat', date)) : 0;
  const ownTotal = [...ownExpense.values()].reduce((a, b) => a + b, 0n);
  const expAcc = expense - ownTotal > 0n ? await role(tx, c, 'ineligible', date) : 0;
  const payAcc = await payables(tx, c, date, supplierId);
  const journal: Line[] = [];
  if (eligible > 0n) journal.push({ account_id: clearing, debit: text(eligible) });
  const ownInput = [...lineInputs.values()].reduce((a, b) => a + b, 0n);
  if (vatRec + extraRec - ownInput > 0n) journal.push({ account_id: vatAcc, debit: text(vatRec + extraRec - ownInput) });
  for (const [account, amount] of lineInputs) journal.push({ account_id: account, debit: text(amount) });
  if (expense - ownTotal > 0n) journal.push({ account_id: expAcc, debit: text(expense - ownTotal) });
  for (const [account, amount] of ownExpense) journal.push({ account_id: account, debit: text(amount) });
  journal.push({ account_id: payAcc, credit: text(ap), party_id: supplierId });
  // customs VAT paid from the company's bank or cash; reverse charge self-assessed on the output account
  if (treat?.credit) journal.push({ account_id: treat.credit.account, credit: text(treat.credit.amount) });
  if (taxConv > 0n) journal.push({ account_id: await role(tx, c, 'tax_conversion', date), debit: text(taxConv) });
  if (taxConv < 0n) journal.push({ account_id: await role(tx, c, 'tax_conversion', date), credit: text(-taxConv) });
  const saved = await postJournal(tx, c, {
    kind: 'invoice', date, branchId, partyId: supplierId, requestId, description: 'فاتورة مشتريات أقمشة',
    lines: journal, shipmentId: ship?.id ?? null, fingerprint, currency, rate, external: input.external_ref ? String(input.external_ref) : null,
    orderId: orders.single,
    dates: {
      issue: dateOr(input.issue_date, date), supply: dateOr(input.supply_date, null),
      due: dateOr(input.due_date, null) ?? await dueFromTerms(tx, c, supplierId, dateOr(input.issue_date, date)!), taxPoint: dateOr(input.tax_point_date, null),
      snapshot: await supplierSnapshot(tx, c, supplierId),
    },
  });
  await insertLot(tx, c, {
    partyId: supplierId, documentId: saved.id, shipmentId: ship?.id ?? null, currency, kind: 'payable',
    original, carrying: ap, historical: ap, rate, date, accountId: payAcc,
  });
  if (treat) await recordTax(tx, c, saved.id, treat, { supplierId, branchId, shipmentId: ship?.id ?? null, currency, rate, date, external: input.external_ref ?? null,
    lineVat: vatRec, lineVatTotal: stored.reduce((s, l) => s + l.taxBase, 0n) });
  const late: Line[] = [];
  const touched = new Set<number>();
  let lineNo = 0;
  for (const line of stored) {
    lineNo += 1;
    const { rows: [row] } = await tx.query(
      `insert into purchasing_document_lines(company_id, document_id, line_no, kind, item_id, description, pricing_unit,
         metres, rolls, original_net, original_discount, original_tax, net_base, discount_base, tax_base,
         recoverable_ppm, allocation_method, margin_group, unit_snapshot, item_snapshot, order_id, order_line_id, order_quantity, price_reason, tax_snapshot)
       values ($1,$2,$3,$4,$5,$6,$7,$8::bigint,$9,$10::bigint,$11::bigint,$12::bigint,$13::bigint,$14::bigint,$15::bigint,$16::bigint,$17,$18,$19,$20,$21,$22,$23::numeric,$24,$25)
       returning id`,
      [c.companyId, saved.id, lineNo, line.kind, line.itemId, line.description, line.pricing,
        line.metres.toString(), line.rolls, line.originalNet.toString(), line.originalDiscount.toString(),
        line.originalTax.toString(), line.netBase.toString(), line.discountBase.toString(), line.taxBase.toString(),
        line.recoverablePpm.toString(), line.method, line.group, line.unitSnapshot && JSON.stringify(line.unitSnapshot), line.itemSnapshot && JSON.stringify(line.itemSnapshot),
        line.orderId, line.orderLineId, line.orderQuantity, line.priceReason, line.taxSnapshot && JSON.stringify(line.taxSnapshot)]);
    if (line.taxBase !== 0n) {
      await tx.query(
        `insert into document_tax_components(company_id, document_id, line_id, kind, rate_ppm, original_base, original_amount, taxable_base, amount_base, recoverable_base)
         values ($1,$2,$3,'vat',0,$4::bigint,$5::bigint,$6::bigint,$7::bigint,$8::bigint)`,
        [c.companyId, saved.id, row.id, (line.originalNet - line.originalDiscount).toString(), line.originalTax.toString(),
          line.netBase.toString(), line.taxBase.toString(), roundRatio(line.taxBase * line.recoverablePpm, RATE).toString()]);
    }
    for (const part of line.splits) {
      await tx.query(
        `insert into purchase_line_shipment_allocations(company_id, line_id, shipment_id, scope, base_amount, metres, rolls)
         values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7)`,
        [c.companyId, row.id, part.shipmentId, part.shipmentId == null && line.kind !== 'ineligible' ? 'unallocated' : 'shipment',
          part.base.toString(), part.metres.toString(), part.rolls]);
      if (part.shipmentId == null) {
        if (line.kind !== 'ineligible') {
          await tx.query(
            `insert into unallocated_cost(company_id, document_id, line_id, party_id, base_amount, remaining_base)
             values ($1,$2,$3,$4,$5::bigint,$5::bigint)`,
            [c.companyId, saved.id, row.id, supplierId, part.base.toString()]);
        }
        continue;
      }
      touched.add(part.shipmentId);
      // the allocation group: the order line a goods line bills (or the invoice line itself); a direct cost's beneficiary
      const groupKey = line.kind === 'goods' ? (line.orderLineId ? `ol:${line.orderLineId}` : `dl:${row.id}`)
        : line.kind === 'direct' && line.beneficiary ? `ol:${line.beneficiary}` : null;
      late.push(...await applyShipmentSource(tx, c, {
        documentId: saved.id, shipmentId: part.shipmentId, itemId: line.itemId, kind: line.kind, pricing: line.pricing,
        base: part.base, metres: part.metres, rolls: part.rolls, date, clearing, lineId: row.id, groupKey,
      }));
    }
  }
  for (const taxLine of input.taxes ?? []) await saveTaxComponent(tx, c, saved.id, taxLine, rate);
  if (stored.some((l) => l.kind === 'shared')) {
    for (const id of touched) {
      await tx.query(`update allocation_versions set status = 'stale' where company_id = $1 and shipment_id = $2 and status = 'approved'`, [c.companyId, id]);
    }
  }
  if (late.length) {
    await postOwnedEntry(tx, c, {
      date, description: 'تسوية تكلفة لاحقة على متوسط الشركة', purpose: 'normal', branch_id: branchId,
      request_id: requestId ? `pur-late:${requestId}` : undefined, reference: `late:${saved.number}`,
      lines: late.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
  }
  return saved;
}

// The shipment cycle (final fix file 2026-10-22 §3): costs are gathered and their allocation approved first; the first
// approved stock receipt locks the shipment's cost. From then on no cost source joins it and no allocation replaces
// the approved one; the rest of the metres are received at the same final cost. The shipment row is locked so a
// receipt and a cost change sent at the same moment are serialised and the later one sees the first.
export const COST_LOCKED = 'تكلفة هذه الشحنة مقفلة بعد بدء الاستلام المخزني. لا يمكن إضافة تكاليف أو إعادة توزيعها.';
export const NOT_READY_TO_RECEIVE = 'لا يمكن استلام البضاعة قبل اكتمال التكاليف الفعلية واعتماد توزيعها.';
async function costLocked(tx: Tx, c: Ctx, shipmentId: number, lock = true) {
  if (lock) await tx.query('select id from shipments where id = $1 and company_id = $2 for update', [shipmentId, c.companyId]);
  const { rows: [r] } = await tx.query(
    `select (exists (select 1 from item_caps where shipment_id = $1 and (taken_metres > 0 or taken_rolls > 0))
          or exists (select 1 from grni_lines where shipment_id = $1)) as locked`, [shipmentId]);
  return !!r.locked;
}

// One eligible cost source joins a shipment: goods and direct costs build the item's cap; a direct cost that arrives
// after metres of that item were received is split by the fate of those metres, so the received part reaches stock
// (and through the replay, cost of goods sold for what was sold) and the unreceived part stays on the clearing account.
async function applyShipmentSource(tx: Tx, c: Ctx, a: {
  documentId: number; shipmentId: number; itemId: number | null; kind: string; pricing: string;
  base: bigint; metres: bigint; rolls: number; date: string; clearing: number; lineId?: number | null; groupKey?: string | null;
}): Promise<Line[]> {
  const late: Line[] = [];
  if (await costLocked(tx, c, a.shipmentId)) fail(COST_LOCKED, 409, { code: 'cost_locked' });
  await tx.query(
    `insert into shipment_sources(company_id, shipment_id, document_id, item_id, kind, pricing_unit, base_amount, metres, rolls, line_id, group_key)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint,$9,$10,$11)`,
    [c.companyId, a.shipmentId, a.documentId, a.itemId, a.kind, a.pricing, a.base.toString(), a.metres.toString(), a.rolls, a.lineId ?? null, a.groupKey ?? null]);
  if (a.kind !== 'goods' && a.kind !== 'direct') return late;
  const { rows: [cap] } = await tx.query('select * from item_caps where shipment_id = $1 and item_id = $2', [a.shipmentId, a.itemId]);
  const takenMetres = cap ? BigInt(cap.taken_metres) : 0n;
  const openMetres = cap ? BigInt(cap.metres) - takenMetres : 0n;
  if (a.metres === 0n && a.rolls === 0 && cap && takenMetres > 0n) {
    const stock = slice(a.base, takenMetres, openMetres);
    await tx.query('update item_caps set goods_base = goods_base + $3::bigint, goods_taken = goods_taken + $4::bigint where shipment_id = $1 and item_id = $2',
      [a.shipmentId, a.itemId, a.base.toString(), stock.toString()]);
    late.push(...await spreadLate(tx, c, { documentId: a.documentId, shipmentId: a.shipmentId, itemId: a.itemId!, stock, date: a.date, clearing: a.clearing }));
    await bucketCost(tx, c, a.documentId, a.shipmentId, a.itemId!, [
      { bucket: 'stock', amount: stock }, { bucket: 'unreceived', amount: a.base - stock },
    ]);
  } else {
    await upsertCap(tx, c, a.shipmentId, a.itemId!, { metres: a.metres, rolls: a.rolls, goods: a.base, pricing: a.pricing });
  }
  return late;
}

// The received share of a later cost difference: spread over the shipment's receipts of the item by their metres, then
// the company replay sends each part where those metres are now (stock, cost of goods sold, a return, a loss). The
// part for metres not received yet is not touched here: it stays on the shipment's clearing account.
async function spreadLate(tx: Tx, c: Ctx, a: { documentId: number; shipmentId: number; itemId: number; stock: bigint; date: string; clearing: number }): Promise<Line[]> {
  if (a.stock === 0n) return [];
  const before = await lockVal(tx, c, a.itemId);
  const { rows: events } = await tx.query(
    `select id, qty::text from stock_events where company_id = $1 and item_id = $2 and shipment_id = $3 and kind = 'receipt' and qty > 0 order by seq`,
    [c.companyId, a.itemId, a.shipmentId]);
  if (!events.length) fail('لا يوجد استلام على الشحنة لتوزيع فرق التكلفة عليه');
  for (const slot of allocate(a.stock, events.map((e) => ({ key: String(e.id), weight: BigInt(e.qty) })))) {
    if (slot.amount === 0n) continue;
    await tx.query('insert into stock_cost_adjustments(company_id, event_id, amount, document_id) values ($1,$2,$3::bigint,$4)',
      [c.companyId, Number(slot.key), slot.amount.toString(), a.documentId]);
  }
  const lines = await effectLines(tx, c, a.itemId, a.date, before);
  lines.push(a.stock > 0n ? { account_id: a.clearing, credit: text(a.stock) } : { account_id: a.clearing, debit: text(-a.stock) });
  return lines;
}

// Is the shipment's allocation the one its costs need? Before any receipt, an approved version must match every
// source exactly. Once receipts started, the version that was used stays valid for direct costs that arrive later
// (they follow their own item's fate); only a newer shared source asks for a re-approval (which settles the difference).
async function allocationReady(tx: Tx, c: Ctx, shipmentId: number) {
  const { rows: sources } = await tx.query(
    `select ss.id, ss.base_amount::text, ss.metres::text, ss.rolls, ss.kind, d.created_at from shipment_sources ss join pur_documents d on d.id = ss.document_id
     where ss.shipment_id = $1 order by ss.id`, [shipmentId]);
  if (!sources.some((r) => r.kind === 'shared')) return true;
  // only the approved version of exactly the current sources: a source changed after approval needs a new approval
  const { rows: [exact] } = await tx.query(`select id from allocation_versions where shipment_id = $1 and status = 'approved' and signature = $2`, [shipmentId, signatureOf(sources)]);
  return !!exact;
}

async function capsOf(tx: Tx, shipmentId: number) {
  const { rows } = await tx.query('select * from item_caps where shipment_id = $1 order by item_id', [shipmentId]);
  return rows;
}

export type AllocationInput = {
  shipment_id: Id;
  method?: string;
  label?: string;
  manual?: Record<string, string>;
  revenue?: { item_id: Id; amount: Decimal }[];
  // One method per shared source. Mixed plans are the normal case (PUR-AT05).
  pools?: { source_id: Id; method: string; manual?: Record<string, string> }[];
  // clearance planning on the full landed cost: per item its normal and clearance rolls, a clearance roll's price and,
  // when the source has no roll count, a planning roll count (shown as a planning average, never a receipt)
  clearance?: { item_id: Id; normal?: number | string; clear?: number | string; clear_price?: Decimal | null; rolls?: number | string }[];
  clearance_basis?: 'count' | 'value';
  // the unit of clear_price: per clearance roll (default) or the total for the row's selected clearance rolls
  clear_price_unit?: 'roll' | 'total';
  // reference selling prices per metre or per yard (R = round2(quantity × price)); revenue amounts still accepted
  prices?: { item_id: Id; price: Decimal; unit?: 'metre' | 'yard' }[];
  // documented roll counts for the roll method when the invoices state none (a count per item, whole and positive)
  roll_counts?: Record<string, number | string>;
  // a count per item for showing an average roll cost (display only; kept with a saved version, changes no share)
  display_rolls?: Record<string, number | string>;
  // why a profit-based method (ability / margin) is a fair basis for inventory cost; a manager approves it (file 07 §2)
  policy_reason?: string;
  // a manual allocation's documentation (B02): why these shares, and the statement or reference that supports them
  manual_reason?: string;
  manual_evidence?: string;
  // the date a re-approval after receipts settles its difference on (defaults to today)
  date?: string;
};

const PROFIT_METHODS = new Set(['ability', 'margin']);

// The sources, caps and reference prices an allocation is measured against.
// Everything below reads this one snapshot so two methods compare like for like.
async function allocationBasis(tx: Tx, c: Ctx, shipmentId: number) {
  const caps = await capsOf(tx, shipmentId);
  if (!caps.length) fail('لا توجد بنود بضاعة على الشحنة');
  const { rows: sources } = await tx.query(
    `select id, base_amount::text, metres::text, rolls, kind, document_id, item_id, line_id, group_key from shipment_sources
     where shipment_id = $1 order by id`, [shipmentId]);
  const sharedSources = sources.filter((s) => s.kind === 'shared');
  const shared = sharedSources.reduce((s, r) => s + BigInt(r.base_amount), 0n);
  const direct: Record<string, bigint> = {}, metres: Record<string, bigint> = {};
  const rolls: Record<string, bigint> = {}, revenue: Record<string, bigint> = {};
  for (const cap of caps) {
    const key = String(cap.item_id);
    direct[key] = BigInt(cap.goods_base);
    metres[key] = BigInt(cap.metres);
    rolls[key] = BigInt(cap.rolls);
    revenue[key] = BigInt(cap.revenue);
  }
  return { caps, sources, sharedSources, shared, direct, metres, rolls, revenue, signature: signatureOf(sources), ...groupsOf(sources, caps) };
}

type Basis = Awaited<ReturnType<typeof allocationBasis>>;

// The roll method's base: the invoices' roll counts, or documented counts given for this allocation (whole, positive).
// Rolls received are not a base on their own: unequal lengths say nothing about the service each item used.
function withRollCounts(basis: Basis, counts?: Record<string, number | string>): Basis {
  if (!counts || !Object.keys(counts).length) return basis;
  const rolls = { ...basis.rolls };
  for (const [key, raw] of Object.entries(counts)) {
    const t = String(raw ?? '').trim();
    if (t === '') continue;
    if (!/^\d+$/.test(t) || BigInt(t) <= 0n) fail(`عدد لفات الصنف ${key} عدد صحيح موجب`, 400, { code: 'field_invalid', field: 'roll_counts' });
    if (!(key in rolls)) fail(`الصنف ${key} ليس على الشحنة`, 400, { code: 'source_missing' });
    rolls[key] = BigInt(t);
  }
  return { ...basis, rolls };
}
// The reference revenue of a scenario is what the person sees: when the screen sends its prices (even none), each
// item's R comes from those prices only, so an item with no price shows no R and a profit method stays incomplete.
// What an earlier scenario stored on the shipment is never used behind an empty field (review 2026-10-22 R07).
function withScenarioPrices(basis: Basis, input: AllocationInput): Basis {
  if (!Array.isArray(input.prices) || input.revenue?.length) return basis;
  const revenue: Record<string, bigint> = Object.fromEntries(Object.keys(basis.revenue).map((k) => [k, 0n]));
  for (const row of input.prices) {
    const key = String(whole(row.item_id, 'الصنف'));
    if (!(key in revenue) || String(row.price ?? '').trim() === '') continue;
    const price = amt(row.price, 'سعر البيع المرجعي');
    const m = basis.metres[key];
    revenue[key] = row.unit === 'yard' ? roundRatio(m * price * 10000n, 9144n * QTY) : roundRatio(m * price, QTY);
  }
  return { ...basis, revenue };
}
// The count typed per item for an average roll cost: blank means not set; otherwise a whole positive number.
function displayRollsOf(input: AllocationInput) {
  const out = new Map<string, number>();
  for (const [key, raw] of Object.entries(input.display_rolls ?? {})) {
    const t = String(raw ?? '').trim();
    if (t === '') continue;
    if (!/^\d+$/.test(t) || Number(t) <= 0) fail(`عدد متوسط اللفة للصنف ${key} عدد صحيح موجب`, 400, { code: 'field_invalid', field: 'display_rolls' });
    out.set(key, Number(t));
  }
  return out;
}
type GroupLine = { source_id: number; line_id: number | null; base: bigint; metres: bigint; rolls: bigint };
type Group = { key: string; item_id: number; base: bigint; metres: bigint; rolls: bigint; direct: bigint; lines: GroupLine[] };

// Allocation groups (spec 2026-10-20 «مستوى التجميع والتقريب»): one per order line a shipment's goods bill (or per invoice
// line without an order), never per item name. A direct cost joins the group it names, or the item's only group. When
// an item has more than one group the methods run over groups; otherwise groups and items are the same thing.
function groupsOf(sources: any[], caps: any[]) {
  const groups = new Map<string, Group>();
  const ofItem = (itemId: number) => [...groups.values()].filter((g) => g.item_id === itemId);
  for (const src of sources.filter((x) => x.kind === 'goods')) {
    const key = src.group_key ?? `item:${src.item_id}`;
    const g: Group = groups.get(key) ?? { key, item_id: src.item_id, base: 0n, metres: 0n, rolls: 0n, direct: 0n, lines: [] };
    g.base += BigInt(src.base_amount); g.metres += BigInt(src.metres); g.rolls += BigInt(src.rolls);
    g.lines.push({ source_id: src.id, line_id: src.line_id, base: BigInt(src.base_amount), metres: BigInt(src.metres), rolls: BigInt(src.rolls) });
    groups.set(key, g);
  }
  let unassigned: string | null = null;
  for (const src of sources.filter((x) => x.kind === 'direct')) {
    let g = src.group_key ? groups.get(src.group_key) : undefined;
    if (!g) {
      const mine = ofItem(src.item_id);
      if (mine.length > 1) { unassigned = `تكلفة مباشرة على صنف له أكثر من بند أمر في الشحنة؛ حدد بند الأمر المستفيد منها (المصدر ${src.id})`; continue; }
      g = mine[0] ?? ({ key: `item:${src.item_id}`, item_id: src.item_id, base: 0n, metres: 0n, rolls: 0n, direct: 0n, lines: [] } as Group);
      groups.set(g.key, g);
    }
    g.base += BigInt(src.base_amount); g.direct += BigInt(src.base_amount);
  }
  const multi = caps.some((cap) => ofItem(cap.item_id).length > 1);
  // a cost that reached the shipment before its goods invoice waits: the allocation needs the goods it serves invoiced
  const waiting = [...groups.values()].filter((g) => !g.lines.length);
  if (!unassigned && waiting.length) unassigned = 'توجد تكلفة على صنف لم تُفوتر بضاعته على الشحنة بعد؛ يُعتمد التوزيع بعد فاتورة البضاعة';
  if (!unassigned && !sources.some((x) => x.kind === 'goods')) unassigned = 'لم تُفوتر بضاعة على الشحنة بعد؛ تبقى التكاليف في وسيط الشحنة حتى فاتورة البضاعة';
  return { groups, multi, unassigned };
}

// The method's measure over groups when an item has several: direct and physical measures are the groups' own; an
// item's reference revenue and manual share are split over its groups by their base.
function groupBasis(basis: Basis, manual?: Record<string, string>) {
  const direct: Record<string, bigint> = {}, metres: Record<string, bigint> = {}, rolls: Record<string, bigint> = {}, revenue: Record<string, bigint> = {};
  const chosen: Record<string, string> = {};
  for (const cap of basis.caps) {
    const mine = [...basis.groups.values()].filter((g) => g.item_id === cap.item_id);
    const weights = mine.map((g) => ({ key: g.key, weight: g.base > 0n ? g.base : 1n }));
    // the item's R as the scenario gives it (withScenarioPrices), split over its groups by their base
    const itemRevenue = basis.revenue[String(cap.item_id)] ?? 0n;
    const rev = itemRevenue > 0n ? allocate(itemRevenue, weights) : mine.map((g) => ({ key: g.key, amount: 0n }));
    const man = manual?.[String(cap.item_id)] != null ? allocate(amt(manual[String(cap.item_id)], `حصة ${cap.item_id}`), weights) : null;
    for (const g of mine) {
      direct[g.key] = g.base; metres[g.key] = g.metres; rolls[g.key] = g.rolls;
      revenue[g.key] = rev.find((r) => r.key === g.key)!.amount;
      if (man) chosen[g.key] = text(man.find((r) => r.key === g.key)!.amount);
    }
  }
  return { ...basis, direct, metres, rolls, revenue, caps: [...basis.groups.values()].map((g) => ({ item_id: g.key })), manualByGroup: chosen };
}

// Group shares back to the item each group belongs to (what the item caps carry).
function itemSharesOf(basis: Basis, groupShares: Map<string, bigint>) {
  const out = new Map<string, bigint>(basis.caps.map((cap) => [String(cap.item_id), 0n]));
  for (const [key, amount] of groupShares) {
    const g = basis.groups.get(key);
    const item = String(g ? g.item_id : key);
    out.set(item, (out.get(item) ?? 0n) + amount);
  }
  return out;
}

// The second rounding level: each group's saved share split over its acquisition lines, by metres for the physical
// methods and by the line's base (its purchase plus its share of the group's direct cost) otherwise.
function lineSharesOf(basis: Basis, groupShares: Map<string, bigint>, method: string) {
  const rows: { group_key: string; item_id: number; source_id: number; line_id: number | null; group_share: bigint; share: bigint; weight: bigint }[] = [];
  for (const g of basis.groups.values()) {
    const share = groupShares.get(g.key) ?? 0n;
    if (!g.lines.length) continue;
    const directByLine = g.direct > 0n && g.lines.some((l) => l.metres > 0n)
      ? new Map(allocate(g.direct, g.lines.map((l) => ({ key: String(l.source_id), weight: l.metres }))).map((x) => [x.key, x.amount]))
      : new Map<string, bigint>();
    const weightOf = (l: GroupLine) => (method === 'metres' ? l.metres : method === 'rolls' ? l.rolls : l.base + (directByLine.get(String(l.source_id)) ?? 0n));
    const weights = g.lines.map((l) => ({ key: String(l.source_id), weight: weightOf(l) }));
    const parts = weights.reduce((t, w) => t + w.weight, 0n) > 0n ? allocate(share, weights) : weights.map((w, i) => ({ key: w.key, amount: i === 0 ? share : 0n }));
    g.lines.forEach((l, i) => rows.push({ group_key: g.key, item_id: g.item_id, source_id: l.source_id, line_id: l.line_id, group_share: share, share: parts[i].amount, weight: weights[i].weight }));
  }
  return rows;
}

// Item shares to group shares when the method ran per item (one group per item): each item's share is its group's.
function groupSharesOf(basis: Basis, itemShares: Map<string, bigint>) {
  const out = new Map<string, bigint>();
  for (const g of basis.groups.values()) out.set(g.key, itemShares.get(String(g.item_id)) ?? 0n);
  return out;
}

const MEASURE: Record<string, 'metres' | 'rolls'> = { metres: 'metres', rolls: 'rolls' };

// One method against one basis. A method that cannot run says why instead of
// guessing: a refusal is an answer the comparison screen needs to show.
function runMethod(basis: Basis, method: string, amount: bigint, manual?: Record<string, string>): { shares: Map<string, bigint> | null; reason: string | null; groups?: Map<string, bigint> } {
  if (amount === 0n) return { shares: new Map(basis.caps.map((cap) => [String(cap.item_id), 0n])), reason: null as string | null };
  if (basis.unassigned) return { shares: null, reason: basis.unassigned };
  if (basis.multi) {
    let gb;
    try { gb = groupBasis(basis, manual); } catch (e) { return { shares: null, reason: (e as Error).message }; }
    const run = runItems(gb as unknown as Basis, method, amount, gb.manualByGroup);
    if (!run.shares) return run;
    return { shares: itemSharesOf(basis, run.shares), reason: null, groups: run.shares };
  }
  const run = runItems(basis, method, amount, manual);
  return run.shares ? { ...run, groups: groupSharesOf(basis, run.shares) } : run;
}

function runItems(basis: Basis, method: string, amount: bigint, manual?: Record<string, string>): { shares: Map<string, bigint> | null; reason: string | null } {
  if (['ability', 'margin'].includes(method)) {
    const missing = basis.caps.filter((cap) => (basis.revenue[String(cap.item_id)] ?? 0n) <= 0n);
    if (missing.length) return { shares: null, reason: 'أدخل سعر البيع المرجعي لكل صنف؛ السعر الناقص لا يصبح وزنًا صفريًا' };
  }
  try {
    if (method === 'financial') return { shares: financial(basis.direct, amount), reason: null };
    if (MEASURE[method]) return { shares: physical(basis[MEASURE[method]], amount), reason: null };
    if (method === 'ability') return { shares: ability(basis.revenue, basis.direct, amount), reason: null };
    if (method === 'margin') return { shares: uniformMargin(basis.revenue, basis.direct, amount), reason: null };
    if (method === 'manual') {
      const chosen: Record<string, bigint> = {};
      for (const key of Object.keys(basis.direct)) chosen[key] = amt(manual?.[key] ?? '0', `حصة ${key}`);
      return { shares: manual_(chosen, amount), reason: null };
    }
  } catch (e) { return { shares: null, reason: (e as Error).message }; }
  return { shares: null, reason: 'طريقة التوزيع غير معروفة' };
}

const BASIS_OF: Record<string, string> = { metres: 'metre', rolls: 'roll' };

// Several drafts can sit beside each other on one snapshot. Only one is approved;
// the rest stay readable so the choice can be explained later.
async function saveVersion(tx: Tx, c: Ctx, arg: {
  basis: Basis; shipmentId: number; method: string; status: string; shares: Map<string, bigint>;
  label?: string | null; plan?: unknown; planningOnly?: boolean; shared?: bigint; groups?: Map<string, bigint>; displayRolls?: Map<string, number>;
}) {
  const { rows: [version] } = await tx.query(
    `insert into allocation_versions(company_id, shipment_id, method, basis, status, signature, shared_base, created_by, label, plan, planning_only)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10,$11) returning id, created_at`,
    [c.companyId, arg.shipmentId, arg.method, BASIS_OF[arg.method] ?? 'value', arg.status, arg.basis.signature,
      (arg.shared ?? arg.basis.shared).toString(), c.userId, arg.label ?? null,
      arg.plan == null ? null : JSON.stringify(arg.plan), arg.planningOnly ?? false]);
  for (const cap of arg.basis.caps) {
    const key = String(cap.item_id);
    await tx.query(
      `insert into allocation_rows(company_id, version_id, item_id, share_base, direct_base, method, revenue, metres, base_rolls, display_rolls)
       values ($1,$2,$3,$4::bigint,$5::bigint,$6,$7::bigint,$8::bigint,$9::bigint,$10)`,
      [c.companyId, version.id, cap.item_id, (arg.shares.get(key) ?? 0n).toString(),
        arg.basis.direct[key].toString(), arg.method, arg.basis.revenue[key].toString(),
        arg.basis.metres[key].toString(), arg.basis.rolls[key].toString(), arg.displayRolls?.get(key) ?? null]);
  }
  for (const r of lineSharesOf(arg.basis, arg.groups ?? groupSharesOf(arg.basis, arg.shares), arg.method)) {
    await tx.query(
      `insert into allocation_line_shares(company_id, version_id, group_key, item_id, source_id, line_id, group_share, share, weight)
       values ($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint,$9::bigint)`,
      [c.companyId, version.id, r.group_key, r.item_id, r.source_id, r.line_id, r.group_share.toString(), r.share.toString(), r.weight.toString()]);
  }
  return version;
}

function shareRows(basis: Basis, shares: Map<string, bigint>) {
  return basis.caps.map((cap) => {
    const key = String(cap.item_id);
    const share = shares.get(key) ?? 0n;
    const landed = basis.direct[key] + share;
    const qty = basis.metres[key];
    return {
      item_id: cap.item_id, amount: text(share), direct: text(basis.direct[key]), landed: text(landed),
      metres: qtyText(qty), unit_cost: qty > 0n ? text(roundRatio(landed * QTY, qty)) : null,
    };
  });
}

// A draft does not change a cap. It is a saved opinion about the same snapshot.
// Put a draft or outdated version aside: gone from the lists, kept on record. The approved one stays.
export async function discardAllocation(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [v] } = await tx.query('select id, shipment_id, status, discarded_at from allocation_versions where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!v) fail('نسخة التوزيع غير موجودة', 404);
  if (v.status === 'approved') fail('لا تُحذف النسخة المعتمدة؛ اعتمد طريقة أخرى بدلًا منها', 409);
  if (!v.discarded_at) {
    await tx.query('update allocation_versions set discarded_at = now(), discarded_by = $2 where id = $1', [id, c.userId]);
    await audit(tx, c, 'allocation.discard', 'allocation_version', id, { before: { status: v.status }, after: { discarded: true } });
  }
  return { id, discarded: true };
}

export async function draftAllocation(tx: Tx, c: Ctx, input: AllocationInput) {
  requireOp(c, 'fabric');
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  await saveRevenue(tx, c, ship.id, input.revenue, input.prices);
  const basis = withScenarioPrices(withRollCounts(await allocationBasis(tx, c, ship.id), input.roll_counts), input);
  const method = String(input.method ?? 'financial');
  if (method === 'turnover') {
    const plan: any = await clearanceFor(tx, basis, ship.id, input);
    // a plan is saved with what it has: a missing estimated price leaves its results uncalculated, never unsaved
    if (!plan.ok && !plan.savable) fail(plan.reason, 400, { code: 'field_invalid' });
    if (!plan.ok) plan.inputs = input.clearance ?? [];
    const run = runMethod(basis, 'financial', basis.shared);
    const version = await saveVersion(tx, c, {
      basis, shipmentId: ship.id, method, status: 'draft', shares: run.shares ?? new Map(), groups: run.groups,
      label: input.label ?? null, plan, planningOnly: true, shared: basis.shared,
    });
    return { id: version.id, status: 'draft', method, planning_only: true, clearance: plan };
  }
  const run = runMethod(basis, method, basis.shared, input.manual);
  if (!run.shares) fail(run.reason!);
  const version = await saveVersion(tx, c, {
    basis, shipmentId: ship.id, method, status: 'draft', shares: run.shares, label: input.label ?? null, groups: run.groups, displayRolls: displayRollsOf(input),
  });
  return { id: version.id, status: 'draft', method, shared: text(basis.shared), shares: shareRows(basis, run.shares) };
}

// The cost a clearance plan covers: the approved allocation's landed cost per item, or (before one is approved) the
// chosen method's result, said so. Nothing here changes inventory cost.
async function clearanceFor(tx: Tx, basis: Basis, shipmentId: number, input: AllocationInput) {
  const rows = input.clearance ?? [];
  if (!rows.length) return { ok: false, reason: 'أكمل المدخلات: عدد المعتاد والتصفية لكل صنف وسعر تصفية اللفة', rows: [] };
  const { rows: [approved] } = await tx.query(
    `select id from allocation_versions where shipment_id = $1 and status = 'approved' and not planning_only and signature = $2 order by id desc limit 1`, [shipmentId, basis.signature]);
  let shares: Map<string, bigint> | null = null, source: string;
  if (approved) {
    const { rows: r } = await tx.query('select item_id, share_base::text from allocation_rows where version_id = $1', [approved.id]);
    shares = new Map(r.map((x) => [String(x.item_id), BigInt(x.share_base)]));
    source = `approved:${approved.id}`;
  } else {
    // the plan itself is not an allocation method: before an approval it reads the financial result, said so (A14)
    const asked = String(input.method ?? 'financial');
    const base = asked === 'turnover' || asked === 'plan' ? 'financial' : asked;
    const run = runMethod(basis, base, basis.shared, input.manual);
    if (!run.shares) return { ok: false, reason: run.reason, rows: [] };
    shares = run.shares; source = `preview:${base}`;
  }
  const byItem = new Map(rows.map((r) => [String(whole(r.item_id, 'الصنف')), r]));
  const count = (v: unknown, label: string) => {
    const t = String(v ?? '').trim();
    if (!/^\d+$/.test(t)) fail(`${label}: عدد صحيح غير سالب`, 400, { code: 'field_invalid' });
    return BigInt(t);
  };
  let planning = false;
  try {
    const plan = clearancePlan(basis.caps.map((cap) => {
      const key = String(cap.item_id);
      const r = byItem.get(key);
      const own = BigInt(cap.rolls);
      const rolls = own > 0n ? own : r?.rolls != null && String(r.rolls).trim() !== '' ? count(r.rolls, 'عدد لفات التخطيط') : 0n;
      if (own === 0n && rolls > 0n) planning = true;
      const normal = r?.normal != null && String(r.normal).trim() !== '' ? count(r.normal, 'المعتاد') : rolls - (r?.clear != null && String(r.clear).trim() !== '' ? count(r.clear, 'التصفية') : 0n);
      const clear = r?.clear != null && String(r.clear).trim() !== '' ? count(r.clear, 'التصفية') : rolls - normal;
      const price = r?.clear_price == null || String(r.clear_price).trim() === '' ? null : amt(r.clear_price, 'سعر التصفية');
      // the price's unit is stated (§3.4): per clearance roll, or the total for the row's selected clearance rolls
      const total = input.clear_price_unit === 'total';
      return { key, total: basis.direct[key] + (shares!.get(key) ?? 0n), rolls, normal, clear, clearPrice: total ? null : price, clearTotal: total ? price : null };
    }), input.clearance_basis === 'value' ? 'value' : 'count');
    return {
      ...plan, cost_source: source, planning_rolls: planning, inputs: rows, clear_price_unit: input.clear_price_unit === 'total' ? 'total' : 'roll', clearance_basis: input.clearance_basis ?? 'count',
      total_cost: text(plan.total_cost), clear_revenue: text(plan.clear_revenue), net_target: text(plan.net_target),
      shown_gap: 'shown_gap' in plan ? text(plan.shown_gap as bigint) : null,
      rows: plan.rows.map((r) => ({ ...r, item_id: Number(r.key), rolls: Number(r.rolls), normal: Number(r.normal), clear: Number(r.clear),
        clear_price: r.clear_price == null ? null : text(r.clear_price), clear_total: r.clear_total == null ? null : text(r.clear_total), total: text(r.total), target: text(r.target), clear_revenue: text(r.clear_revenue),
        average_price: r.average_price == null ? null : text(r.average_price), profit: text(r.profit),
        prices: r.prices.map((x) => ({ count: Number(x.count), price: text(x.price) })) })),
      note: 'خطة بيع وتغطية: لا تنشئ بيعًا ولا خسارة ولا تغير تكلفة المخزون',
    };
  } catch (e) { if (e instanceof Error && !(e as any).status) return { ok: false, reason: e.message, rows: [] }; throw e; }
}

async function saveRevenue(tx: Tx, c: Ctx, shipmentId: number, rows: AllocationInput['revenue'], prices?: AllocationInput['prices']) {
  for (const row of rows ?? []) {
    await tx.query('update item_caps set revenue = $3::bigint where shipment_id = $1 and item_id = $2',
      [shipmentId, whole(row.item_id, 'الصنف'), amt(row.amount, 'البيع المرجعي').toString()]);
  }
  // R = round2(metres × price per metre), or yards × price per yard for the same metres
  for (const row of prices ?? []) {
    const itemId = whole(row.item_id, 'الصنف');
    const price = amt(row.price, 'سعر البيع المرجعي');
    const { rows: [cap] } = await tx.query('select metres::text from item_caps where shipment_id = $1 and item_id = $2', [shipmentId, itemId]);
    if (!cap) continue;
    const m = BigInt(cap.metres);
    const r = row.unit === 'yard' ? roundRatio(m * price * 10000n, 9144n * QTY) : roundRatio(m * price, QTY);
    await tx.query('update item_caps set revenue = $3::bigint where shipment_id = $1 and item_id = $2', [shipmentId, itemId, r.toString()]);
  }
}

export const METHOD_NAMES: Record<string, string> = {
  financial: 'التوزيع النسبي على أساس التكلفة', metres: 'التوزيع على أساس الكميات المادية (الأمتار)', rolls: 'التوزيع على أساس الكميات المادية (اللفات)',
  manual: 'التوزيع المخصص الموثق', ability: 'التوزيع وفق القدرة على التحمل', margin: 'توحيد نسبة مجمل الربح', turnover: 'تخطيط التصفية وتغطية التكلفة',
};

// One method's full rows: purchase P, direct D, base B = P + D, share A, landed T = B + A, unit costs by metre (8 places)
// and yard, and with reference revenue R the profit R − T and margin (R − T) / R; ability also shows G = R − B and its weight.
function methodRows(basis: Basis, method: string, shares: Map<string, bigint>, parts: Map<string, { purchase: bigint; direct: bigint }>) {
  const gross = new Map(basis.caps.map((cap) => [String(cap.item_id), basis.revenue[String(cap.item_id)] - basis.direct[String(cap.item_id)]]));
  const sumG = [...gross.values()].reduce((a, b) => a + (b > 0n ? b : 0n), 0n);
  const rows = basis.caps.map((cap) => {
    const key = String(cap.item_id);
    const A = shares.get(key) ?? 0n, B = basis.direct[key], T = B + A, m = basis.metres[key], R = basis.revenue[key];
    const profit = R > 0n ? R - T : null;
    return {
      item_id: cap.item_id, purchase: text(parts.get(key)?.purchase ?? B), direct_cost: text(parts.get(key)?.direct ?? 0n), base: text(B),
      amount: text(A), landed: text(T), metres: qtyText(m), rolls: Number(basis.rolls[key]),
      unit_cost: m > 0n ? ratioText(T * QTY, m * 100n, 8) : null, unit_cost_yard: m > 0n ? ratioText(T * QTY * 9144n, m * 100n * 10000n, 4) : null,
      revenue: R > 0n ? text(R) : null, profit: profit == null ? null : text(profit), margin: profit == null ? null : ratioText(profit * 100n, R, 2),
      ...(method === 'ability' ? { gross: text(gross.get(key)!), weight: sumG > 0n ? ratioText(gross.get(key)! * 100n, sumG, 4) : null } : {}),
    };
  });
  const sum = (f: (r: any) => string | null) => rows.reduce((t, r) => t + (f(r) == null ? 0n : money(f(r)!)), 0n);
  const R = sum((r) => r.revenue), T = sum((r) => r.landed);
  return { rows, totals: { amount: text(sum((r) => r.amount)), landed: text(T), revenue: R > 0n ? text(R) : null,
    profit: R > 0n ? text(R - T) : null, margin: R > 0n ? ratioText((R - T) * 100n, R, 2) : null } };
}

// What each source row of a shipment corrects: the goods (P), a direct cost (D) or a shared cost (S). A supplier price
// note's rows all reach the item as direct cost; the note's source invoice says which component they correct: its
// lines for that item (goods or direct, split by their net when both), or its shared lines when the item has none.
// The class only explains the cost; it changes no share, entry or quantity.
async function sourceClasses(tx: Tx, shipmentId: number) {
  const { rows } = await tx.query(
    `select s.id, s.kind, s.item_id, s.base_amount::text, d.kind as doc_kind, n.source_document_id
     from shipment_sources s join pur_documents d on d.id = s.document_id left join supplier_notes n on n.document_id = d.id
     where s.shipment_id = $1 order by s.id`, [shipmentId]);
  const sourceIds = [...new Set(rows.filter((r) => r.source_document_id).map((r) => r.source_document_id as number))];
  const { rows: srcLines } = sourceIds.length ? await tx.query(
    `select document_id, kind, item_id, net_base::text from purchasing_document_lines where document_id = any($1::int[])`, [sourceIds]) : { rows: [] as any[] };
  const out = new Map<number, { item_id: number | null; goods: bigint; direct: bigint; shared: bigint; ineligible: bigint; note: boolean }>();
  for (const r of rows) {
    const amount = BigInt(r.base_amount);
    const row = { item_id: r.item_id as number | null, goods: 0n, direct: 0n, shared: 0n, ineligible: 0n, note: false };
    const isNote = r.doc_kind === 'supplier_credit_note' || r.doc_kind === 'supplier_debit_note';
    if (isNote && r.kind === 'direct') {
      row.note = true;
      const mine = srcLines.filter((l) => l.document_id === r.source_document_id && l.item_id === r.item_id);
      const w = (k: string) => mine.filter((l) => l.kind === k).reduce((t, l) => t + (BigInt(l.net_base) > 0n ? BigInt(l.net_base) : 0n), 0n);
      const g = w('goods'), d = w('direct');
      if (g > 0n && d > 0n) {
        const parts = allocate(amount, [{ key: 'goods', weight: g }, { key: 'direct', weight: d }]);
        row.goods = parts.find((x) => x.key === 'goods')!.amount; row.direct = amount - row.goods;
      } else if (d > 0n) row.direct = amount;
      else if (g > 0n || !srcLines.some((l) => l.document_id === r.source_document_id && l.kind === 'shared')) row.goods = amount;
      else row.shared = amount;
    } else if (r.kind === 'goods') row.goods = amount;
    else if (r.kind === 'direct') row.direct = amount;
    else if (r.kind === 'shared') row.shared = amount;
    else row.ineligible = amount;
    out.set(r.id, row);
  }
  return out;
}

// P and D per item for the allocation's rows (B = P + D). A note on a shared line reached the item as direct cost, so
// it stays in D here: it is part of the item's base, not of the shared pool being allocated.
async function sourceParts(tx: Tx, shipmentId: number) {
  const parts = new Map<string, { purchase: bigint; direct: bigint }>();
  for (const r of (await sourceClasses(tx, shipmentId)).values()) {
    if (r.item_id == null) continue;
    const p = parts.get(String(r.item_id)) ?? { purchase: 0n, direct: 0n };
    p.purchase += r.goods; p.direct += r.direct + (r.note ? r.shared : 0n);
    parts.set(String(r.item_id), p);
  }
  return parts;
}

// Every method on the one snapshot, with the difference against the chosen base.
// A method that refuses carries its reason instead of disappearing.
export async function compareAllocations(tx: Tx, c: Ctx, input: AllocationInput) {
  requireOp(c, 'fabric');
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  await saveRevenue(tx, c, ship.id, input.revenue, input.prices);
  const basis = withScenarioPrices(withRollCounts(await allocationBasis(tx, c, ship.id), input.roll_counts), input);
  const parts = await sourceParts(tx, ship.id);
  const against = String(input.method ?? 'financial');
  const base = runMethod(basis, against, basis.shared, input.manual);
  const methods = ['financial', 'metres', 'rolls', 'manual', 'ability', 'margin'].map((method) => {
    const run = runMethod(basis, method, basis.shared, input.manual);
    if (!run.shares) return { method, name: METHOD_NAMES[method], available: false, reason: `أكمل المدخلات: ${run.reason}`, rows: [], totals: null };
    const full = methodRows(basis, method, run.shares, parts);
    return {
      method, name: METHOD_NAMES[method], available: true, reason: null, totals: full.totals,
      rows: full.rows.map((row) => {
        const mine = run.shares!.get(String(row.item_id)) ?? 0n;
        const theirs = base.shares ? (base.shares.get(String(row.item_id)) ?? 0n) : 0n;
        const gap = mine - theirs;
        return { ...row, difference: text(gap), difference_ppm: theirs === 0n ? null : Number(roundRatio(gap * RATE, theirs)) / 10_000 };
      }),
    };
  });
  const { rows: saved } = await tx.query(
    `select id, method, status, label, planning_only, created_at, signature, plan from allocation_versions
     where company_id = $1 and shipment_id = $2 and discarded_at is null order by id desc limit 20`, [c.companyId, ship.id]);
  const { rows: savedRows } = saved.length ? await tx.query(
    `select version_id, item_id, share_base::text, direct_base::text, metres::text, base_rolls::text, display_rolls
     from allocation_rows where version_id = any($1::int[])`, [saved.map((v) => v.id)]) : { rows: [] as any[] };
  // the reference prices the cards hold (per metre and per yard, wholesale and retail, before or with tax) and the rolls
  // received, for the person to see where a starting price comes from and what was physically counted
  const { rows: cardRows } = await tx.query(
    `select p.item_id, u.key as unit, p.wholesale_price::text as wholesale, p.retail_price::text as retail, p.sale_includes_tax
     from item_prices p join units u on u.id = p.unit_id where p.company_id = $1 and p.item_id = any($2::int[]) and u.key in ('metre','yard')`, [c.companyId, basis.caps.map((k) => k.item_id)]);
  const cards = new Map<number, any>();
  for (const r of cardRows) {
    const e = cards.get(r.item_id) ?? {};
    e[r.unit] = { wholesale: r.wholesale == null ? null : text(BigInt(r.wholesale)), retail: r.retail == null ? null : text(BigInt(r.retail)), includes_tax: r.sale_includes_tax };
    cards.set(r.item_id, e);
  }
  const { rows: recvRolls } = await tx.query(`select item_id, count(*)::int as n from rolls where company_id = $1 and shipment_id = $2 group by item_id`, [c.companyId, ship.id]);
  const received = new Map(recvRolls.map((r) => [r.item_id as number, r.n as number]));
  const { rows: described } = await tx.query(
    `select s.id, s.base_amount::text, d.id as document_id, d.number as document_number, d.date, d.kind as document_kind, d.external_ref, d.currency,
       l.id as line_id, l.line_no, l.original_net::text as original_net, coalesce(l.description, d.external_ref) as description
     from shipment_sources s join pur_documents d on d.id = s.document_id
     left join purchasing_document_lines l on l.id = s.line_id
     where s.shipment_id = $1 and s.kind = 'shared' order by s.id`, [ship.id]);
  // each source names its own invoice line (B03); two equal amounts never share one description
  return {
    shipment_id: ship.id, shared: text(basis.shared), signature: basis.signature, against, groups_by_order_line: basis.multi,
    sources: described.map((s) => ({ ...s, base_amount: text(BigInt(s.base_amount)), date: day(s.date), original_net: s.original_net == null ? null : text(BigInt(s.original_net)) })),
    items: basis.caps.map((cap) => ({
      card: cards.get(cap.item_id) ?? null, received_rolls: received.get(cap.item_id) ?? 0, base_rolls: Number(basis.rolls[String(cap.item_id)] ?? 0n),
      item_id: cap.item_id, direct: text(BigInt(cap.goods_base)), purchase: text(parts.get(String(cap.item_id))?.purchase ?? BigInt(cap.goods_base)),
      direct_cost: text(parts.get(String(cap.item_id))?.direct ?? 0n), metres: qtyText(BigInt(cap.metres)), rolls: cap.rolls, revenue: text(BigInt(cap.revenue)),
    })),
    methods,
    clearance: await clearanceFor(tx, basis, ship.id, input),
    versions: saved.map((v) => ({
      id: v.id, method: v.method, name: METHOD_NAMES[v.method] ?? (v.method === 'plan' ? 'خطة مركبة' : v.method), status: v.status, label: v.label,
      planning_only: v.planning_only, created_at: v.created_at, stale: v.signature !== basis.signature,
      // every unit of a saved column comes from that version's own snapshot: its landed cost, its source metres and its
      // display roll count; an older version that kept no metres is read against today's only while its signature holds
      unit_costs: savedRows.filter((r) => r.version_id === v.id).map((r) => {
        const T = BigInt(r.share_base) + BigInt(r.direct_base);
        const m = r.metres != null ? BigInt(r.metres) : v.signature === basis.signature ? basis.metres[String(r.item_id)] ?? 0n : 0n;
        const n = r.display_rolls as number | null;
        return { item_id: r.item_id, amount: text(BigInt(r.share_base)), landed: text(T), metres: m > 0n ? qtyText(m) : null,
          metres_source: r.metres != null ? 'version' : m > 0n ? 'current' : null,
          unit_cost: m > 0n ? ratioText(T * QTY, m * 100n, 8) : null, unit_cost_yard: m > 0n ? ratioText(T * QTY * 9144n, m * 100n * 10000n, 4) : null,
          base_rolls: r.base_rolls == null ? null : Number(r.base_rolls), display_rolls: n, roll_avg: n ? ratioText(T, BigInt(n) * 100n, 2) : null };
      }),
    })),
  };
}

// Approving from the screens: the distribution, then (while autoReceive is on) a receipt of whatever is still open on the
// shipment into its branch's first warehouse, at the cost just approved. The shipment account is left with nothing.
export async function approveAndReceive(tx: Tx, c: Ctx, input: AllocationInput) {
  const approved: any = await approveAllocation(tx, c, input);
  if (!FEATURES.autoReceive) return approved;
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  const open = (await capsOf(tx, ship.id))
    .map((k) => ({ item_id: k.item_id as number, metres: BigInt(k.metres) - BigInt(k.taken_metres), rolls: Number(k.rolls) - Number(k.taken_rolls) }))
    .filter((k) => k.metres > 0n);
  if (!open.length) return { ...approved, received: null };
  const { rows: [wh] } = await tx.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, ship.branch_id]);
  if (!wh) fail('لا يوجد مستودع في فرع الشحنة لاستلام البضاعة', 400, { field: 'warehouse_id' });
  const receipt: any = await postReceipt(tx, c, { date: today(), warehouse_id: wh.id, shipment_id: ship.id,
    lines: open.map((k) => ({ item_id: k.item_id, metres: qtyText(k.metres), rolls_count: k.rolls > 0 ? k.rolls : undefined })) } as ReceiptInput);
  return { ...approved, received: { id: receipt.id, number: receipt.number, entry_number: receipt.entry_number, warehouse_id: wh.id, items: open.length } };
}

export async function approveAllocation(tx: Tx, c: Ctx, input: AllocationInput) {
  requireOp(c, 'fabric');
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  await saveRevenue(tx, c, ship.id, input.revenue, input.prices);
  const basis = withScenarioPrices(withRollCounts(await allocationBasis(tx, c, ship.id), input.roll_counts), input);
  const pools = Array.isArray(input.pools) && input.pools.length ? input.pools : null;
  const method = pools ? 'plan' : String(input.method ?? 'financial');
  if (method === 'turnover') fail('التصريف المتوقع تخطيط ولا يُعتمد كتكلفة مخزون');
  if (!pools) {
    const { rows: [current] } = await tx.query(
      `select id from allocation_versions where shipment_id = $1 and status = 'approved' and signature = $2 and method = $3`,
      [ship.id, basis.signature, method]);
    if (current) return { id: current.id, status: 'approved', unchanged: true };
  }
  // the first receipt locked the shipment's cost: its approved version is final (final fix file §3.1 step 7)
  if (await costLocked(tx, c, ship.id)) fail(COST_LOCKED, 409, { code: 'cost_locked' });
  const received = false;
  // profit-based scenarios are management views; making one the inventory cost is a policy decision with its reason
  const policy = String(input.policy_reason ?? '').trim();
  const usesProfit = pools ? pools.some((p) => PROFIT_METHODS.has(String(p.method))) : PROFIT_METHODS.has(method);
  if (usesProfit) {
    if (!isManager(c)) fail('اعتماد توزيع القدرة على التحمل أو توحيد الهامش كتكلفة مخزون للمدير فقط', 403);
    if (!policy) fail('اذكر مبرر سياسة التحميل: لماذا يعكس هذا الأساس المنفعة الفعلية لتكلفة الشحنة؟', 400, { field: 'policy_reason' });
  }
  let shares: Map<string, bigint>;
  let groups: Map<string, bigint> | undefined;
  let plan: unknown = null;
  if (basis.unassigned) fail(basis.unassigned, 400, { code: 'source_not_ready' });
  if (pools) {
    const pb: any = basis.multi ? groupBasis(basis) : basis;
    const chosen = new Map(pools.map((p) => [whole(p.source_id, 'المصدر'), p]));
    const unknown = [...chosen.keys()].filter((id) => !basis.sharedSources.some((s) => s.id === id));
    if (unknown.length) fail(`مصدر مشترك غير موجود على الشحنة: ${unknown.join('، ')}`);
    const missing = basis.sharedSources.filter((s) => !chosen.has(s.id));
    if (missing.length) fail('كل مصدر مشترك يحتاج طريقة في الخطة');
    const built = basis.sharedSources.map((source) => {
      const pick = chosen.get(source.id)!;
      const name = String(pick.method);
      if (name === 'turnover') fail('التصريف المتوقع تخطيط ولا يُعتمد كتكلفة مخزون');
      const pool: Pool = { key: String(source.id), amount: BigInt(source.base_amount), method: name as MethodName };
      if (MEASURE[name]) pool.measure = pb[MEASURE[name]];
      if (name === 'manual') {
        const given = basis.multi ? groupBasis(basis, pick.manual).manualByGroup : pick.manual;
        const chosenShares: Record<string, bigint> = {};
        for (const key of Object.keys(pb.direct)) chosenShares[key] = amt(given?.[key] ?? '0', `حصة ${key}`);
        pool.manual = chosenShares;
      }
      if ((name === 'ability' || name === 'margin') && Object.values(pb.revenue as Record<string, bigint>).some((r) => r <= 0n)) {
        fail('أدخل سعر البيع المرجعي لكل صنف؛ السعر الناقص لا يصبح وزنًا صفريًا', 400, { code: 'field_invalid', field: 'revenue' });
      }
      return pool;
    });
    let run;
    try { run = planShares({ direct: pb.direct, revenue: pb.revenue, pools: built }); }
    catch (e) { return fail((e as Error).message); }
    groups = basis.multi ? run.shares : groupSharesOf(basis, run.shares);
    shares = basis.multi ? itemSharesOf(basis, run.shares) : run.shares;
    plan = {
      pools: built.map((p) => ({ source_id: Number(p.key), method: p.method, amount: text(p.amount) })),
      by_source: [...run.bySource].map(([source, row]) => ({
        source_id: Number(source), rows: [...(basis.multi ? itemSharesOf(basis, row) : row)].map(([item, amount]) => ({ item_id: Number(item), amount: text(amount) })),
      })),
    };
  } else {
    const run = runMethod(basis, method, basis.shared, input.manual);
    if (!run.shares) fail(run.reason!);
    shares = run.shares;
    groups = run.groups;
  }
  if (usesProfit) plan = { ...(plan as object ?? {}), policy_reason: policy };
  // typed shares are a decision: their reason, the supporting statement and who approved them stay on the version (B02)
  const usesManual = pools ? pools.some((p) => String(p.method) === 'manual') : method === 'manual';
  if (usesManual) {
    // the documentation is optional for now (final fix file §11): kept when given, never a condition of a correct approval
    const why = String(input.manual_reason ?? '').trim(), evidence = String(input.manual_evidence ?? '').trim();
    plan = { ...(plan as object ?? {}), manual: { reason: why || null, evidence: evidence || null, approved_by: c.userName, approved_by_id: c.userId, approved_at: new Date().toISOString() } };
  }
  let settlement: unknown = null;
  if (received) settlement = await settleReallocation(tx, c, ship, basis.caps, shares, input.date);
  await tx.query(`update allocation_versions set status = 'stale' where shipment_id = $1 and status = 'approved'`, [ship.id]);
  const displayRolls = displayRollsOf(input);
  const version = await saveVersion(tx, c, {
    basis, shipmentId: ship.id, method, status: 'approved', shares, label: input.label ?? null, plan, groups, displayRolls,
  });
  if (!received) {
    for (const cap of basis.caps) {
      await tx.query('update item_caps set shared_base = $3::bigint where shipment_id = $1 and item_id = $2',
        [ship.id, cap.item_id, (shares.get(String(cap.item_id)) ?? 0n).toString()]);
    }
  }
  return {
    id: version.id, status: 'approved', method, shared: text(basis.shared), plan, settlement,
    shares: shareRows(basis, shares),
  };
}

// A re-approval after receipts (a later shared cost, or a corrected method): per item, the difference between the new
// and the old shared share is split by the metres already received and those still open. The received part moves from
// the clearing account to where those metres are now — stock, cost of goods sold, a return — by the same replay as a
// later direct cost; the open part stays on the clearing account until it is received. No quantity changes.
async function settleReallocation(tx: Tx, c: Ctx, ship: any, caps: any[], shares: Map<string, bigint>, dateIn?: string) {
  const date = dateIn && isDate(dateIn) ? dateIn : today();
  const clearing = await role(tx, c, 'clearing', date);
  const moves: { item_id: number; delta: bigint; stock: bigint }[] = [];
  for (const cap of caps) {
    const delta = (shares.get(String(cap.item_id)) ?? 0n) - BigInt(cap.shared_base);
    if (delta === 0n) continue;
    // received against open in the unit the receipt itself took cost by (A07), never the allocation's roll basis
    const byRoll = cap.pricing_unit === 'roll';
    const taken = byRoll ? BigInt(cap.taken_rolls) : BigInt(cap.taken_metres);
    const open = byRoll ? BigInt(cap.rolls) - BigInt(cap.taken_rolls) : BigInt(cap.metres) - BigInt(cap.taken_metres);
    const stock = taken === 0n ? 0n : open <= 0n ? delta : allocate(delta, [{ key: 'now', weight: taken }, { key: 'later', weight: open }])[0].amount;
    moves.push({ item_id: cap.item_id, delta, stock });
  }
  if (!moves.length) return { moved: [] };
  const saved = await postJournal(tx, c, {
    kind: 'reallocation', date, branchId: ship.branch_id, partyId: null, requestId: null,
    description: `فرق إعادة توزيع التكاليف المشتركة — شحنة ${ship.number}`, lines: [], shipmentId: ship.id,
    fingerprint: JSON.stringify({ reallocation: ship.id, at: Date.now() }),
  });
  const lines: Line[] = [];
  for (const m of moves) {
    await tx.query('update item_caps set shared_base = shared_base + $3::bigint, shared_taken = shared_taken + $4::bigint where shipment_id = $1 and item_id = $2',
      [ship.id, m.item_id, m.delta.toString(), m.stock.toString()]);
    lines.push(...await spreadLate(tx, c, { documentId: saved.id, shipmentId: ship.id, itemId: m.item_id, stock: m.stock, date, clearing }));
    await bucketCost(tx, c, saved.id, ship.id, m.item_id, [{ bucket: 'stock', amount: m.stock }, { bucket: 'unreceived', amount: m.delta - m.stock }]);
  }
  const alive = lines.filter((l) => l.debit || l.credit);
  let entry = null;
  if (alive.length) {
    entry = await postOwnedEntry(tx, c, {
      date, description: `فرق إعادة توزيع التكاليف المشتركة — شحنة ${ship.number}`, purpose: 'normal', branch_id: ship.branch_id,
      reference: `reallocation:${saved.number}`,
      lines: alive.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
  }
  return { document_id: saved.id, number: saved.number, entry_number: entry?.number ?? null,
    moved: moves.map((m) => ({ item_id: m.item_id, difference: text(m.delta), to_received: text(m.stock), stays_unreceived: text(m.delta - m.stock) })) };
}

const ROLL_STATUSES = ['available', 'in_transit', 'quarantine', 'reserved', 'exhausted', 'returned', 'consignment'];

async function receiveRoll(tx: Tx, c: Ctx, arg: {
  itemId: number; shipmentId: number | null; warehouseId: number | null; documentId: number | null;
  metres: bigint; barcode?: string; supplierNo?: string; status?: string; energy?: string; reason?: string;
}) {
  const status = arg.status && ROLL_STATUSES.includes(arg.status) ? arg.status : 'available';
  if (arg.status && !ROLL_STATUSES.includes(arg.status)) fail('حالة اللفة غير معروفة');
  const { rows: [counted] } = await tx.query('select count(*)::int as n from rolls where company_id = $1', [c.companyId]);
  const barcode = String(arg.barcode ?? '').trim() || `F${c.companyId}-${Number(counted.n) + 1}`;
  const { rows: [dup] } = await tx.query('select id from rolls where company_id = $1 and barcode = $2', [c.companyId, barcode]);
  if (dup) fail(`باركود اللفة ${barcode} مستخدم`);
  const { rows: [created] } = await tx.query(
    `insert into rolls(company_id, barcode, item_id, shipment_id, warehouse_id, original_length, remaining_length, status, supplier_roll_no, energy_group)
     values ($1,$2,$3,$4,$5,$6::bigint,$6::bigint,$7,$8,$9) returning id`,
    [c.companyId, barcode, arg.itemId, arg.shipmentId, arg.warehouseId, arg.metres.toString(), status,
      arg.supplierNo?.trim() || null, arg.energy?.trim() || null]);
  await tx.query(
    `insert into roll_moves(company_id, roll_id, document_id, qty, reason) values ($1,$2,$3,$4::bigint,$5)`,
    [c.companyId, created.id, arg.documentId, arg.metres.toString(), arg.reason ?? 'receipt']);
  return created.id as number;
}

// The ceiling of a goods receipt before the invoice: the metres approved orders on the shipment state for the item,
// less what the shipment already received of it (billed or not). Beyond it, or with no measurable order, only a
// manager's written exception lets the receipt through; the source quantity itself is never raised.
async function grniCap(tx: Tx, c: Ctx, a: { shipmentId: number | null; itemId: number; metres: bigint; reason?: string }) {
  const reason = String(a.reason ?? '').trim();
  const exception = (why: string) => {
    if (!reason) fail(`${why}. الاستلام قبل الفاتورة يحتاج أمر شراء معتمدًا على الشحنة، أو استثناءً موثقًا بسبب`, 400, { field: 'exception_reason' });
    if (!isManager(c)) fail('استثناء كمية الاستلام للمدير فقط', 403);
    return reason;
  };
  if (!a.shipmentId) return exception('لا توجد شحنة يُقاس عليها الاستلام');
  const cap = await orderedMetres(tx, c, a.shipmentId, a.itemId);
  if (cap == null) return exception('لا يوجد أمر شراء معتمد على الشحنة يحدد أمتار هذا الصنف');
  const { rows: [got] } = await tx.query(
    `select coalesce((select taken_metres from item_caps where shipment_id = $1 and item_id = $2), 0)::text as billed,
            coalesce((select sum(qty - cleared_qty) from grni_lines where shipment_id = $1 and item_id = $2), 0)::text as unbilled`, [a.shipmentId, a.itemId]);
  const after = BigInt(got.billed) + BigInt(got.unbilled) + a.metres;
  if (after > cap) return exception(`الاستلام يتجاوز أمتار أوامر الشراء (${text(cap)} م؛ بعد هذا الاستلام ${text(after)} م)`);
  return reason || null;
}

// A sale made below zero left the place short with no roll behind it. When real rolls arrive, the metres those sales
// already took are traced to the new rolls, oldest sale first, each move naming the sale it completes (final fix file
// §5): the roll keeps what is really on hand (30 in, 20 already sold → 10), the item quantity is not reduced again,
// and no compensating roll is made. Only exits that were uncovered when made are traced; older untracked history waits
// for its own repair.
async function coverOnRolls(tx: Tx, c: Ctx, itemId: number, warehouseId: number, fresh: number[]) {
  if (!fresh.length) return;
  const { rows: [p] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, warehouseId]);
  const { rows: [r] } = await tx.query(`select coalesce(sum(remaining_length), 0)::text as n from rolls where company_id = $1 and item_id = $2 and warehouse_id = $3 and status in ('available','quarantine')`,
    [c.companyId, itemId, warehouseId]);
  let excess = BigInt(r.n) - BigInt(p?.qty ?? '0');
  if (excess <= 0n) return;
  const { rows: uncovered } = await tx.query('select id from stock_events where company_id = $1 and item_id = $2 and pending_qty > 0', [c.companyId, itemId]);
  const pendingIds = new Set(uncovered.map((u) => u.id as number));
  const exits = (await untrackedExits(tx, c, itemId, warehouseId)).filter((e) => pendingIds.has(e.event_id));
  const { rows: newRolls } = await tx.query('select id, remaining_length::text from rolls where id = any($1::int[]) order by id', [fresh]);
  let k = 0;
  for (const exit of exits) {
    let need = exit.untracked < excess ? exit.untracked : excess;
    while (need > 0n && k < newRolls.length) {
      const left = BigInt(newRolls[k].remaining_length);
      if (left <= 0n) { k++; continue; }
      const x = left < need ? left : need;
      await takeRolls(tx, c, { itemId, warehouseId, metres: x, eventId: exit.event_id, reason: 'cover', picks: [{ roll_id: newRolls[k].id, metres: qtyText(x) }] });
      newRolls[k].remaining_length = (left - x).toString();
      need -= x; excess -= x;
    }
    if (excess <= 0n || k >= newRolls.length) break;
  }
}

// metres received before the invoice on this shipment that a match has not yet settled against the shipment's invoice
async function pendingGrni(tx: Tx, shipmentId: number, itemId: number) {
  const { rows: [g] } = await tx.query(
    'select coalesce(sum(qty - cleared_qty), 0)::text as n from grni_lines where shipment_id = $1 and item_id = $2', [shipmentId, itemId]);
  return BigInt(g.n);
}

export async function postReceipt(tx: Tx, c: Ctx, input: ReceiptInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ receipt: input });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const where = await warehouse(tx, c, input.warehouse_id);
  const mode = String(input.mode ?? 'actual');
  const linesIn = Array.isArray(input.lines) ? input.lines : [];
  if (!linesIn.length) fail('أدخل بنود الاستلام');
  const journal: Line[] = [];
  const made: { item_id: number; metres: string; cost: string; rolls: number }[] = [];
  const ids = linesIn.map((l) => whole(l.item_id, 'الصنف')).sort((a, b) => a - b);
  const locked = new Map<number, Saved>();
  for (const id of ids) locked.set(id, await lockVal(tx, c, id));
  let grniBase = 0n;
  let clearBase = 0n;
  const links: { event?: number; roll?: number }[] = [];
  for (const line of linesIn) {
    const item = await itemOf(tx, c, line.item_id);
    const rollsIn = Array.isArray(line.rolls) ? line.rolls : [];
    const metres = rollsIn.length ? rollsIn.reduce((s: bigint, r: RollInput) => s + mtr(r.metres, 'طول اللفة'), 0n) : mtr(line.metres, 'الأمتار');
    const rollCount = rollsIn.length || whole(line.rolls_count ?? 0, 'اللفات');
    if (metres <= 0n) fail('أمتار الاستلام موجبة');
    let cost = 0n;
    let shipmentId: number | null = null;
    // a stock receipt at an estimate is no longer a path (final fix file §3.3): the shipment gathers its actual costs
    // and approves their allocation first; sales in the meantime run on the negative path
    if (mode === 'grni') fail(NOT_READY_TO_RECEIVE, 409, { code: 'source_not_ready' });
    if (mode === 'grni') {
      const currency = String(input.currency ?? 'SAR').toUpperCase();
      const rate = rateOf(input.rate, currency);
      if (currency !== 'SAR') cost = toBase(amt(line.original ?? line.cost, 'أصل التقدير'), rate);
      else if (line.cost != null) cost = amt(line.cost, 'التقدير');
      else cost = roundRatio(metres * amt(line.estimate, 'تقدير المتر'), QTY);
      grniBase += cost;
      shipmentId = input.shipment_id ? Number(input.shipment_id) : null;
      if (shipmentId) await shipment(tx, c, shipmentId);
      const exception = await grniCap(tx, c, { shipmentId, itemId: item.id, metres, reason: input.exception_reason });
      const eventId = await addEvent(tx, c, { itemId: item.id, kind: 'receipt', qty: metres, cost, warehouseId: where.id, shipmentId });
      links.push({ event: eventId });
      const original = currency === 'SAR' ? cost : amt(line.original, 'أصل العملة');
      await tx.query(
        `insert into grni_lines(company_id, event_id, item_id, shipment_id, qty, historical_open, carrying_open, currency, original_open, rate, exception_reason)
         values ($1,$2,$3,$4,$5::bigint,$6::bigint,$6::bigint,$7,$8::bigint,$9::bigint,$10)`,
        [c.companyId, eventId, item.id, shipmentId, metres.toString(), cost.toString(), currency, original.toString(), rate.toString(), exception]);
    } else {
      const ship = await shipment(tx, c, Number(input.shipment_id));
      shipmentId = ship.id;
      if (!(await allocationReady(tx, c, ship.id))) fail(NOT_READY_TO_RECEIVE, 409, { code: 'source_not_ready' });
      const { rows: [cap] } = await tx.query('select * from item_caps where shipment_id = $1 and item_id = $2 for update', [ship.id, item.id]);
      if (!cap) fail('لا توجد تكلفة مفوترة لهذا الصنف على الشحنة', 400, { code: 'source_missing' });
      // remaining = approved source metres − received − settled shortages (taken_metres carries both) − metres already
      // physically in through an unbilled receipt still waiting for its match (A01): matching settles value, never metres
      const open = BigInt(cap.metres) - BigInt(cap.taken_metres) - await pendingGrni(tx, ship.id, item.id);
      if (cap.pricing_unit !== 'roll' && metres > open) fail(`الاستلام ${qtyText(metres)} م يتجاوز المتبقي للاستلام ${qtyText(open > 0n ? open : 0n)} م؛ لا يُقص الطول ولا تُزاد كمية المصدر`, 409, { code: 'insufficient_remaining' });
      // The receipt takes the item's cost by what the invoice priced it in: rolls for a roll-priced line, else metres.
      // The roll counts an allocation by roll count used (2/3/1) only split the shared cost between items; they are not
      // the physical entitlement, so they never slice a receipt of metres (A07).
      const goodsLaterRolls = cap.rolls - cap.taken_rolls - rollCount;
      const goodsLaterMetres = BigInt(cap.metres) - BigInt(cap.taken_metres) - metres;
      const byRoll = cap.pricing_unit === 'roll';
      if (byRoll && goodsLaterRolls < 0) fail(`الاستلام ${rollCount} لفة يتجاوز المتبقي من لفات الفاتورة ${cap.rolls - cap.taken_rolls}`, 409, { code: 'insufficient_remaining' });
      const goodsNow = byRoll
        ? slice(BigInt(cap.goods_base) - BigInt(cap.goods_taken), BigInt(rollCount), BigInt(goodsLaterRolls))
        : slice(BigInt(cap.goods_base) - BigInt(cap.goods_taken), metres, goodsLaterMetres);
      const sharedNow = byRoll
        ? slice(BigInt(cap.shared_base) - BigInt(cap.shared_taken), BigInt(rollCount), BigInt(goodsLaterRolls))
        : slice(BigInt(cap.shared_base) - BigInt(cap.shared_taken), metres, goodsLaterMetres);
      cost = goodsNow + sharedNow;
      if (cost <= 0n) fail('لا توجد تكلفة متبقية لهذا الاستلام');
      await tx.query(
        `update item_caps set goods_taken = goods_taken + $3::bigint, shared_taken = shared_taken + $4::bigint,
           taken_metres = taken_metres + $5::bigint, taken_rolls = taken_rolls + $6
         where shipment_id = $1 and item_id = $2`,
        [ship.id, item.id, goodsNow.toString(), sharedNow.toString(), metres.toString(), rollCount]);
      links.push({ event: await addEvent(tx, c, { itemId: item.id, kind: 'receipt', qty: metres, cost, warehouseId: where.id, shipmentId }) });
      clearBase += cost;
    }
    await move(tx, c, item.id, where.id, metres);
    const rollRows = rollsIn.length ? rollsIn : (line.barcode ? [{ metres: qtyText(metres), barcode: line.barcode }] : []);
    const fresh: number[] = [];
    for (const roll of rollRows) {
      const id = await receiveRoll(tx, c, {
        itemId: item.id, shipmentId, warehouseId: where.id, documentId: null,
        metres: mtr(roll.metres, 'طول اللفة'), barcode: roll.barcode,
        supplierNo: roll.supplier_roll_no, status: roll.status, energy: roll.energy_group,
      });
      links.push({ roll: id }); fresh.push(id);
    }
    await coverOnRolls(tx, c, item.id, where.id, fresh);
    made.push({ item_id: item.id, metres: qtyText(metres), cost: text(cost), rolls: rollRows.length });
  }
  for (const id of ids) journal.push(...await effectLines(tx, c, id, date, locked.get(id)!));
  if (clearBase > 0n) journal.push({ account_id: await role(tx, c, 'clearing', date), credit: text(clearBase) });
  if (grniBase > 0n) journal.push({ account_id: await role(tx, c, 'grni', date), credit: text(grniBase) });
  const saved = await postJournal(tx, c, {
    kind: mode === 'grni' ? 'grni_receipt' : 'receipt', date, branchId: where.branch_id, partyId: null, requestId,
    description: mode === 'grni' ? 'استلام غير مفوتر' : 'استلام أقمشة إلى المخزون', lines: journal,
    shipmentId: input.shipment_id ? Number(input.shipment_id) : null, fingerprint,
  });
  for (const l of links) {
    await tx.query('insert into pur_document_links(company_id, document_id, event_id, roll_id) values ($1,$2,$3,$4)', [c.companyId, saved.id, l.event ?? null, l.roll ?? null]);
  }
  return { ...saved, lines: made };
}

export async function matchGrni(tx: Tx, c: Ctx, input: GrniMatchInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ match: input.grni_id, qty: input.metres, acquisition: input.acquisition ?? null, rate: input.rate ?? null, against: input.against ?? 'invoice' });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const { rows: [g] } = await tx.query('select * from grni_lines where id = $1 and company_id = $2 for update', [Number(input.grni_id), c.companyId]);
  if (!g) fail('سطر الاستلام غير المفوتر غير موجود');
  if (input.against === 'shipment') return matchOnShipment(tx, c, { g, date, branchId, supplierId, requestId, fingerprint, metres: input.metres });
  const qty = mtr(input.metres, 'أمتار المطابقة');
  const openQty = BigInt(g.qty) - BigInt(g.matched_qty);
  const later = openQty - qty;
  if (later < 0n) fail('المطابقة تتجاوز المستلم');
  const hist = slice(BigInt(g.historical_open), qty, later);
  const carry = slice(BigInt(g.carrying_open), qty, later);
  const orig = slice(BigInt(g.original_open), qty, later);
  const invoiceRate = input.rate == null ? BigInt(g.rate) : rateOf(input.rate, g.currency);
  const invoiceBase = g.currency === 'SAR' ? carry : toBase(orig, invoiceRate);
  const fx = invoiceBase - carry;
  const acquisition = input.acquisition == null ? hist : amt(input.acquisition, 'أساس الاقتناء');
  // FX released on the payable never enters inventory, including a CLEAR pass-through
  // that would otherwise look like a new acquisition cost (SET-42, SET-43, PUR-X05).
  if (fx !== 0n && acquisition === invoiceBase) fail('فرق العملة لا يُعاد توزيعه على تكلفة الاقتناء');
  const delta = acquisition - hist;
  const before = await lockVal(tx, c, g.item_id);
  const extra = delta === 0n ? [] : [{ eventId: g.event_id, amount: delta }];
  await tx.query(
    `update grni_lines set matched_qty = matched_qty + $2::bigint, historical_open = historical_open - $3::bigint,
       carrying_open = carrying_open - $4::bigint, original_open = original_open - $5::bigint where id = $1`,
    [g.id, qty.toString(), hist.toString(), carry.toString(), orig.toString()]);
  const lines = await effectLines(tx, c, g.item_id, date, before, extra);
  const grniAcc = await role(tx, c, 'grni', date);
  const payAcc = await payables(tx, c, date, supplierId);
  lines.push({ account_id: grniAcc, debit: text(carry) });
  if (fx > 0n) lines.push({ account_id: await role(tx, c, 'fx_loss', date), debit: text(fx) });
  if (fx < 0n) lines.push({ account_id: await role(tx, c, 'fx_gain', date), credit: text(-fx) });
  const ap = invoiceBase + delta;
  lines.push({ account_id: payAcc, credit: text(ap), party_id: supplierId });
  const saved = await postJournal(tx, c, {
    kind: 'grni_match', date, branchId, partyId: supplierId, requestId, description: 'مطابقة فاتورة باستلام غير مفوتر',
    lines, shipmentId: g.shipment_id, fingerprint, currency: g.currency, rate: invoiceRate,
  });
  if (delta !== 0n) {
    await tx.query('insert into stock_cost_adjustments(company_id, event_id, amount, document_id) values ($1,$2,$3::bigint,$4)',
      [c.companyId, g.event_id, delta.toString(), saved.id]);
  }
  await tx.query(
    `insert into grni_match_bridge(company_id, document_id, grni_id, historical_acquisition_base, monetary_carrying_base, fx_revaluation_released)
     values ($1,$2,$3,$4::bigint,$5::bigint,$6::bigint)`,
    [c.companyId, saved.id, g.id, hist.toString(), carry.toString(), fx.toString()]);
  await bucketCost(tx, c, saved.id, g.shipment_id, g.item_id, [
    { bucket: 'stock', amount: delta }, { bucket: 'rounding', amount: 0n },
  ]);
  await insertLot(tx, c, {
    partyId: supplierId, documentId: saved.id, shipmentId: g.shipment_id, currency: g.currency, kind: 'payable',
    original: orig, carrying: ap, historical: hist, rate: invoiceRate, date, accountId: payAcc,
  });
  return {
    ...saved,
    historical_acquisition_base: text(hist),
    monetary_carrying_base: text(carry),
    fx_revaluation_released: text(fx),
  };
}

// Example (spec §9.8): 100 m received at an estimate of 1000, 40 sold; the actual 1100 is a goods invoice on the same
// shipment (Dr clearing 1100 / Cr AP 1100). Matching the 100 m: Dr GRNI 1000, Dr INV 60, Dr COGS 40 / Cr clearing 1100.
// The actual share comes from the shipment exactly as a receipt takes it (approved allocation, goods and shared cost);
// the difference to the estimate follows the metres (stock or sold), and no second payable or quantity is posted.
async function matchOnShipment(tx: Tx, c: Ctx, a: { g: any; date: string; branchId: number; supplierId: number; requestId: string | null; fingerprint: string; metres: Decimal }) {
  const { g, date } = a;
  if (!g.shipment_id) fail('الاستلام غير المفوتر ليس على شحنة؛ طابقه بفاتورته', 400, { code: 'source_missing' });
  const ship = await shipment(tx, c, g.shipment_id);
  if (!(await allocationReady(tx, c, ship.id))) fail('اعتمد توزيع التكاليف المشتركة الحالي قبل المطابقة', 409);
  const qty = mtr(a.metres, 'أمتار المطابقة');
  if (qty <= 0n) fail('أمتار المطابقة موجبة');
  const openQty = BigInt(g.qty) - BigInt(g.matched_qty);
  if (qty > openQty) fail(`المطابقة تتجاوز المستلم غير المطابق (${qtyText(openQty)} م)`, 409, { code: 'insufficient_remaining' });
  const { rows: [cap] } = await tx.query('select * from item_caps where shipment_id = $1 and item_id = $2 for update', [ship.id, g.item_id]);
  if (!cap || BigInt(cap.goods_base) <= 0n) fail(`لا توجد فاتورة بضاعة لهذا الصنف على الشحنة ${ship.number}`, 400, { code: 'source_missing' });
  if (cap.pricing_unit === 'roll') fail('الصنف مفوتر باللفة؛ طابقه بفاتورته', 400);
  const capOpen = BigInt(cap.metres) - BigInt(cap.taken_metres);
  if (qty > capOpen) fail(`المطابقة ${qtyText(qty)} م تتجاوز المتبقي في فاتورة الشحنة ${qtyText(capOpen > 0n ? capOpen : 0n)} م`, 409, { code: 'insufficient_remaining' });
  const laterCap = capOpen - qty;
  const goodsNow = slice(BigInt(cap.goods_base) - BigInt(cap.goods_taken), qty, laterCap);
  const sharedNow = slice(BigInt(cap.shared_base) - BigInt(cap.shared_taken), qty, laterCap);
  const actual = goodsNow + sharedNow;
  const later = openQty - qty;
  const hist = slice(BigInt(g.historical_open), qty, later);
  const carry = slice(BigInt(g.carrying_open), qty, later);
  const orig = slice(BigInt(g.original_open), qty, later);
  const delta = actual - hist;
  const before = await lockVal(tx, c, g.item_id);
  await tx.query(
    `update grni_lines set matched_qty = matched_qty + $2::bigint, cleared_qty = cleared_qty + $2::bigint, historical_open = historical_open - $3::bigint,
       carrying_open = carrying_open - $4::bigint, original_open = original_open - $5::bigint where id = $1`,
    [g.id, qty.toString(), hist.toString(), carry.toString(), orig.toString()]);
  await tx.query(
    `update item_caps set goods_taken = goods_taken + $3::bigint, shared_taken = shared_taken + $4::bigint, taken_metres = taken_metres + $5::bigint
     where shipment_id = $1 and item_id = $2`, [ship.id, g.item_id, goodsNow.toString(), sharedNow.toString(), qty.toString()]);
  const lines = await effectLines(tx, c, g.item_id, date, before, delta === 0n ? [] : [{ eventId: g.event_id, amount: delta }]);
  lines.push({ account_id: await role(tx, c, 'grni', date), debit: text(carry) });
  // a revalued foreign estimate gives back its paper difference: the stock already carries the historical estimate
  const fx = hist - carry;
  if (fx > 0n) lines.push({ account_id: await role(tx, c, 'fx_loss', date), debit: text(fx) });
  if (fx < 0n) lines.push({ account_id: await role(tx, c, 'fx_gain', date), credit: text(-fx) });
  lines.push({ account_id: await role(tx, c, 'clearing', date), credit: text(actual) });
  const saved = await postJournal(tx, c, {
    kind: 'grni_match', date, branchId: a.branchId, partyId: a.supplierId, requestId: a.requestId,
    description: `مطابقة استلام غير مفوتر بفاتورة الشحنة ${ship.number}`, lines, shipmentId: ship.id, fingerprint: a.fingerprint,
  });
  if (delta !== 0n) {
    await tx.query('insert into stock_cost_adjustments(company_id, event_id, amount, document_id) values ($1,$2,$3::bigint,$4)',
      [c.companyId, g.event_id, delta.toString(), saved.id]);
  }
  await tx.query(
    `insert into grni_match_bridge(company_id, document_id, grni_id, historical_acquisition_base, monetary_carrying_base, fx_revaluation_released)
     values ($1,$2,$3,$4::bigint,$5::bigint,$6::bigint)`, [c.companyId, saved.id, g.id, hist.toString(), carry.toString(), (-fx).toString()]);
  await bucketCost(tx, c, saved.id, ship.id, g.item_id, [{ bucket: 'stock', amount: delta }, { bucket: 'rounding', amount: 0n }]);
  return { ...saved, against: 'shipment', estimate: text(hist), actual: text(actual), difference: text(delta), metres: qtyText(qty) };
}

export async function postIssue(tx: Tx, c: Ctx, input: IssueInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ issue: input.item_id, metres: input.metres, warehouse: input.warehouse_id, kind: input.kind ?? 'issue' });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const where = await warehouse(tx, c, input.warehouse_id);
  const item = await itemOf(tx, c, input.item_id);
  const metres = mtr(input.metres, 'الأمتار');
  const before = await lockVal(tx, c, item.id);
  const kind = input.kind === 'damage' ? 'damage' : 'issue';
  // a write-off may take held metres (inspection found them damaged); an ordinary issue takes released ones only
  if (kind === 'issue') await guardHeld(tx, c, item.id, where.id, metres);
  const ev = await addEvent(tx, c, { itemId: item.id, kind, qty: metres, warehouseId: where.id });
  await takeRolls(tx, c, { itemId: item.id, warehouseId: where.id, metres, eventId: ev, reason: kind, picks: input.rolls,
    statuses: kind === 'damage' ? ['available', 'quarantine'] : ['available'] });
  await move(tx, c, item.id, where.id, -metres);
  const lines = await effectLines(tx, c, item.id, date, before);
  if (kind === 'issue' && before.allowance > 0n && before.state.quantity > 0n) {
    const covered = metres < before.state.quantity ? metres : before.state.quantity;
    const release = slice(before.allowance, covered, before.state.quantity - covered);
    if (release > 0n) {
      lines.push({ account_id: await role(tx, c, 'allowance', date), debit: text(release) });
      lines.push({ account_id: await role(tx, c, 'cogs', date), credit: text(release) });
      await tx.query('update item_valuations set allowance = allowance - $3::bigint where company_id = $1 and item_id = $2',
        [c.companyId, item.id, release.toString()]);
    }
  }
  return postJournal(tx, c, {
    kind, date, branchId: where.branch_id, partyId: null, requestId,
    description: kind === 'damage' ? 'تلف مخزون أقمشة' : 'صرف أقمشة', lines, fingerprint,
  });
}

// What a purchase invoice still carries for corrections (A03): its lines (one item's goods lines, or the whole
// document) less every return and note already recorded on it; a debit note adds back. Read under the invoice's lock.
export async function sourceBalance(tx: Tx, c: Ctx, sourceId: number, itemId: number | null) {
  const { rows: [o] } = await tx.query(
    `select coalesce(sum(l.metres), 0)::text as metres, coalesce(sum(l.net_base), 0)::text as net,
            coalesce(sum(t.amount_base), 0)::text as tax, coalesce(sum(t.recoverable_base), 0)::text as rec
     from purchasing_document_lines l
     left join lateral (select sum(amount_base) as amount_base, sum(recoverable_base) as recoverable_base from document_tax_components where line_id = l.id) t on true
     where l.document_id = $1 and l.company_id = $2 and ($3::int is null or (l.item_id = $3 and l.kind = 'goods'))`, [sourceId, c.companyId, itemId]);
  // a tax component on the whole document (no line) belongs to the document balance only
  const { rows: [h] } = itemId == null ? await tx.query(
    `select coalesce(sum(amount_base), 0)::text as tax, coalesce(sum(recoverable_base), 0)::text as rec from document_tax_components where document_id = $1 and line_id is null`, [sourceId])
    : { rows: [{ tax: '0', rec: '0' }] };
  const { rows: [u] } = await tx.query(
    `select coalesce(sum(case when kind = 'debit_note' then -metres else metres end), 0)::text as metres,
            coalesce(sum(case when kind = 'debit_note' then -net_base else net_base end), 0)::text as net,
            coalesce(sum(case when kind = 'debit_note' then -tax_base else tax_base end), 0)::text as tax,
            coalesce(sum(case when kind = 'debit_note' then -recoverable_base else recoverable_base end), 0)::text as rec,
            coalesce(sum(case when kind = 'return' then metres else 0 end), 0)::text as returned
     from pur_source_corrections where source_document_id = $1 and company_id = $2 and ($3::int is null or item_id = $3)`, [sourceId, c.companyId, itemId]);
  const origin = { metres: BigInt(o.metres), net: BigInt(o.net), tax: BigInt(o.tax) + BigInt(h.tax), rec: BigInt(o.rec) + BigInt(h.rec) };
  const used = { metres: BigInt(u.returned), net: BigInt(u.net), tax: BigInt(u.tax), rec: BigInt(u.rec) };
  const left = { metres: origin.metres - used.metres, net: origin.net - used.net, tax: origin.tax - used.tax, rec: origin.rec - used.rec };
  return { origin, used, left };
}

const balanceText = (b: Awaited<ReturnType<typeof sourceBalance>>) => {
  const one = (x: { metres: bigint; net: bigint; tax: bigint; rec: bigint }) => ({ metres: qtyText(x.metres), net: text(x.net), tax: text(x.tax), deductible_tax: text(x.rec) });
  return { origin: one(b.origin), used: one(b.used), left: one(b.left) };
};

async function lockSourceInvoice(tx: Tx, c: Ctx, id: number, supplierId: number, currency?: string) {
  const { rows: [src] } = await tx.query(`select id, party_id, currency, number from pur_documents where id = $1 and company_id = $2 and kind = 'invoice' and reversed_by is null for update`, [id, c.companyId]);
  if (!src || src.party_id !== supplierId) fail('فاتورة المصدر غير موجودة أو لمورد آخر', 400, { code: 'source_missing', field: 'source_document_id' });
  if (currency && src.currency !== currency) fail(`عملة التصحيح تختلف عن عملة الفاتورة (${src.currency})`, 400, { field: 'currency' });
  return src as { id: number; party_id: number; currency: string; number: number };
}

async function recordCorrection(tx: Tx, c: Ctx, r: { documentId: number; sourceId: number; itemId?: number | null; kind: 'return' | 'credit_note' | 'debit_note';
  metres?: bigint; net: bigint; tax: bigint; rec: bigint; variance?: string | null; docKind?: string | null; docDate?: string | null; reason?: string | null }) {
  await tx.query(
    `insert into pur_source_corrections(company_id, document_id, source_document_id, item_id, kind, metres, net_base, tax_base, recoverable_base,
       variance_reason, supplier_doc_kind, supplier_doc_date, reason)
     values ($1,$2,$3,$4,$5,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10,$11,$12,$13)`,
    [c.companyId, r.documentId, r.sourceId, r.itemId ?? null, r.kind, (r.metres ?? 0n).toString(), r.net.toString(), r.tax.toString(), r.rec.toString(),
      r.variance ?? null, r.docKind ?? null, r.docDate ?? null, r.reason ?? null]);
}

// The return basis of one item on one invoice, for the return screen before anything is typed: the origin, what
// earlier returns and notes consumed, what is left, and — for the metres asked — the claim, VAT and deductible VAT.
export async function returnBasis(tx: Tx, c: Ctx, q: { source_document_id: Id; item_id: Id; metres?: Decimal }) {
  requireOp(c, 'fabric');
  const sourceId = whole(q.source_document_id, 'الفاتورة');
  const item = await itemOf(tx, c, q.item_id);
  const { rows: [src] } = await tx.query(`select id, party_id from pur_documents where id = $1 and company_id = $2 and kind = 'invoice'`, [sourceId, c.companyId]);
  if (!src) fail('فاتورة المصدر غير موجودة', 404);
  const line = await sourceBalance(tx, c, sourceId, item.id);
  const doc = await sourceBalance(tx, c, sourceId, null);
  const metres = q.metres != null && String(q.metres).trim() !== '' ? mtr(q.metres, 'الأمتار') : null;
  return { item_id: item.id, line: balanceText(line), document: balanceText(doc), suggested: metres == null ? null : (() => {
    const d = derivedReturn(line, metres);
    return { metres: qtyText(metres), claim: text(d.claim), vat: text(d.vat), deductible_vat: text(d.rec) };
  })() };
}

// One invoice's correction balance for its screens (B06): the origin, each return and note recorded on it with its
// document, and what is left — the same rows a return or note is checked against.
export async function correctionBalance(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [src] } = await tx.query(`select id, number, party_id, currency from pur_documents where id = $1 and company_id = $2 and kind = 'invoice'`, [id, c.companyId]);
  if (!src) fail('الفاتورة غير موجودة', 404);
  const { rows } = await tx.query(
    `select r.kind, r.item_id, i.code as item_code, r.metres::text, r.net_base::text, r.tax_base::text, r.recoverable_base::text, r.variance_reason, r.reason,
       r.supplier_doc_kind, r.supplier_doc_date, d.id as document_id, d.kind as doc_kind, d.number, d.date, d.external_ref, e.number as entry_number
     from pur_source_corrections r join pur_documents d on d.id = r.document_id left join items i on i.id = r.item_id
     left join journal_entries e on e.id = d.entry_id
     where r.source_document_id = $1 and r.company_id = $2 order by r.id`, [id, c.companyId]);
  const { rows: items } = await tx.query(`select distinct item_id from purchasing_document_lines where document_id = $1 and kind = 'goods' and item_id is not null order by item_id`, [id]);
  const per = [];
  for (const it of items) per.push({ item_id: it.item_id, ...balanceText(await sourceBalance(tx, c, id, it.item_id)) });
  return {
    invoice: src, document: balanceText(await sourceBalance(tx, c, id, null)), items: per,
    corrections: rows.map((r) => ({ ...r, metres: qtyText(BigInt(r.metres)), net: text(BigInt(r.net_base)), tax: text(BigInt(r.tax_base)), deductible_tax: text(BigInt(r.recoverable_base)),
      date: r.date && String(r.date instanceof Date ? r.date.toISOString() : r.date).slice(0, 10),
      supplier_doc_date: r.supplier_doc_date && String(r.supplier_doc_date instanceof Date ? r.supplier_doc_date.toISOString() : r.supplier_doc_date).slice(0, 10) })),
  };
}

// the share of what is left for these metres; the last metres take the exact remainder
function derivedReturn(b: Awaited<ReturnType<typeof sourceBalance>>, metres: bigint) {
  const left = b.left;
  if (left.metres <= 0n) return { claim: 0n, vat: 0n, rec: 0n };
  const part = (v: bigint) => metres >= left.metres ? v : roundRatio(v * metres, left.metres);
  return { claim: part(left.net), vat: part(left.tax), rec: part(left.rec) };
}

export async function postReturn(tx: Tx, c: Ctx, input: ReturnInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const supplierId = await party(tx, c, input.party_id);
  const where = await warehouse(tx, c, input.warehouse_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ ret: input.item_id, metres: input.metres, claim: input.claim ?? null, vat: input.vat ?? null, source: input.source_document_id ?? null,
    rolls: input.rolls ?? null, warehouse: input.warehouse_id });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const item = await itemOf(tx, c, input.item_id);
  const metres = mtr(input.metres, 'الأمتار');
  if (metres <= 0n) fail('أمتار المرتجع موجبة', 400, { field: 'metres' });
  const given = (v: unknown) => v != null && String(v).trim() !== '';
  const supplierRef = String(input.supplier_ref ?? '').trim() || null;
  if (supplierRef) {
    const { rows: [dup] } = await tx.query(
      `select number from pur_documents where company_id = $1 and party_id = $2 and kind = 'supplier_return' and external_ref is not null
         and lower(normalize(regexp_replace(external_ref, '\\s+', '', 'g'), NFKC)) = lower(normalize(regexp_replace($3, '\\s+', '', 'g'), NFKC))`, [c.companyId, supplierId, supplierRef]);
    if (dup) fail(`مستند مرتجع المورد ${supplierRef} مسجل سابقًا (المرتجع ${dup.number})`, 409, { field: 'supplier_ref', code: 'duplicate' });
  }
  // a return from a named invoice: the item is on it, returns from it never exceed the metres it invoiced, and the
  // claim and VAT come from what is left on its line (A02); every correction on it shares one balance (A03)
  const returnSource = given(input.source_document_id) ? whole(input.source_document_id, 'الفاتورة') : null;
  let claim: bigint, vat: bigint, rec: bigint;
  let variance: string | null = null;
  let balance: ReturnType<typeof balanceText> | null = null;
  if (returnSource) {
    await lockSourceInvoice(tx, c, returnSource, supplierId, 'SAR');
    const line = await sourceBalance(tx, c, returnSource, item.id);
    if (line.origin.metres === 0n) fail('الصنف ليس من بنود فاتورة المصدر', 400, { code: 'source_missing', field: 'item_id' });
    if (metres > line.left.metres) fail(`المرتجع ${qtyText(metres)} م يتجاوز القابل للرد من الفاتورة ${qtyText(line.left.metres > 0n ? line.left.metres : 0n)} م`, 409, { code: 'insufficient_remaining', field: 'metres' });
    const d = derivedReturn(line, metres);
    if (given(input.vat) && amt(input.vat, 'ضريبة المرتجع') !== d.vat) {
      fail(`ضريبة المرتجع تتبع سطر الفاتورة: ${text(d.vat)} لهذه الأمتار`, 400, { field: 'vat', code: 'vat_from_source', expected: text(d.vat) });
    }
    claim = given(input.claim) ? amt(input.claim, 'مطالبة المورد') : d.claim;
    vat = d.vat; rec = d.rec;
    if (claim !== d.claim) {
      variance = String(input.variance_reason ?? '').trim();
      if (!variance) fail(`مطالبة الجزء من الفاتورة ${text(d.claim)}؛ مطالبة مختلفة تحتاج سبب فرق مؤيدًا`, 400, { field: 'variance_reason', code: 'claim_variance', expected: text(d.claim) });
      if (!isManager(c)) fail('مطالبة مرتجع تخالف الفاتورة للمدير فقط', 403);
    }
    const doc = await sourceBalance(tx, c, returnSource, null);
    if (claim > doc.left.net || vat > doc.left.tax) {
      fail(`التصحيح يتجاوز الباقي على الفاتورة (صافي ${text(doc.left.net)}، ضريبة ${text(doc.left.tax)}) بعد المرتجعات والإشعارات السابقة`, 409, { code: 'insufficient_remaining' });
    }
    balance = balanceText(line);
  } else {
    if (!given(input.claim)) fail('مطالبة المورد مطلوبة للمرتجع دون فاتورة مصدر', 400, { field: 'claim' });
    claim = amt(input.claim, 'مطالبة المورد');
    vat = given(input.vat) ? amt(input.vat, 'ضريبة المرتجع') : 0n;
    rec = vat;
  }
  const before = await lockVal(tx, c, item.id);
  // VAT the invoice could not deduct sat in the stock cost: getting it back lowers that cost, like the claim does
  const ev = await addEvent(tx, c, { itemId: item.id, kind: 'supplier_return', qty: metres, claim: claim + (vat - rec), warehouseId: where.id });
  await takeRolls(tx, c, { itemId: item.id, warehouseId: where.id, metres, eventId: ev, reason: 'supplier_return', picks: input.rolls, statuses: ['available', 'quarantine'] });
  await move(tx, c, item.id, where.id, -metres);
  // the stock leaves at its issue cost (the kept value); the supplier's side is the document's net and its returned VAT;
  // the gap between the two goes to the return variance account (51006), never to FX or rounding
  const due = claim + vat;
  // (a return may take held, rejected metres: no release is needed to send them back)
  const lines = await effectLines(tx, c, item.id, date, before);
  const apAcc = await payables(tx, c, date, supplierId);
  lines.push({ account_id: apAcc, debit: text(due), party_id: supplierId });
  if (rec > 0n) lines.push({ account_id: await role(tx, c, 'input_vat', date), credit: text(rec) });
  const { rows: [open] } = await tx.query(
    `select id, remaining_original::text, carrying_base::text from supplier_open
     where company_id = $1 and party_id = $2 and kind = 'payable' and remaining_original > 0 and currency = 'SAR'
       and ($3::int is null or document_id = $3) order by id limit 1 for update`,
    [c.companyId, supplierId, returnSource]);
  const saved = await postJournal(tx, c, {
    kind: 'supplier_return', date, branchId: where.branch_id, partyId: supplierId, requestId,
    description: (String(input.reason ?? '').trim() ? `مرتجع مشتريات أقمشة — ${String(input.reason).trim()}` : 'مرتجع مشتريات أقمشة').slice(0, 500),
    lines, fingerprint, sourceDocumentId: returnSource, external: supplierRef,
  });
  await tx.query('insert into pur_document_links(company_id, document_id, event_id) values ($1,$2,$3)', [c.companyId, saved.id, ev]);
  if (returnSource) {
    await recordCorrection(tx, c, { documentId: saved.id, sourceId: returnSource, itemId: item.id, kind: 'return', metres, net: claim, tax: vat, rec, variance,
      docKind: String(input.supplier_doc_kind ?? '').trim() || null, docDate: given(input.supplier_doc_date) ? String(input.supplier_doc_date).slice(0, 10) : null,
      reason: String(input.reason ?? '').trim() || null });
  }
  // a paid invoice leaves no payable to reduce: the return is then a named right on the supplier (below)
  const take = open ? (BigInt(open.carrying_base) < due ? BigInt(open.carrying_base) : due) : 0n;
  if (take > 0n) await applyLotDelta(tx, c, open.id, date, saved.id, { remaining: -take, carrying: -take });
  // more than the open payable: a named right on the supplier to apply or collect, not an unexplained net
  if (due - take > 0n) {
    await insertLot(tx, c, { partyId: supplierId, documentId: saved.id, shipmentId: null, currency: 'SAR', kind: 'credit',
      original: due - take, carrying: due - take, historical: due - take, rate: RATE, date, accountId: apAcc });
  }
  return { ...saved, claim: text(claim), vat: text(vat), deductible_vat: text(rec), applied: text(take), credit: text(due - take), balance_before: balance };
}

export async function postTransfer(tx: Tx, c: Ctx, input: TransferInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ move: input });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const item = await itemOf(tx, c, input.item_id);
  const metres = mtr(input.metres, 'الأمتار');
  const before = await lockVal(tx, c, item.id);
  if (input.action === 'receive') {
    const dest = await warehouse(tx, c, input.warehouse_id);
    const places = await placesOf(tx, c, item.id);
    const transit = places.find((p) => p.warehouse_id === 0)?.qty ?? 0n;
    if (metres > transit) fail('لا يُستلم من الطريق أكثر من المرسل');
    await moveRolls(tx, c, { itemId: item.id, fromId: 0, toId: dest.id, metres, reason: 'transfer_receive' });
    await move(tx, c, item.id, 0, -metres);
    await move(tx, c, item.id, dest.id, metres);
    const lines = await effectLines(tx, c, item.id, date, before);
    return postJournal(tx, c, { kind: 'transfer_receive', date, branchId: dest.branch_id, partyId: null, requestId, description: 'استلام تحويل داخلي', lines, fingerprint });
  }
  const source = await warehouse(tx, c, input.warehouse_id);
  const places = await placesOf(tx, c, item.id);
  const here = places.find((p) => p.warehouse_id === source.id)?.qty ?? 0n;
  if (metres > here) fail('لا يُصرف تحويل من كمية غير موجودة في المستودع');
  await guardHeld(tx, c, item.id, source.id, metres);
  await moveRolls(tx, c, { itemId: item.id, fromId: source.id, toId: 0, metres, reason: 'transfer_send' });
  await move(tx, c, item.id, source.id, -metres);
  await move(tx, c, item.id, 0, metres);
  const lines = await effectLines(tx, c, item.id, date, before);
  return postJournal(tx, c, { kind: 'transfer_send', date, branchId: source.branch_id, partyId: null, requestId, description: 'صرف تحويل داخلي', lines, fingerprint });
}

// A stock count found more metres than the books hold (2026-11-19, stock count document): the extra metres come in at
// the item's current average (or a unit cost the counter gives when the item has none), with no supplier — the other
// side is the «زيادات جرد المخزون» gain. No rolls are created: the found metres are untracked stock, like opening stock.
export async function postCountGain(tx: Tx, c: Ctx, input: { date: string; item_id: Id; warehouse_id: Id; metres: Decimal; unit_cost?: Decimal | null; request_id?: string | null; reason?: string | null }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const where = await warehouse(tx, c, input.warehouse_id);
  const item = await itemOf(tx, c, input.item_id);
  const metres = mtr(input.metres, 'الأمتار');
  if (metres <= 0n) fail('كمية الزيادة موجبة', 400, { field: 'metres' });
  const before = await lockVal(tx, c, item.id);
  const average = before.state.average > 0n ? before.state.average : (before.state.lastActual ?? 0n) > 0n ? before.state.lastActual! : before.estimate ?? 0n;
  const given = input.unit_cost != null && String(input.unit_cost).trim() !== '' ? amt(input.unit_cost, 'تكلفة المتر') : null;
  const unit = given ?? average;
  if (unit <= 0n) fail(`الصنف ${item.code} بلا متوسط تكلفة؛ أدخل تكلفة المتر للزيادة`, 400, { code: 'field_invalid', field: 'unit_cost' });
  const cost = roundRatio(unit * metres, QTY);
  const ev = await addEvent(tx, c, { itemId: item.id, kind: 'receipt', qty: metres, cost, warehouseId: where.id });
  await move(tx, c, item.id, where.id, metres);
  const lines = await effectLines(tx, c, item.id, date, before);
  lines.push({ account_id: await role(tx, c, 'count_gain', date), credit: text(cost) });
  const fingerprint = JSON.stringify({ gain: input.item_id, metres: input.metres, warehouse: input.warehouse_id, unit: input.unit_cost ?? null });
  const saved = await postJournal(tx, c, {
    kind: 'count_gain', date, branchId: where.branch_id, partyId: null, requestId: input.request_id ? String(input.request_id) : null,
    description: (input.reason ? `زيادة جرد مخزون — ${input.reason}` : 'زيادة جرد مخزون').slice(0, 500), lines, fingerprint,
  });
  await tx.query('insert into pur_document_links(company_id, document_id, event_id) values ($1,$2,$3)', [c.companyId, saved.id, ev]);
  return { ...saved, cost: text(cost), unit: text(unit) };
}

// Onboarding (2026-11-20, Qoyod «أرصدة إفتتاحية › المنتجات والتكاليف»): an item's stock on the cut-over day comes in at
// the average cost the old system held, against the opening-balance equity account the user chose. Like a count gain it
// creates no rolls; the metres are untracked stock until they are counted onto rolls.
export async function postOpeningStock(tx: Tx, c: Ctx, input: { date: string; item_id: Id; warehouse_id: Id; metres: Decimal; unit_cost: Decimal; offset_account_id: number; request_id: string }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const { rows: [done] } = await tx.query(`select id, number from pur_documents where company_id = $1 and kind = 'opening_stock' and request_id = $2`, [c.companyId, input.request_id]);
  if (done) return { ...done, replayed: true };
  const where = await warehouse(tx, c, input.warehouse_id);
  const item = await itemOf(tx, c, input.item_id);
  const metres = mtr(input.metres, 'الكمية');
  if (metres <= 0n) fail('الكمية الافتتاحية موجبة', 400, { field: 'metres' });
  const unit = amt(input.unit_cost, 'متوسط التكلفة');
  if (unit <= 0n) fail('أدخل متوسط تكلفة الوحدة', 400, { field: 'unit_cost' });
  const cost = roundRatio(unit * metres, QTY);
  const before = await lockVal(tx, c, item.id);
  const ev = await addEvent(tx, c, { itemId: item.id, kind: 'receipt', qty: metres, cost, warehouseId: where.id });
  await move(tx, c, item.id, where.id, metres);
  const lines = await effectLines(tx, c, item.id, date, before);
  lines.push({ account_id: input.offset_account_id, credit: text(cost) });
  const saved = await postJournal(tx, c, {
    kind: 'opening_stock', date, branchId: where.branch_id, partyId: null, requestId: input.request_id,
    description: `رصيد افتتاحي للصنف ${item.code} — ${item.name_ar}`.slice(0, 500), lines,
    fingerprint: JSON.stringify({ opening: item.id, warehouse: where.id, metres: metres.toString(), unit: unit.toString() }),
  });
  await tx.query('insert into pur_document_links(company_id, document_id, event_id) values ($1,$2,$3)', [c.companyId, saved.id, ev]);
  return { ...saved, cost: text(cost) };
}

// Onboarding: a supplier invoice still unpaid on the cut-over day, as an open payable the payment screens settle like any
// other. The entry is dated the cut-over day (Dr the opening-balance account / Cr the supplier's payables account); the
// document keeps the supplier's own invoice date and due date, so aging reads it as the old invoice it is.
export async function postOpeningPayable(tx: Tx, c: Ctx, input: { date: string; invoice_date?: string | null; due_date?: string | null; party_id: number; amount: Decimal;
  ref?: string | null; branch_id: number; offset_account_id: number; request_id: string }) {
  const date = dated(input);
  const { rows: [done] } = await tx.query(`select id, number from pur_documents where company_id = $1 and kind = 'opening_payable' and request_id = $2`, [c.companyId, input.request_id]);
  if (done) return { ...done, replayed: true };
  const amount = amt(input.amount, 'المبلغ');
  if (amount <= 0n) fail('رصيد المورد الافتتاحي موجب؛ الرصيد المدين يُسجل دفعة مقدمة', 400, { field: 'amount' });
  const ap = await payables(tx, c, date, input.party_id);
  const docDate = input.invoice_date || date;
  const number = await nextNumber(tx, c, 'opening_payable');
  const entry = await postOwnedEntry(tx, c, {
    date, description: `رصيد افتتاحي للمورد${input.ref ? ` — فاتورة ${input.ref}` : ''}`.slice(0, 500), purpose: 'normal', branch_id: input.branch_id,
    request_id: `pur:${input.request_id}`, reference: `opening_payable:${number}`,
    lines: [{ account_id: input.offset_account_id, debit: text(amount) }, { account_id: ap, credit: text(amount), party_id: input.party_id }],
  }, { origin: 'invoice' });
  const saved = await insertDoc(tx, c, { kind: 'opening_payable', number, date: docDate, branchId: input.branch_id, partyId: input.party_id, requestId: input.request_id,
    entryId: entry.id, fingerprint: JSON.stringify({ opening: input.party_id, amount: amount.toString(), ref: input.ref ?? null }), external: input.ref ?? null,
    dates: { issue: docDate, due: input.due_date || docDate } });
  await insertLot(tx, c, { partyId: input.party_id, documentId: saved.id, currency: 'SAR', kind: 'payable', original: amount, carrying: amount, historical: amount, rate: RATE, date, accountId: ap });
  return { ...saved, entry_number: entry.number, amount: text(amount) };
}

// Re-cost one item after an engine correction (2026-11-19: sound returns into negative stock). The item's events are
// replayed with the current rules; the difference from what the books hold is posted now, as its own entry linked to
// the event it corrects, instead of riding on the item's next unrelated movement. Nothing to post → nothing written.
export async function recostItem(tx: Tx, c: Ctx, input: { item_id: Id; date: string; event_id: number; reason: string; request_id: string }) {
  if (!isManager(c)) fail('تصحيح التكلفة للمدير', 403);
  const date = dated(input);
  const item = await itemOf(tx, c, input.item_id);
  const { rows: [done] } = await tx.query(`select id from pur_documents where company_id = $1 and kind = 'cost_correction' and request_id = $2`, [c.companyId, input.request_id]);
  if (done) return { replayed: true, document_id: done.id, lines: [] as Line[] };
  const before = await lockVal(tx, c, item.id);
  const lines = await effectLines(tx, c, item.id, date, before);
  if (!lines.length) return { replayed: false, document_id: null, lines };
  const { rows: [w] } = await tx.query(
    `select w.branch_id from stock_events e join warehouses w on w.id = e.warehouse_id where e.id = $1 and e.company_id = $2`, [input.event_id, c.companyId]);
  const saved = await postJournal(tx, c, {
    kind: 'cost_correction', date, branchId: w?.branch_id ?? (await tx.query('select id from branches where company_id = $1 order by id limit 1', [c.companyId])).rows[0].id, partyId: null, requestId: input.request_id,
    description: `تصحيح تكلفة ${item.code} — ${input.reason}`.slice(0, 500), lines, fingerprint: JSON.stringify({ recost: item.id, event: input.event_id }),
  });
  await tx.query('insert into pur_document_links(company_id, document_id, event_id) values ($1,$2,$3)', [c.companyId, saved.id, input.event_id]);
  return { replayed: false, document_id: saved.id, entry_number: (saved as any).entry_number, lines };
}

export async function postWriteDown(tx: Tx, c: Ctx, input: WriteDownInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const item = await itemOf(tx, c, input.item_id);
  const before = await lockVal(tx, c, item.id);
  const target = amt(input.target, 'المخصص المطلوب');
  if (target > before.state.value) fail('المخصص لا يتجاوز قيمة المخزون');
  const delta = target - before.allowance;
  if (delta === 0n) return { unchanged: true };
  await tx.query('update item_valuations set allowance = $3::bigint where company_id = $1 and item_id = $2', [c.companyId, item.id, target.toString()]);
  const loss = await role(tx, c, 'writedown', date);
  const contra = await role(tx, c, 'allowance', date);
  const lines: Line[] = delta > 0n
    ? [{ account_id: loss, debit: text(delta) }, { account_id: contra, credit: text(delta) }]
    : [{ account_id: contra, debit: text(-delta) }, { account_id: loss, credit: text(-delta) }];
  return postJournal(tx, c, {
    kind: 'writedown', date, branchId, partyId: null, requestId: input.request_id ? String(input.request_id) : null,
    description: 'انخفاض قيمة مخزون أقمشة', lines, fingerprint: JSON.stringify({ down: input.item_id, target: input.target }),
  });
}

async function rollOf(tx: Tx, c: Ctx, id: number) {
  const { rows: [r] } = await tx.query('select * from rolls where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!r) fail('اللفة غير موجودة');
  return r;
}

export async function setRollStatus(tx: Tx, c: Ctx, input: { roll_id: Id; status: string; reason?: string }) {
  requireOp(c, 'fabric');
  const roll = await rollOf(tx, c, whole(input.roll_id, 'اللفة'));
  const status = String(input.status);
  if (!ROLL_STATUSES.includes(status)) fail('حالة اللفة غير معروفة');
  if (roll.status === 'exhausted' || roll.status === 'returned') fail('لا تُغيَّر حالة لفة مستنفدة أو مرتجعة');
  await tx.query('update rolls set status = $2 where id = $1', [roll.id, status]);
  await audit(tx, c, 'roll.status', 'roll', roll.id, { before: { status: roll.status }, after: { status } });
  return { id: roll.id, barcode: roll.barcode, status };
}

// A cut keeps the original roll and opens a second one. The company roll count
// does not fall, and no metres leave stock: they just live on two barcodes.
export async function cutRoll(tx: Tx, c: Ctx, input: DocInput & { roll_id: Id; metres: Decimal; barcode?: string }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const roll = await rollOf(tx, c, whole(input.roll_id, 'اللفة'));
  if (roll.status !== 'available') fail('القص على لفة متاحة');
  const cut = mtr(input.metres, 'طول القص');
  const left = BigInt(roll.remaining_length) - cut;
  if (cut <= 0n || left <= 0n) fail('القص يترك طولاً موجباً على اللفة الأصلية');
  await tx.query('update rolls set remaining_length = $2::bigint where id = $1', [roll.id, left.toString()]);
  const saved = await postJournal(tx, c, {
    kind: 'roll_cut', date, branchId: await branchOf(tx, c, input.branch_id), partyId: null,
    requestId: input.request_id ? String(input.request_id) : null, description: 'قص لفة أقمشة',
    lines: [], fingerprint: JSON.stringify({ cut: roll.id, metres: qtyText(cut) }),
  });
  await tx.query(
    `insert into roll_moves(company_id, roll_id, document_id, qty, reason) values ($1,$2,$3,$4::bigint,'cut')`,
    [c.companyId, roll.id, saved.id, (-cut).toString()]);
  const child = await receiveRoll(tx, c, {
    itemId: roll.item_id, shipmentId: roll.shipment_id, warehouseId: roll.warehouse_id, documentId: saved.id,
    metres: cut, barcode: input.barcode, supplierNo: roll.supplier_roll_no, energy: roll.energy_group,
  });
  return { ...saved, original_id: roll.id, remaining: qtyText(left), child_id: child };
}


// ---- physical roll tracking (spec 2026-10-21 D01) ----------------------------------------------------------------
// Rolls follow the stock: an exit takes its metres from named rolls (the ones the person picked, else the available
// ones in order), a customer return puts them back on the rolls its sale took, a transfer moves them. This is physical
// tracking only: the value still leaves at the weighted average, never FIFO. Metres in a warehouse that no roll covers
// (opening stock and older documents) may still move; nothing takes more than a roll has.
type RollPick = { roll_id: Id; metres: Decimal };
async function rollState(tx: Tx, c: Ctx, itemId: number, warehouseId: number) {
  const { rows } = await tx.query(
    `select id, remaining_length, status from rolls where company_id = $1 and item_id = $2 and warehouse_id is not distinct from $3 and remaining_length > 0 order by id for update`,
    [c.companyId, itemId, warehouseId || null]);
  const { rows: [p] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, warehouseId]);
  const tracked = rows.reduce((t, r) => t + BigInt(r.remaining_length), 0n);
  const place = p ? BigInt(p.qty) : 0n;
  return { rows, untracked: place > tracked ? place - tracked : 0n };
}
// Metres of each roll a sales reservation still holds (spec 2026-10-21 FUL05). An exit takes them only through that
// reservation (`allow`); everyone else sees the roll's free length.
async function reservedOn(tx: Tx, c: Ctx, rollIds: number[]) {
  if (!rollIds.length) return new Map<number, bigint>();
  const { rows } = await tx.query(
    `select roll_id, sum(metres - used - released)::text as held from sales_reservation_rolls
     where company_id = $1 and roll_id = any($2::int[]) and metres - used - released > 0 group by roll_id`, [c.companyId, rollIds]);
  return new Map(rows.map((r) => [r.roll_id as number, BigInt(r.held)]));
}
type Allow = Map<number, bigint>;
async function takeRolls(tx: Tx, c: Ctx, a: { itemId: number; warehouseId: number; metres: bigint; eventId: number | null; reason: string; statuses?: string[]; picks?: RollPick[]; allow?: Allow }) {
  if (a.metres <= 0n) return [];
  const { rows } = await rollState(tx, c, a.itemId, a.warehouseId);
  const allowed = new Set(a.statuses ?? ['available']);
  const held = await reservedOn(tx, c, rows.map((r) => r.id as number));
  // what an exit may take of a roll: its length less what reservations of others hold on it
  const usable = (roll: any) => {
    const others = (held.get(roll.id) ?? 0n) - (a.allow?.get(roll.id) ?? 0n);
    const free = BigInt(roll.remaining_length) - (others > 0n ? others : 0n);
    return free > 0n ? free : 0n;
  };
  const taken: { roll_id: number; metres: bigint }[] = [];
  let need = a.metres;
  const take = async (roll: any, x: bigint) => {
    const left = BigInt(roll.remaining_length) - x;
    await tx.query(`update rolls set remaining_length = $2::bigint, status = case when $2::bigint = 0 then 'exhausted' else status end where id = $1`, [roll.id, left.toString()]);
    await tx.query(`insert into roll_moves(company_id, roll_id, document_id, qty, reason, event_id) values ($1,$2,null,$3::bigint,$4,$5)`,
      [c.companyId, roll.id, (-x).toString(), a.reason, a.eventId]);
    roll.remaining_length = left.toString();
    taken.push({ roll_id: roll.id, metres: x });
    need -= x;
  };
  // the same roll named twice is one pick
  const picks = new Map<number, bigint>();
  for (const p of a.picks ?? []) { const id = whole(p.roll_id, 'اللفة'); picks.set(id, (picks.get(id) ?? 0n) + mtr(p.metres, 'طول الجزء')); }
  for (const [id, x] of picks) {
    const roll = rows.find((r) => r.id === id);
    if (!roll) fail(`اللفة ${id} ليست في هذا المستودع لهذا الصنف`, 400, { code: 'source_missing' });
    if (!allowed.has(roll.status)) fail(`اللفة ${id} ${roll.status === 'quarantine' ? 'معزولة للفحص' : roll.status === 'reserved' ? 'محجوزة' : 'غير متاحة'}`, 409, { code: 'source_not_ready' });
    if (x > BigInt(roll.remaining_length)) fail(`الجزء ${qtyText(x)} م أكبر من متبقي اللفة ${qtyText(BigInt(roll.remaining_length))} م`, 409, { code: 'insufficient_remaining' });
    if (x > usable(roll)) fail(`اللفة ${roll.id}: ${qtyText(BigInt(roll.remaining_length) - usable(roll))} م منها محجوزة لعميل آخر؛ الحر ${qtyText(usable(roll))} م`, 409, { code: 'insufficient_remaining' });
    if (x > need) fail('أجزاء اللفات المختارة أكبر من كمية الحركة', 400, { code: 'field_invalid' });
    await take(roll, x);
  }
  // without picks the rolls go first (they are what leaves the shelf); metres no roll covers take only the rest
  for (const roll of rows) {
    if (need <= 0n) break;
    if (picks.has(roll.id) || !allowed.has(roll.status) || usable(roll) <= 0n) continue;
    await take(roll, usable(roll) < need ? usable(roll) : need);
  }
  // what the rolls do not cover leaves as untracked stock (opening or older documents) or, where the company allows
  // it, as a sale below zero costed from the estimate; the stock rules decide that, not the rolls
  return taken;
}
async function restoreRolls(tx: Tx, c: Ctx, a: { itemId: number; warehouseId: number; metres: bigint; eventId: number | null; reason: string }) {
  if (a.metres <= 0n) return;
  // back onto the rolls the latest exits of this item took, as far as they took
  const { rows } = await tx.query(
    `select m.roll_id, sum(m.qty)::text as net from roll_moves m join rolls r on r.id = m.roll_id
     where m.company_id = $1 and r.item_id = $2 and m.reason in ('sale','issue','legacy_sale') group by m.roll_id order by max(m.id) desc`, [c.companyId, a.itemId]);
  let left = a.metres;
  for (const r of rows) {
    if (left <= 0n) break;
    const out = -BigInt(r.net);
    if (out <= 0n) continue;
    const { rows: [back] } = await tx.query(`select coalesce(sum(qty), 0)::text as q from roll_moves where roll_id = $1 and reason = $2`, [r.roll_id, a.reason]);
    const room = out - BigInt(back.q);
    if (room <= 0n) continue;
    const x = room < left ? room : left;
    await tx.query(`update rolls set remaining_length = remaining_length + $2::bigint, status = 'available', warehouse_id = case when remaining_length = 0 then $3 else warehouse_id end where id = $1`,
      [r.roll_id, x.toString(), a.warehouseId]);
    await tx.query(`insert into roll_moves(company_id, roll_id, document_id, qty, reason, event_id) values ($1,$2,null,$3::bigint,$4,$5)`, [c.companyId, r.roll_id, x.toString(), a.reason, a.eventId]);
    left -= x;
  }
}
// Moves metres of an item between places on named rolls (picks) or the available ones in order. A whole roll changes
// place; part of a roll splits off a child roll in the new place. Returns where each moved part now lives, so a
// dispatch knows the transit rolls it owns and can deliver or bring back exactly those.
async function moveRolls(tx: Tx, c: Ctx, a: { itemId: number; fromId: number; toId: number; metres: bigint; reason: string; picks?: RollPick[]; allow?: Allow }) {
  const moved: { source_roll_id: number; roll_id: number; metres: bigint }[] = [];
  if (a.metres <= 0n || a.fromId === a.toId) return moved;
  const { rows } = await rollState(tx, c, a.itemId, a.fromId);
  const held = await reservedOn(tx, c, rows.map((r) => r.id as number));
  const usable = (roll: any) => {
    const others = (held.get(roll.id) ?? 0n) - (a.allow?.get(roll.id) ?? 0n);
    const free = BigInt(roll.remaining_length) - (others > 0n ? others : 0n);
    return free > 0n ? free : 0n;
  };
  let need = a.metres;
  const shift = async (roll: any, x: bigint) => {
    const have = BigInt(roll.remaining_length);
    // a reservation on the roll stays on the shelf: only a part that frees the whole roll moves the roll itself
    if (x >= have && !(held.get(roll.id) ?? 0n)) {
      await tx.query('update rolls set warehouse_id = $2 where id = $1', [roll.id, a.toId || null]);
      await tx.query(`insert into roll_events(company_id, roll_id, kind, metres, from_status, to_status, reason, created_by) values ($1,$2,'move',$3::bigint,'available','available',$4,$5)`,
        [c.companyId, roll.id, have.toString(), a.reason, c.userId]);
      moved.push({ source_roll_id: roll.id, roll_id: roll.id, metres: have });
      roll.remaining_length = '0';
      need -= have;
    } else {
      await tx.query('update rolls set remaining_length = $2::bigint where id = $1', [roll.id, (have - x).toString()]);
      await tx.query(`insert into roll_moves(company_id, roll_id, document_id, qty, reason) values ($1,$2,null,$3::bigint,'split')`, [c.companyId, roll.id, (-x).toString()]);
      const child = await receiveRoll(tx, c, { itemId: a.itemId, shipmentId: roll.shipment_id ?? null, warehouseId: a.toId || null, documentId: null, metres: x, reason: 'split', barcode: undefined });
      await tx.query(`insert into roll_events(company_id, roll_id, kind, metres, from_status, to_status, new_roll_id, reason, created_by) values ($1,$2,'split',$3::bigint,'available','available',$4,$5,$6)`,
        [c.companyId, roll.id, x.toString(), child, a.reason, c.userId]);
      moved.push({ source_roll_id: roll.id, roll_id: child, metres: x });
      roll.remaining_length = (have - x).toString();
      need -= x;
    }
  };
  const picks = new Map<number, bigint>();
  for (const p of a.picks ?? []) { const id = whole(p.roll_id, 'اللفة'); picks.set(id, (picks.get(id) ?? 0n) + mtr(p.metres, 'طول الجزء')); }
  for (const [id, x] of picks) {
    const roll = rows.find((r) => r.id === id);
    if (!roll) fail(`اللفة ${id} ليست في هذا الموقع لهذا الصنف`, 400, { code: 'source_missing' });
    if (roll.status !== 'available') fail(`اللفة ${id} ${roll.status === 'quarantine' ? 'معزولة للفحص' : 'غير متاحة'}`, 409, { code: 'source_not_ready' });
    if (x > usable(roll)) fail(`اللفة ${id}: الحر ${qtyText(usable(roll))} م فقط`, 409, { code: 'insufficient_remaining' });
    if (x > need) fail('أجزاء اللفات المختارة أكبر من كمية الحركة', 400, { code: 'field_invalid' });
    await shift(roll, x);
  }
  for (const roll of rows) {
    if (need <= 0n) break;
    if (picks.has(roll.id) || roll.status !== 'available' || usable(roll) <= 0n) continue;
    await shift(roll, usable(roll) < need ? usable(roll) : need);
  }
  return moved;
}

// Rolls out of step with the stock (exits recorded before rolls followed them, migration 0032): per item and warehouse,
// three separate quantities — the lengths received, the metres the rolls still own, and what may be issued now (owned,
// released, less what customers' reservations hold) — against the stock place, and the exits that took metres from no
// roll. Reading only.
const EXIT_KINDS = `(e.kind in ('issue','damage','supplier_return') or (e.kind = 'receipt' and e.qty < 0))`;
async function untrackedExits(tx: Tx, c: Ctx, itemId: number, warehouseId: number | null) {
  const { rows } = await tx.query(
    `select e.id, e.seq, e.kind, abs(e.qty)::text as metres,
       coalesce((select -sum(m.qty) from roll_moves m where m.event_id = e.id and m.qty < 0), 0)::text as tracked
     from stock_events e where e.company_id = $1 and e.item_id = $2 and e.warehouse_id = $3 and ${EXIT_KINDS} order by e.seq`,
    [c.companyId, itemId, warehouseId ?? 0]);
  return rows.map((r) => ({ event_id: r.id as number, seq: r.seq as number, kind: r.kind === 'receipt' ? 'source_return' : r.kind as string,
    metres: BigInt(r.metres), untracked: BigInt(r.metres) - BigInt(r.tracked) })).filter((r) => r.untracked > 0n);
}
// the rolls an exit takes when nobody picks them: available rolls in order, less what reservations of others hold
function suggestedPicks(list: { id: number; status: string; remaining: bigint; reserved: bigint }[], gap: bigint) {
  const picks: { roll_id: number; metres: bigint }[] = [];
  let left = gap;
  for (const r of list) {
    if (left <= 0n) break;
    const free = r.status === 'available' ? r.remaining - r.reserved : 0n;
    if (free <= 0n) continue;
    const x = free < left ? free : left;
    picks.push({ roll_id: r.id, metres: x });
    left -= x;
  }
  return picks;
}
export async function rollGaps(tx: Tx, c: Ctx, q: { item_id?: string | number } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select r.item_id, i.code, i.name_ar, r.warehouse_id, w.name as warehouse, sum(r.remaining_length)::text as rolls, sum(r.original_length)::text as received,
       coalesce((select qty from stock_places p where p.company_id = $1 and p.item_id = r.item_id and p.warehouse_id = coalesce(r.warehouse_id, 0)), 0)::text as stock,
       json_agg(json_build_object('id', r.id, 'barcode', r.barcode, 'shipment_id', r.shipment_id, 'original', r.original_length::text, 'remaining', r.remaining_length::text, 'status', r.status,
         'reserved', (select coalesce(sum(x.metres - x.used - x.released), 0) from sales_reservation_rolls x where x.roll_id = r.id and x.metres - x.used - x.released > 0)::text) order by r.id) as list
     from rolls r join items i on i.id = r.item_id left join warehouses w on w.id = r.warehouse_id
     where r.company_id = $1 and r.remaining_length > 0 and ($2::int is null or r.item_id = $2)
     group by r.item_id, i.code, i.name_ar, r.warehouse_id, w.name order by i.code`, [c.companyId, q.item_id ? Number(q.item_id) : null]);
  const out = [];
  for (const r of rows) {
    const list = (r.list as any[]).map((x) => ({ ...x, remaining: BigInt(x.remaining), original: BigInt(x.original), reserved: BigInt(x.reserved) }));
    const excess = BigInt(r.rolls) - BigInt(r.stock);
    const exits = excess > 0n ? await untrackedExits(tx, c, r.item_id, r.warehouse_id) : [];
    const held = list.filter((x) => x.status === 'quarantine').reduce((t, x) => t + x.remaining, 0n);
    const available = list.filter((x) => x.status === 'available').reduce((t, x) => t + (x.remaining > x.reserved ? x.remaining - x.reserved : 0n), 0n);
    out.push({
      item_id: r.item_id, code: r.code, name: r.name_ar, warehouse_id: r.warehouse_id, warehouse: r.warehouse,
      received: qtyText(BigInt(r.received)), rolls: qtyText(BigInt(r.rolls)), held: qtyText(held), available: qtyText(available),
      stock: qtyText(BigInt(r.stock)), excess: qtyText(excess), out_of_step: excess > 0n,
      exits: exits.map((e) => ({ event_id: e.event_id, seq: e.seq, kind: e.kind, metres: qtyText(e.metres), untracked: qtyText(e.untracked) })),
      suggested: excess > 0n ? suggestedPicks(list, excess).map((p) => ({ roll_id: p.roll_id, metres: qtyText(p.metres) })) : [],
      list: list.map((x) => ({ id: x.id, barcode: x.barcode, shipment_id: x.shipment_id, status: x.status, original: qtyText(x.original), remaining: qtyText(x.remaining), reserved: qtyText(x.reserved) })),
    });
  }
  return out;
}

// A manager records which rolls the earlier exits actually took (from the picking document), with a reason. It moves no
// stock, value or entry: the company quantity already left; only the rolls catch up. Each repaired metre is booked on
// the oldest exit of that place that took metres from no roll, so the exit then reads as tracked and nothing is left
// to repair twice. It cannot take more than the rolls show beyond the stock, nor more than those exits left untracked,
// nor touch held or reserved rolls. Sent again with the same request key it answers what it did. ?dry_run=1 previews.
export async function reconcileRolls(tx: Tx, c: Ctx, input: { item_id: Id; warehouse_id: Id; picks?: RollPick[]; reason?: string; evidence?: string; request_id?: string }) {
  requireOp(c, 'fabric');
  if (!isManager(c)) fail('مصالحة اللفات لمدير الشركة', 403, { code: 'not_permitted' });
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب المصالحة ومستند الالتقاط', 400, { code: 'field_invalid', field: 'reason' });
  const itemId = whole(input.item_id, 'الصنف'), warehouseId = whole(input.warehouse_id, 'المستودع');
  const requestId = input.request_id ? String(input.request_id) : null;
  if (requestId) {
    const { rows: done } = await tx.query(
      `select e.roll_id, e.metres::text from roll_events e where e.company_id = $1 and (e.request_id = $2 or e.request_id like $2 || ':%') and e.kind = 'reconcile' order by e.id`,
      [c.companyId, requestId]);
    if (done.length) return { item_id: itemId, warehouse_id: warehouseId, replayed: true,
      reconciled: qtyText(done.reduce((t, d) => t + BigInt(d.metres), 0n)), rolls: done.map((d) => ({ roll_id: d.roll_id, metres: qtyText(BigInt(d.metres)) })) };
  }
  const { rows } = await rollState(tx, c, itemId, warehouseId);
  const { rows: [p] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, warehouseId]);
  const before = rows.reduce((t, r) => t + BigInt(r.remaining_length), 0n);
  const stock = p ? BigInt(p.qty) : 0n;
  const excess = before - stock;
  const exits = await untrackedExits(tx, c, itemId, warehouseId);
  const open = exits.reduce((t, e) => t + e.untracked, 0n);
  const held = await reservedOn(tx, c, rows.map((r) => r.id as number));
  const picks = input.picks?.length ? input.picks : suggestedPicks(
    rows.map((r) => ({ id: r.id, status: r.status, remaining: BigInt(r.remaining_length), reserved: held.get(r.id) ?? 0n })), excess > 0n ? excess : 0n)
    .map((x) => ({ roll_id: x.roll_id, metres: qtyText(x.metres) }));
  const total = picks.reduce((t, x) => t + mtr(x.metres, 'طول الجزء'), 0n);
  if (total <= 0n) fail(excess > 0n ? 'اختر اللفات وأطوالها' : 'اللفات مطابقة للمخزون؛ لا شيء يصالح', 409, { code: excess > 0n ? 'field_invalid' : 'nothing_to_do' });
  if (total > excess) fail(`المصالحة ${qtyText(total)} م أكبر من زيادة اللفات على المخزون ${qtyText(excess > 0n ? excess : 0n)} م`, 409, { code: 'insufficient_remaining' });
  if (total > open) fail(`المصالحة ${qtyText(total)} م أكبر من الصرف السابق غير المربوط بلفات في هذا المستودع ${qtyText(open)} م؛ افحص التحويلات قبل المصالحة`, 409, { code: 'insufficient_remaining' });
  // split each pick over the untracked exits, oldest first, so each roll move names the exit it completes
  const taken: { roll_id: number; metres: bigint; event_id: number }[] = [];
  let k = 0;
  for (const pick of picks) {
    let left = mtr(pick.metres, 'طول الجزء');
    while (left > 0n) {
      const exit = exits[k];
      const x = exit.untracked < left ? exit.untracked : left;
      for (const t of await takeRolls(tx, c, { itemId, warehouseId, metres: x, eventId: exit.event_id, reason: 'reconcile', picks: [{ roll_id: pick.roll_id, metres: qtyText(x) }] })) {
        taken.push({ roll_id: t.roll_id, metres: t.metres, event_id: exit.event_id });
      }
      exit.untracked -= x; left -= x;
      if (exit.untracked === 0n) k++;
    }
  }
  const note = `${reason}${input.evidence ? ' — ' + String(input.evidence).trim() : ''}`;
  for (const [i, t] of taken.entries()) {
    await tx.query(`insert into roll_events(company_id, roll_id, kind, metres, from_status, to_status, reason, created_by, request_id) values ($1,$2,'reconcile',$3::bigint,'available','available',$4,$5,$6)`,
      [c.companyId, t.roll_id, t.metres.toString(), note, c.userId, requestId ? (i === 0 ? requestId : `${requestId}:${i}`) : null]);
  }
  await audit(tx, c, 'rolls.reconcile', 'item', itemId, { reason, after: { warehouse_id: warehouseId, picks: taken.map((t) => ({ roll_id: t.roll_id, metres: qtyText(t.metres), exit_event: t.event_id })) } });
  return {
    item_id: itemId, warehouse_id: warehouseId, reconciled: qtyText(total),
    before: { rolls: qtyText(before), stock: qtyText(stock), excess: qtyText(excess) },
    after: { rolls: qtyText(before - total), stock: qtyText(stock), excess: qtyText(excess - total) },
    rolls: taken.map((t) => ({ roll_id: t.roll_id, metres: qtyText(t.metres), exit_event: t.event_id })),
  };
}

// Inspection and quarantine (spec C §12): a held roll keeps its metres and value inside the company; releasing part of
// it splits the roll, the released metres become available (optionally in another warehouse of the branch) and the
// rest stays held. No purchase, no profit, no change to the acquisition average.
export async function releaseRoll(tx: Tx, c: Ctx, input: DocInput & { roll_id: Id; metres?: Decimal; reason?: string; warehouse_id?: Id }) {
  requireOp(c, 'fabric');
  const date = input.date && isDate(input.date) ? input.date : today();
  const requestId = input.request_id ? String(input.request_id) : null;
  if (requestId) {
    const { rows: [done] } = await tx.query(
      `select e.roll_id, coalesce(e.new_roll_id, e.roll_id) as released_roll_id, e.metres::text, r.remaining_length::text as held, r.status, r.warehouse_id
       from roll_events e join rolls r on r.id = e.roll_id where e.company_id = $1 and e.request_id = $2`, [c.companyId, requestId]);
    if (done) {
      if (Number(done.roll_id) !== Number(input.roll_id)) fail('مفتاح العملية مستخدم لإفراج آخر', 409, { code: 'duplicate' });
      return { roll_id: done.roll_id, released_roll_id: done.released_roll_id, released: qtyText(BigInt(done.metres)),
        still_held: qtyText(done.status === 'quarantine' ? BigInt(done.held) : 0n), warehouse_id: done.warehouse_id, replayed: true };
    }
  }
  const roll = await rollOf(tx, c, whole(input.roll_id, 'اللفة'));
  if (roll.status !== 'quarantine') fail('الإفراج عن لفة معزولة للفحص فقط', 409, { code: 'source_not_ready' });
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر نتيجة الفحص أو سبب الإفراج', 400, { code: 'field_invalid', field: 'reason' });
  const held = BigInt(roll.remaining_length);
  const metres = input.metres == null || String(input.metres).trim() === '' ? held : mtr(input.metres, 'أمتار الإفراج');
  if (metres <= 0n || metres > held) fail(`أمتار الإفراج بين 0 و ${qtyText(held)}`, 400, { code: 'field_invalid', field: 'metres' });
  let target = roll.warehouse_id as number;
  if (input.warehouse_id != null && String(input.warehouse_id) !== '' && Number(input.warehouse_id) !== target) {
    const to = await warehouse(tx, c, input.warehouse_id);
    const { rows: [from] } = await tx.query('select branch_id from warehouses where id = $1', [roll.warehouse_id]);
    if (from && to.branch_id !== from.branch_id) fail('الإفراج داخل فرع اللفة؛ النقل بين الفروع بمستند تحويل', 400, { code: 'not_permitted' });
    target = to.id;
  }
  let released = roll.id as number;
  if (metres === held) {
    await tx.query(`update rolls set status = 'available', warehouse_id = $2 where id = $1`, [roll.id, target]);
  } else {
    await tx.query('update rolls set remaining_length = $2::bigint where id = $1', [roll.id, (held - metres).toString()]);
    await tx.query(`insert into roll_moves(company_id, roll_id, document_id, qty, reason) values ($1,$2,null,$3::bigint,'release')`, [c.companyId, roll.id, (-metres).toString()]);
    released = await receiveRoll(tx, c, { itemId: roll.item_id, shipmentId: roll.shipment_id, warehouseId: target, documentId: null, metres,
      supplierNo: roll.supplier_roll_no, energy: roll.energy_group, reason: 'release', barcode: `${roll.barcode}-R${Date.now().toString(36).slice(-4).toUpperCase()}` });
  }
  if (target !== roll.warehouse_id) await relocateMetres(tx, c, { date, itemId: roll.item_id, fromId: roll.warehouse_id, toId: target, metres });
  await tx.query(
    `insert into roll_events(company_id, roll_id, kind, metres, from_status, to_status, new_roll_id, reason, created_by, request_id)
     values ($1,$2,$3,$4::bigint,'quarantine','available',$5,$6,$7,$8)`,
    [c.companyId, roll.id, metres === held ? 'release' : 'split', metres.toString(), released === roll.id ? null : released, reason, c.userId, requestId]);
  await audit(tx, c, 'roll.release', 'roll', roll.id, { reason, after: { metres: qtyText(metres), warehouse_id: target, released_roll: released } });
  return { roll_id: roll.id, released_roll_id: released, released: qtyText(metres), still_held: qtyText(held - metres), warehouse_id: target };
}

// Metres held for inspection in a warehouse cannot be issued, sold or moved: the issue may take only what is released.
async function guardHeld(tx: Tx, c: Ctx, itemId: number, warehouseId: number, metres: bigint, allowed = 0n) {
  const { rows: [h] } = await tx.query(
    `select coalesce(sum(remaining_length), 0)::text as held from rolls where company_id = $1 and item_id = $2 and warehouse_id = $3 and status = 'quarantine'`,
    [c.companyId, itemId, warehouseId]);
  const held = BigInt(h.held);
  // metres sales reservations hold in this warehouse, less the share this exit consumes from its own reservation
  const { rows: [r] } = await tx.query(
    `select coalesce(sum(x.metres - x.used - x.released), 0)::text as held from sales_reservation_rolls x join rolls l on l.id = x.roll_id
     where x.company_id = $1 and l.item_id = $2 and l.warehouse_id = $3`, [c.companyId, itemId, warehouseId]);
  const reserved = BigInt(r.held) - allowed;
  if (held === 0n && reserved <= 0n) return;
  const { rows: [p] } = await tx.query('select qty::text from stock_places where company_id = $1 and item_id = $2 and warehouse_id = $3', [c.companyId, itemId, warehouseId]);
  const free = (p ? BigInt(p.qty) : 0n) - held - (reserved > 0n ? reserved : 0n);
  if (metres > free) {
    if (held > 0n && reserved <= 0n) fail(`المتاح المفرج عنه ${qtyText(free > 0n ? free : 0n)} م فقط؛ ${qtyText(held)} م معزولة للفحص ولا تُصرف قبل الإفراج`, 409, { code: 'insufficient_remaining' });
    fail(`الحر في المستودع ${qtyText(free > 0n ? free : 0n)} م فقط؛ ${qtyText(held)} م معزولة و${qtyText(reserved > 0n ? reserved : 0n)} م محجوزة لعملاء آخرين`, 409, { code: 'insufficient_remaining' });
  }
}

// PUR-X08: three documents, never a silent length edit. Measurement keeps the
// source price, free metres add quantity only, a billable extra posts its own cost.
export async function adjustRoll(tx: Tx, c: Ctx, input: DocInput & {
  roll_id: Id; actual: Decimal; reason: RollReason; extra_price?: Decimal; party_id?: Id;
}) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const roll = await rollOf(tx, c, whole(input.roll_id, 'اللفة'));
  if (roll.status !== 'available' && roll.status !== 'quarantine') fail('تعديل الطول على لفة متاحة أو محجورة');
  const expected = BigInt(roll.remaining_length);
  const actual = mtr(input.actual, 'الطول الفعلي');
  const reason = String(input.reason ?? '') as RollReason;
  if (!['measured', 'free', 'billable'].includes(reason)) fail('سبب تعديل اللفة غير معروف');
  const { rows: [cap] } = roll.shipment_id
    ? await tx.query('select goods_base::text, metres::text from item_caps where shipment_id = $1 and item_id = $2',
      [roll.shipment_id, roll.item_id])
    : { rows: [null] };
  const source = cap && BigInt(cap.metres) > 0n
    ? roundRatio(BigInt(cap.goods_base) * expected, BigInt(cap.metres))
    : expected;
  let result;
  try { result = rollSource({ reason, source, expected, actual, extraPrice: input.extra_price ? amt(input.extra_price, 'سعر الزيادة') : 0n }); }
  catch (e) { return fail((e as Error).message); }
  const qtyDelta = actual - expected;
  const costDelta = result.source - source;
  const before = await lockVal(tx, c, roll.item_id);
  await tx.query('update rolls set remaining_length = $2::bigint, original_length = original_length + $3::bigint where id = $1',
    [roll.id, actual.toString(), qtyDelta.toString()]);
  if (qtyDelta !== 0n) await move(tx, c, roll.item_id, roll.warehouse_id ?? 0, qtyDelta);
  if (qtyDelta !== 0n || costDelta !== 0n) {
    await addEvent(tx, c, {
      itemId: roll.item_id, kind: 'receipt', qty: qtyDelta, cost: costDelta,
      warehouseId: roll.warehouse_id ?? 0, shipmentId: roll.shipment_id,
    });
  }
  const lines = await effectLines(tx, c, roll.item_id, date, before);
  if (costDelta > 0n) {
    if (input.party_id) {
      const supplierId = await party(tx, c, input.party_id);
      lines.push({ account_id: await payables(tx, c, date, supplierId), credit: text(costDelta), party_id: supplierId });
    } else {
      lines.push({ account_id: await role(tx, c, 'clearing', date), credit: text(costDelta) });
    }
  }
  const kind = reason === 'measured' ? 'roll_measured' : reason === 'free' ? 'roll_free' : 'roll_billable';
  const saved = await postJournal(tx, c, {
    kind, date, branchId: await branchOf(tx, c, input.branch_id), partyId: input.party_id ? Number(input.party_id) : null,
    requestId: input.request_id ? String(input.request_id) : null,
    description: reason === 'measured' ? 'قياس لفة بسعر ثابت' : reason === 'free' ? 'زيادة مجانية على لفة' : 'زيادة مفوترة على لفة',
    lines, fingerprint: JSON.stringify({ roll: roll.id, reason, actual: qtyText(actual) }),
  });
  await tx.query(
    `insert into roll_moves(company_id, roll_id, document_id, qty, reason) values ($1,$2,$3,$4::bigint,$5)`,
    [c.companyId, roll.id, saved.id, qtyDelta.toString(), reason]);
  return { ...saved, barcode: roll.barcode, remaining: qtyText(actual), extra: text(result.extra) };
}

export async function listRolls(tx: Tx, c: Ctx, filter: { item_id?: Id; shipment_id?: Id; status?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select r.id, r.barcode, r.supplier_roll_no, r.status, r.energy_group, r.item_id, i.code as item_code, i.name_ar as item_name,
       r.shipment_id, s.number as shipment_number, r.warehouse_id, r.original_length::text, r.remaining_length::text,
       (select coalesce(sum(x.metres - x.used - x.released), 0) from sales_reservation_rolls x where x.roll_id = r.id and x.metres - x.used - x.released > 0)::text as reserved
     from rolls r join items i on i.id = r.item_id left join shipments s on s.id = r.shipment_id
     where r.company_id = $1 and ($2::int is null or r.item_id = $2) and ($3::int is null or r.shipment_id = $3)
       and ($4::text is null or r.status = $4)
     order by r.id desc limit ${cap(200)}`,
    [c.companyId, filter.item_id ? whole(filter.item_id, 'الصنف') : null,
      filter.shipment_id ? whole(filter.shipment_id, 'الشحنة') : null, filter.status?.trim() || null]);
  // three quantities, never mixed: the length received, what the roll still owns, and what may be issued from it now
  // (released and not held for a customer)
  return rows.map((r) => {
    const owned = BigInt(r.remaining_length), reserved = BigInt(r.reserved);
    const free = r.status === 'available' && owned > reserved ? owned - reserved : 0n;
    return { ...r, original_length: qtyText(BigInt(r.original_length)), remaining_length: qtyText(owned), reserved: qtyText(reserved), available_length: qtyText(free) };
  });
}

// Dated estimates: the winner is the latest row whose range covers the posting
// date, shipment-scoped first, then the item. A new row never retargets history
// that already used an actual average.
export async function setCard(tx: Tx, c: Ctx, input: CardInput & { shipment_id?: Id; warehouse_id?: Id; until?: string }) {
  requireOp(c, 'fabric');
  const item = await itemOf(tx, c, input.item_id);
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const estimate = amt(input.estimate, 'التكلفة التقديرية');
  if (estimate <= 0n) fail('التكلفة التقديرية للمتر موجبة');
  if (!String(input.reason ?? '').trim()) fail('سبب التقدير مطلوب');
  const until = dateOr(input.until, null);
  const shipmentId = input.shipment_id ? (await shipment(tx, c, whole(input.shipment_id, 'الشحنة'))).id : null;
  const warehouseId = input.warehouse_id ? (await warehouse(tx, c, input.warehouse_id)).id : null;
  await tx.query(
    `update item_estimates set effective_to = $3::date - 1
     where company_id = $1 and item_id = $2 and effective_to is null
       and shipment_id is not distinct from $4 and warehouse_id is not distinct from $5 and effective_from < $3`,
    [c.companyId, item.id, date, shipmentId, warehouseId]);
  await tx.query(
    `insert into item_estimates(company_id, item_id, shipment_id, warehouse_id, estimate, effective_from, effective_to, reason, created_by)
     values ($1,$2,$3,$4,$5::bigint,$6,$7,$8,$9)`,
    [c.companyId, item.id, shipmentId, warehouseId, estimate.toString(), date, until, String(input.reason).trim(), c.userId]);
  const winner = await estimateOn(tx, c, item.id, date, shipmentId);
  const before = await lockVal(tx, c, item.id);
  await tx.query('update item_valuations set estimate = $3::bigint, version = version + 1 where company_id = $1 and item_id = $2',
    [c.companyId, item.id, winner.toString()]);
  const refreshed = { ...before, estimate: winner };
  const lines = await effectLines(tx, c, item.id, date, refreshed);
  await audit(tx, c, 'fabric.estimate', 'item', item.id, { reason: input.reason, after: { estimate: text(winner) } });
  if (!lines.length) return { item_id: item.id, estimate: text(winner), journal: false };
  return postJournal(tx, c, {
    kind: 'estimate', date, branchId, partyId: null, requestId: null, description: 'تعديل تكلفة تقديرية معلقة', lines,
    fingerprint: JSON.stringify({ card: item.id, estimate: text(winner) }),
  });
}

async function estimateOn(tx: Tx, c: Ctx, itemId: number, date: string, shipmentId: number | null) {
  const { rows: [scoped] } = await tx.query(
    `select estimate::text from item_estimates
     where company_id = $1 and item_id = $2 and shipment_id = $3
       and effective_from <= $4 and (effective_to is null or effective_to >= $4)
     order by effective_from desc limit 1`, [c.companyId, itemId, shipmentId, date]);
  if (scoped) return BigInt(scoped.estimate);
  const { rows: [item] } = await tx.query(
    `select estimate::text from item_estimates
     where company_id = $1 and item_id = $2 and shipment_id is null
       and effective_from <= $3 and (effective_to is null or effective_to >= $3)
     order by effective_from desc limit 1`, [c.companyId, itemId, date]);
  return item ? BigInt(item.estimate) : 0n;
}

// Replay the company average from the events that already exist. Difference
// only, no second quantity, blocked in a closed period by the journal itself.
export async function recalculateCost(tx: Tx, c: Ctx, input: DocInput & { item_id: Id }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const item = await itemOf(tx, c, input.item_id);
  const before = await lockVal(tx, c, item.id);
  const lines = await effectLines(tx, c, item.id, date, before);
  if (!lines.length) return { item_id: item.id, journal: false, quantity: qtyText(before.state.quantity), value: text(before.state.value) };
  const saved = await postJournal(tx, c, {
    kind: 'cost_replay', date, branchId: await branchOf(tx, c, input.branch_id), partyId: null,
    requestId: input.request_id ? String(input.request_id) : null,
    description: 'إعادة احتساب متوسط تكلفة الشركة', lines,
    fingerprint: JSON.stringify({ replay: item.id, version: before.version }),
  });
  const after = await lockVal(tx, c, item.id);
  return { ...saved, quantity: qtyText(after.state.quantity), value: text(after.state.value), average: text(after.state.average) };
}

export async function postAdvance(tx: Tx, c: Ctx, input: AdvanceInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id, input.request_id ? undefined : { branchId });
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const original = amt(input.amount, 'المقدم');
  const base = toBase(original, rate);
  const cash = Number(input.cash_account_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ adv: supplierId, original: text(original), rate: rate.toString() });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  if (requestId) await supplierOpen(tx, c, supplierId, branchId);
  const advAccount = await advances(tx, c, date, supplierId);
  const saved = await postJournal(tx, c, {
    kind: 'supplier_advance', date, branchId, partyId: supplierId, requestId, description: 'دفعة مقدمة لمورد',
    lines: [
      { account_id: advAccount, debit: text(base), party_id: supplierId },
      { account_id: cash, credit: text(base) },
    ], fingerprint, currency, rate,
  });
  await insertLot(tx, c, {
    partyId: supplierId, documentId: saved.id, currency, kind: 'advance',
    original, carrying: base, historical: base, rate, date, accountId: advAccount,
  });
  return saved;
}

export async function applyAdvance(tx: Tx, c: Ctx, input: ApplyAdvanceInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ apply: input.advance_id, invoice: input.payable_id, amount: input.amount });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const amount = amt(input.amount, 'المبلغ المطبق');
  const { rows: [adv] } = await tx.query(`select * from supplier_open where id = $1 and company_id = $2 and kind = 'advance' for update`, [Number(input.advance_id), c.companyId]);
  const { rows: [ap] } = await tx.query(`select * from supplier_open where id = $1 and company_id = $2 and kind = 'payable' for update`, [Number(input.payable_id), c.companyId]);
  if (!adv || !ap) fail('المقدم أو الفاتورة غير موجود');
  if (adv.party_id !== ap.party_id || adv.currency !== ap.currency) fail('المقدم والفاتورة لنفس المورد والعملة');
  const cover = input.cover_net != null && input.recognized_net != null
    ? { net: amt(input.cover_net, 'صافي المقدم'), recognizedNet: amt(input.recognized_net, 'الصافي المعترف'), rate: BigInt(adv.rate) }
    : undefined;
  let applied;
  try {
    applied = applyAdvanceLot(asLot(ap), asLot(adv), amount, cover);
  } catch (e) { fail(e instanceof Error ? e.message : 'تعذر تطبيق المقدم'); }
  const apRemoved = applied.apRemoved;
  const advRemoved = applied.advanceRemoved;
  const reduction = applied.acquisitionAdjustment;
  const taxConv = applied.taxConversion;
  const lines: Line[] = [{ account_id: await payables(tx, c, date, ap.party_id, ap), debit: text(apRemoved), party_id: ap.party_id }];
  lines.push({ account_id: await advances(tx, c, date, adv.party_id, adv), credit: text(advRemoved), party_id: adv.party_id });
  if (taxConv > 0n) lines.push({ account_id: await role(tx, c, 'tax_conversion', date), debit: text(taxConv) });
  if (taxConv < 0n) lines.push({ account_id: await role(tx, c, 'tax_conversion', date), credit: text(-taxConv) });
  const pending: { eventId: number; amount: bigint }[] = [];
  if (reduction !== 0n && ap.shipment_id) {
    const caps = await capsOf(tx, ap.shipment_id);
    const weights = caps.map((cap) => ({ key: String(cap.item_id), weight: BigInt(cap.goods_base) + BigInt(cap.shared_base) }));
    if (!weights.some((w) => w.weight > 0n)) fail('لا توجد تكلفة شحنة يُنزل عليها المقدم');
    const shares = allocate(reduction < 0n ? -reduction : reduction, weights);
    let clearingPart = 0n;
    for (const share of shares) {
      const signed = reduction < 0n ? -share.amount : share.amount;
      const cap = caps.find((row) => String(row.item_id) === share.key)!;
      const taken = BigInt(cap.goods_taken) + BigInt(cap.shared_taken);
      const wait = BigInt(cap.goods_base) + BigInt(cap.shared_base) - taken;
      const stockPart = slice(signed < 0n ? -signed : signed, taken, wait);
      const signedStock = signed < 0n ? -stockPart : stockPart;
      const waitPart = signed - signedStock;
      if (waitPart !== 0n) {
        await tx.query('update item_caps set goods_base = goods_base - $3::bigint where shipment_id = $1 and item_id = $2', [ap.shipment_id, cap.item_id, waitPart.toString()]);
        clearingPart += waitPart;
      }
      if (signedStock !== 0n) {
        await tx.query('update item_caps set goods_base = goods_base - $3::bigint, goods_taken = goods_taken - $3::bigint where shipment_id = $1 and item_id = $2',
          [ap.shipment_id, cap.item_id, signedStock.toString()]);
        const before = await lockVal(tx, c, cap.item_id);
        const { rows: events } = await tx.query(
          `select id, qty::text from stock_events where company_id = $1 and shipment_id = $2 and item_id = $3 and kind = 'receipt'`,
          [c.companyId, ap.shipment_id, cap.item_id]);
        const parts = allocate(signedStock < 0n ? -signedStock : signedStock, events.map((e) => ({ key: String(e.id), weight: BigInt(e.qty) })));
        const extra: { eventId: number; amount: bigint }[] = [];
        for (const part of parts) {
          const amount = signedStock < 0n ? part.amount : -part.amount;
          if (amount !== 0n) extra.push({ eventId: Number(part.key), amount });
        }
        pending.push(...extra);
        lines.push(...await effectLines(tx, c, cap.item_id, date, before, extra));
      }
    }
    if (clearingPart > 0n) lines.push({ account_id: await role(tx, c, 'clearing', date), credit: text(clearingPart) });
    if (clearingPart < 0n) lines.push({ account_id: await role(tx, c, 'clearing', date), debit: text(-clearingPart) });
  }
  const saved = await postJournal(tx, c, {
    kind: 'apply_advance', date, branchId, partyId: ap.party_id, requestId, description: 'تطبيق مقدم تاريخي على فاتورة مورد',
    lines, shipmentId: ap.shipment_id, fingerprint,
  });
  await applyLotDelta(tx, c, ap.id, date, saved.id, { remaining: -amount, carrying: -apRemoved });
  await applyLotDelta(tx, c, adv.id, date, saved.id, { remaining: -amount, carrying: -advRemoved, historical: -advRemoved });
  for (const row of pending) {
    await tx.query('insert into stock_cost_adjustments(company_id, event_id, amount, document_id) values ($1,$2,$3::bigint,$4)',
      [c.companyId, row.eventId, row.amount.toString(), saved.id]);
  }
  return saved;
}

// One supplier payment over several invoices (2026-11-19, the Qoyod «سند صرف» flow): the amount paid is split on the
// invoices given (or, with oldest: true, on the supplier's open invoices oldest due first), one settlement per invoice
// through postPayment, all in this one transaction — every invoice or none. What is left over becomes an advance when
// asked; otherwise it is refused. Same currency only.
export async function payMany(tx: Tx, c: Ctx, input: PaymentInput & { allocations?: { payable_id: Id; amount: Decimal }[]; total?: Decimal; oldest?: boolean; excess?: 'advance' }) {
  requireOp(c, 'fabric');
  const supplierId = await party(tx, c, input.party_id);
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  let plan: { id: number; amount: bigint }[] = [];
  let total = input.total != null && String(input.total).trim() !== '' ? amt(input.total, 'المبلغ المدفوع') : null;
  if (input.oldest) {
    if (total == null || total <= 0n) fail('أدخل المبلغ المدفوع', 400, { field: 'total' });
    const { rows: open } = await tx.query(
      `select o.id, o.remaining_original::text as left from supplier_open o left join pur_documents d on d.id = o.document_id
       where o.company_id = $1 and o.party_id = $2 and o.kind = 'payable' and o.currency = $3 and o.remaining_original > 0
       order by d.date nulls last, o.id`, [c.companyId, supplierId, currency]);
    let left = total;
    for (const o of open) { if (left <= 0n) break; const x = BigInt(o.left) < left ? BigInt(o.left) : left; plan.push({ id: o.id, amount: x }); left -= x; }
  } else {
    plan = (input.allocations ?? []).filter((a) => String(a.amount ?? '').trim() !== '' && Number(a.amount) > 0).map((a) => ({ id: Number(a.payable_id), amount: amt(a.amount, 'مبلغ السداد') }));
    if (total == null) total = plan.reduce((s, a) => s + a.amount, 0n);
  }
  const allocated = plan.reduce((s, a) => s + a.amount, 0n);
  if (!plan.length && !(input.excess === 'advance' && total && total > 0n)) fail('حدد الفواتير ومبالغها أو المبلغ المدفوع', 400, { field: 'allocations' });
  if (allocated > total!) fail('مجموع التخصيص أكبر من المبلغ المدفوع', 400, { field: 'allocations' });
  const extra = total! - allocated;
  if (extra > 0n && input.excess !== 'advance') fail(`يبقى ${text(extra)} ${currency} بلا فاتورة؛ احفظه دفعة مقدمة أو خفّض المبلغ`, 400, { field: 'total', code: 'business_rule' });
  const ref = String(input.external_ref ?? '').trim() || undefined;
  const req = input.request_id ? String(input.request_id) : null;
  const payments: any[] = [];
  for (const [i, a] of plan.entries()) {
    payments.push(await postPayment(tx, c, { ...input, payable_id: a.id, amount: text(a.amount), external_ref: i === 0 ? ref : ref ? `${ref} (${i + 1})` : undefined,
      request_id: req ? `${req}:${i}` : undefined } as PaymentInput));
  }
  let advance: any = null;
  if (extra > 0n) advance = await postAdvance(tx, c, { ...input, amount: text(extra), external_ref: ref ? `${ref} (مقدم)` : undefined, request_id: req ? `${req}:adv` : undefined } as any);
  return { payments, advance, allocated: text(allocated), extra: text(extra), number: payments[0]?.number ?? advance?.number ?? null };
}

export async function postPayment(tx: Tx, c: Ctx, input: PaymentInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ pay: input.payable_id, amount: input.amount, rate: rate.toString(), cash: input.cash_account_id, discount: input.discount ?? null });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const amount = amt(input.amount, 'السداد');
  if (amount <= 0n) fail('مبلغ السداد موجب', 400, { field: 'amount' });
  const discount = input.discount == null || String(input.discount).trim() === '' ? 0n : amt(input.discount, 'خصم السداد');
  let discountNote: any = null;
  if (discount > 0n) {
    const reason = String(input.discount_reason ?? '').trim();
    if (!reason) fail('اذكر أساس خصم السداد (شرط الاتفاق أو مستند المورد)', 400, { field: 'discount_reason', code: 'field_invalid' });
    // the early-payment discount is the supplier's credit note on that invoice: its document number is evidence
    const noteRef = String(input.discount_reference ?? '').trim();
    if (!noteRef) fail('أدخل رقم إشعار الخصم الصادر من المورد؛ خصم السداد إشعار دائن مرتبط بالفاتورة', 400, { field: 'discount_reference', code: 'field_invalid' });
    const { rows: [lot0] } = await tx.query(`select * from supplier_open where id = $1 and company_id = $2 and party_id = $3 and kind = 'payable'`, [Number(input.payable_id), c.companyId, supplierId]);
    if (!lot0?.document_id) fail('خصم السداد على فاتورة محددة فقط');
    if (discount + amount > BigInt(lot0.remaining_original)) fail('الخصم والسداد معًا يتجاوزان المتبقي على الفاتورة', 400, { field: 'discount' });
    const { rows: [inv] } = await tx.query('select coalesce(sum(original_net - original_discount),0)::text as net, coalesce(sum(original_tax),0)::text as tax from purchasing_document_lines where document_id = $1', [lot0.document_id]);
    const total = BigInt(inv.net) + BigInt(inv.tax);
    const vat = total > 0n ? roundRatio(discount * BigInt(inv.tax), total) : 0n;
    discountNote = await postSupplierNote(tx, c, { date, branch_id: branchId!, party_id: supplierId, kind: 'credit', amount: text(discount - vat), vat: text(vat),
      currency, rate: input.rate, source_document_id: lot0.document_id, scope: 'price', description: `خصم سداد — ${reason}`, external_ref: noteRef,
      request_id: requestId ? `${requestId}:discount` : undefined } as NoteInput);
  }
  const { rows: [ap] } = await tx.query(`select * from supplier_open where id = $1 and company_id = $2 and party_id = $3 and kind = 'payable' for update`,
    [Number(input.payable_id), c.companyId, supplierId]);
  if (!ap || ap.currency !== currency) fail('ذمة المورد غير موجودة بهذه العملة');
  if (amount > BigInt(ap.remaining_original)) fail(`المبلغ يتجاوز المتبقي على الفاتورة (${text(BigInt(ap.remaining_original))} ${currency}); الزيادة تُسجل دفعة مقدمة بمستندها`, 400, { field: 'amount' });
  const cashId = Number(input.cash_account_id);
  const { payment: cashChoices } = await vatAccounts(tx, c);
  if (!cashChoices.some((a) => a.id === cashId)) fail('اختر حساب بنك أو صندوق حركة نشطًا', 400, { field: 'cash_account_id' });
  const ref = String(input.external_ref ?? '').trim() || null;
  if (ref) {
    const { rows: dup } = await tx.query(
      `select number from pur_documents where company_id = $1 and kind = 'payment' and external_ref is not null and party_id = $2
         and lower(normalize(regexp_replace(external_ref, '\\s+', '', 'g'), NFKC)) = lower(normalize(regexp_replace($3, '\\s+', '', 'g'), NFKC))`,
      [c.companyId, supplierId, ref]);
    if (dup.length) fail(`مستند الدفع ${ref} مسجل سابقًا (سداد ${dup[0].number})؛ لا يُسجل مرة ثانية من شاشة أخرى`, 409, { field: 'external_ref' });
  }
  const { rows: [bank] } = await tx.query('select * from cash_positions where company_id = $1 and account_id = $2 for update', [c.companyId, cashId]);
  let settled;
  try {
    settled = settlePayable(asLot(ap), amount, rate, bank ? {
      original: BigInt(bank.original), remainingOriginal: BigInt(bank.original),
      carrying: BigInt(bank.carrying), historical: BigInt(bank.carrying),
    } : undefined);
  } catch (e) { fail(e instanceof Error ? e.message : 'تعذر السداد'); }
  const removed = settled.apRemoved;
  const cashBase = settled.cash;
  const fx = settled.fx;
  if (bank) {
    if (bank.currency !== currency) fail('عملة البنك تختلف عن عملة السداد');
    await tx.query('update cash_positions set original = original - $2::bigint, carrying = carrying - $3::bigint where company_id = $1 and account_id = $4',
      [c.companyId, amount.toString(), cashBase.toString(), cashId]);
  }
  const lines: Line[] = [
    { account_id: await payables(tx, c, date, supplierId, ap), debit: text(removed), party_id: supplierId },
    { account_id: cashId, credit: text(cashBase) },
  ];
  const gain = await role(tx, c, 'fx_gain', date);
  const loss = await role(tx, c, 'fx_loss', date);
  if (bank) {
    if (fx > 0n) lines.push({ account_id: gain, credit: text(fx) });
    if (fx < 0n) lines.push({ account_id: loss, debit: text(-fx) });
  } else {
    lines.push(...fxLines(gain, loss, fx));
  }
  const saved = await postJournal(tx, c, {
    kind: 'payment', date, branchId, partyId: supplierId, requestId, description: 'سداد مورد', lines, fingerprint, currency, rate, external: ref,
  });
  await applyLotDelta(tx, c, ap.id, date, saved.id, { remaining: -amount, carrying: -removed });
  return discountNote ? { ...saved, discount_note: { id: discountNote.id, number: discountNote.number, vat: discountNote.vat } } : saved;
}

export async function fundForeignBank(tx: Tx, c: Ctx, input: FundBankInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const currency = String(input.currency).toUpperCase();
  const rate = rateOf(input.rate, currency);
  const original = amt(input.amount, 'مبلغ البنك');
  const base = toBase(original, rate);
  const saved = await postJournal(tx, c, {
    kind: 'fund_bank', date, branchId, partyId: null, requestId: input.request_id ? String(input.request_id) : null,
    description: 'تمويل بنك أجنبي', fingerprint: JSON.stringify({ fund: input.account_id, amount: input.amount, rate: input.rate }),
    lines: [{ account_id: Number(input.account_id), debit: text(base) }, { account_id: Number(input.sar_account_id), credit: text(base) }],
    currency, rate,
  });
  await tx.query(
    `insert into cash_positions(company_id, account_id, currency, original, carrying) values ($1,$2,$3,$4::bigint,$5::bigint)
     on conflict (company_id, account_id) do update set original = cash_positions.original + excluded.original, carrying = cash_positions.carrying + excluded.carrying`,
    [c.companyId, Number(input.account_id), currency, original.toString(), base.toString()]);
  return saved;
}

// Currencies that hold an open balance to revalue, whether or not the currency is defined in settings.
export async function revaluationCurrencies(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select currency, count(*)::int as balances from (
       select currency from supplier_open where company_id = $1 and currency <> 'SAR' and kind in ('payable','credit') and remaining_original > 0
       union all select currency from grni_lines where company_id = $1 and currency <> 'SAR' and original_open > 0
       union all select currency from sal_open where company_id = $1 and currency <> 'SAR' and kind = 'ar' and remaining_original > 0) x
     group by currency order by currency`, [c.companyId]);
  return rows;
}

export async function revalueCurrency(tx: Tx, c: Ctx, input: RevalueInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const currency = String(input.currency).toUpperCase();
  const rate = rateOf(input.rate, currency);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ fx: currency, rate: rate.toString(), date });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  if (currency === 'SAR') fail('اختر عملة أجنبية؛ الريال لا يُعاد تقييمه', 400, { code: 'field_invalid', field: 'currency' });
  const lines: Line[] = [];
  // each open balance with its book value before and after, for the preview table
  const rows: { side: string; party: string | null; reference: string | null; original: string; before: string; after: string; diff: string }[] = [];
  const shown = (side: string, row: any, original: bigint, before: bigint, after: bigint) =>
    rows.push({ side, party: row.party_name ?? null, reference: row.reference ?? null, original: text(original), before: text(before), after: text(after), diff: text(after - before) });
  const { rows: opens } = await tx.query(
    `select o.*, p.name as party_name, d.number as reference from supplier_open o left join parties p on p.id = o.party_id left join pur_documents d on d.id = o.document_id
     where o.company_id = $1 and o.currency = $2 and o.kind in ('payable','credit') and o.remaining_original > 0 order by o.id for update of o`,
    [c.companyId, currency]);
  for (const row of opens) {
    const next = toBase(BigInt(row.remaining_original), rate);
    const diff = next - BigInt(row.carrying_base);
    shown(row.kind === 'payable' ? 'supplier' : 'supplier_credit', row, BigInt(row.remaining_original), BigInt(row.carrying_base), next);
    if (diff === 0n) continue;
    const loss = row.kind === 'payable' ? diff > 0n : diff < 0n;
    lines.push({ account_id: await role(tx, c, loss ? 'fx_loss' : 'fx_gain', date), ...(loss ? { debit: text(diff > 0n ? diff : -diff) } : { credit: text(diff > 0n ? diff : -diff) }) });
    const pay = await payables(tx, c, date, row.party_id, row);
    if (row.kind === 'payable') lines.push({ account_id: pay, ...(diff > 0n ? { credit: text(diff) } : { debit: text(-diff) }), party_id: row.party_id });
    else lines.push({ account_id: pay, ...(diff > 0n ? { debit: text(diff) } : { credit: text(-diff) }), party_id: row.party_id });
    await tx.query('update supplier_open set carrying_base = $2::bigint, rate = $3::bigint where id = $1', [row.id, next.toString(), rate.toString()]);
    await tx.query(
      `insert into lot_ledger(company_id, lot_id, document_id, date, carrying_delta) values ($1,$2,null,$3,$4::bigint)`,
      [c.companyId, row.id, date, diff.toString()]);
  }
  const { rows: grni } = await tx.query(
    `select * from grni_lines where company_id = $1 and currency = $2 and original_open > 0 order by id for update`, [c.companyId, currency]);
  for (const row of grni) {
    const next = toBase(BigInt(row.original_open), rate);
    const diff = next - BigInt(row.carrying_open);
    shown('grni', row, BigInt(row.original_open), BigInt(row.carrying_open), next);
    if (diff === 0n) continue;
    lines.push({ account_id: await role(tx, c, diff > 0n ? 'fx_loss' : 'fx_gain', date), ...(diff > 0n ? { debit: text(diff) } : { credit: text(-diff) }) });
    lines.push({ account_id: await role(tx, c, 'grni', date), ...(diff > 0n ? { credit: text(diff) } : { debit: text(-diff) }) });
    await tx.query('update grni_lines set carrying_open = $2::bigint, rate = $3::bigint where id = $1', [row.id, next.toString(), rate.toString()]);
  }
  // customer receivables in the currency (A02): a receivable worth more in SAR is a gain, worth less a loss; the next
  // receipt then releases its share of the revalued book value
  const { rows: ars } = await tx.query(
    `select o.*, p.name as party_name, d.number::text as reference from sal_open o left join parties p on p.id = o.party_id left join sal_documents d on d.id = o.document_id
     where o.company_id = $1 and o.currency = $2 and o.kind = 'ar' and o.remaining_original > 0 order by o.id for update of o`,
    [c.companyId, currency]);
  for (const row of ars) {
    const next = toBase(BigInt(row.remaining_original), rate);
    const diff = next - BigInt(row.remaining_base);
    shown('customer', row, BigInt(row.remaining_original), BigInt(row.remaining_base), next);
    if (diff === 0n) continue;
    const customers = await partyControl(tx, c, row.party_id, row.account_id);
    lines.push({ account_id: customers, ...(diff > 0n ? { debit: text(diff) } : { credit: text(-diff) }), party_id: row.party_id });
    lines.push({ account_id: await role(tx, c, diff > 0n ? 'fx_gain' : 'fx_loss', date), ...(diff > 0n ? { credit: text(diff) } : { debit: text(-diff) }) });
    await tx.query('update sal_open set remaining_base = $2::bigint, rate = $3::bigint where id = $1', [row.id, next.toString(), rate.toString()]);
  }
  if (!lines.length) return { unchanged: true, currency, rate: input.rate, rows };
  const saved = await postJournal(tx, c, { kind: 'revalue', date, branchId, partyId: null, requestId, description: `إعادة تقييم الأرصدة بعملة ${currency}`, lines, fingerprint, currency, rate });
  return { ...saved, rows };
}

// What a shipment still needs before it can close (file 04 §9), each with its reason. Read only.
export async function closeChecklist(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [ship] } = await tx.query('select * from shipments where id = $1 and company_id = $2', [id, c.companyId]);
  if (!ship) fail('الشحنة غير موجودة');
  const caps = await capsOf(tx, ship.id);
  const items: { key: string; ok: boolean; label: string; detail?: string }[] = [];
  const allocationOk = await allocationReady(tx, c, ship.id);
  items.push({ key: 'allocation', ok: allocationOk, label: 'توزيع التكاليف المشتركة معتمد على المصادر الحالية' });
  const { rows: grni } = await tx.query('select coalesce(sum(historical_open),0)::text as open from grni_lines where shipment_id = $1', [ship.id]);
  items.push({ key: 'grni', ok: BigInt(grni[0].open) === 0n, label: 'لا يبقى مستلم غير مفوتر بلا مطابقة', detail: text(BigInt(grni[0].open)) });
  const short = caps.filter((k) => (BigInt(k.metres) > 0n && BigInt(k.metres) !== BigInt(k.taken_metres)) || (BigInt(k.rolls) > 0n && BigInt(k.rolls) !== BigInt(k.taken_rolls)));
  if (FEATURES.receivedCheck) items.push({ key: 'quantity', ok: short.length === 0, label: 'استُلمت كمية كل صنف مفوتر أو سُوّي نقصها', detail: short.map((k) => `${k.item_id}: ${qtyText(BigInt(k.taken_metres))}/${qtyText(BigInt(k.metres))}`).join('، ') });
  const left = caps.reduce((s2, k) => s2 + BigInt(k.goods_base) + BigInt(k.shared_base) - BigInt(k.goods_taken) - BigInt(k.shared_taken), 0n);
  items.push({ key: 'clearing', ok: left === 0n, label: 'رصيد وسيط الشحنة (11701) صفر', detail: text(left) });
  const { rows: openOrders } = await tx.query(
    `select o.reference from purchase_order_shipments x join purchase_orders o on o.id = x.order_id where x.shipment_id = $1 and o.state = 'approved'`, [ship.id]);
  return { shipment_id: ship.id, closed: ship.closed, ready: items.every((i) => i.ok), items, orders: openOrders.map((o) => o.reference) };
}

export async function closeShipment(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const ship = await shipment(tx, c, id);
  if (!(await allocationReady(tx, c, ship.id))) fail('اعتمد توزيع التكاليف المشتركة الحالي قبل الإقفال');
  const caps = await capsOf(tx, ship.id);
  for (const cap of caps) {
    if (FEATURES.receivedCheck && BigInt(cap.metres) > 0n && BigInt(cap.metres) !== BigInt(cap.taken_metres)) fail('بقيت كمية على الشحنة');
    if (FEATURES.receivedCheck && BigInt(cap.rolls) > 0n && BigInt(cap.rolls) !== BigInt(cap.taken_rolls)) fail('بقيت كمية على الشحنة');
    if (BigInt(cap.goods_base) + BigInt(cap.shared_base) !== BigInt(cap.goods_taken) + BigInt(cap.shared_taken)) fail('بقيت تكلفة غير مستلمة على الشحنة');
  }
  const { rows: grni } = await tx.query('select 1 from grni_lines where shipment_id = $1 and historical_open > 0', [ship.id]);
  if (grni.length) fail('بقيت بضاعة مستلمة غير مفوترة');
  await tx.query('update shipments set closed = true where id = $1', [ship.id]);
  await tx.query(`insert into shipment_events(company_id, shipment_id, action, created_by) values ($1,$2,'close',$3)`, [c.companyId, ship.id, c.userId]);
  return { id: ship.id, closed: true };
}

// Reopening needs a reason and posts nothing; the shipment takes documents again until it is closed once more.
export async function reopenShipment(tx: Tx, c: Ctx, id: number, input: { reason?: string }) {
  requireOp(c, 'fabric');
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب إعادة فتح الشحنة', 400, { field: 'reason' });
  const { rows: [s] } = await tx.query('select closed from shipments where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!s) fail('الشحنة غير موجودة');
  if (!s.closed) fail('الشحنة مفتوحة');
  await tx.query('update shipments set closed = false where id = $1', [id]);
  await tx.query(`insert into shipment_events(company_id, shipment_id, action, reason, created_by) values ($1,$2,'reopen',$3,$4)`, [c.companyId, id, reason, c.userId]);
  await audit(tx, c, 'shipment.reopen', 'shipment', id, { reason });
  return { id, closed: false };
}

export async function snapshot(tx: Tx, c: Ctx, itemId: number) {
  requireOp(c, 'fabric');
  const saved = await lockVal(tx, c, itemId);
  const places = await placesOf(tx, c, itemId);
  const values = spread(saved.state.value, places);
  const { rows: rolls } = await tx.query(
    `select id, barcode, original_length::text, remaining_length::text, warehouse_id, status from rolls where company_id = $1 and item_id = $2 order by id`,
    [c.companyId, itemId]);
  return {
    quantity: qtyText(saved.state.quantity), value: text(saved.state.value), average: text(saved.state.average),
    pending_qty: qtyText(saved.state.pendingQty), pending_value: text(saved.state.pendingValue),
    cogs: text(saved.cogs), loss: text(saved.loss), rounding: text(saved.rounding), variance: text(saved.variance),
    allowance: text(saved.allowance),
    places: places.map((p) => ({ warehouse_id: p.warehouse_id, qty: qtyText(p.qty), value: text(values.get(p.warehouse_id) ?? 0n) })),
    rolls: rolls.map((r) => ({ ...r, original_length: qtyText(BigInt(r.original_length)), remaining_length: qtyText(BigInt(r.remaining_length)) })),
  };
}

export async function listShipments(tx: Tx, c: Ctx, q: { q?: string; status?: string; party_id?: string | number } = {}) {
  requireOp(c, 'fabric');
  const args: unknown[] = [c.companyId];
  const where = ['s.company_id = $1'];
  if (q.status === 'open') where.push('not s.closed');
  if (q.status === 'closed') where.push('s.closed');
  if (q.q?.trim()) {
    args.push(`%${q.q.trim()}%`);
    const n = args.length;
    where.push(`(s.name ilike $${n} or s.number::text = $${n + 1} or p.name ilike $${n} or exists (select 1 from purchase_order_shipments x join purchase_orders o on o.id = x.order_id where x.shipment_id = s.id and o.reference ilike $${n}))`);
    args.push(q.q.trim());
  }
  if (q.party_id) {
    args.push(Number(q.party_id));
    where.push(`(s.supplier_id = $${args.length} or exists (select 1 from pur_documents d where d.shipment_id = s.id and d.party_id = $${args.length})
      or exists (select 1 from purchase_order_shipments x join purchase_orders o on o.id = x.order_id where x.shipment_id = s.id and o.party_id = $${args.length}))`);
  }
  const { rows } = await tx.query(
    `select s.id, s.number, s.name, s.date, s.ownership, s.logistics_status, s.cost_status, s.closed,
       s.supplier_id, p.name as supplier_name, s.branch_id, s.carrier, s.tracking_no, s.bill_of_lading,
       s.from_place, s.to_place, s.etd, s.eta, s.arrived_on, s.notes,
       (select count(*)::int from pur_documents d where d.shipment_id = s.id) as document_count,
       (select coalesce(sum(goods_base + shared_base), 0)::text from item_caps k where k.shipment_id = s.id) as cost_base,
       (select coalesce(sum(goods_taken + shared_taken), 0)::text from item_caps k where k.shipment_id = s.id) as cost_taken,
       -- the received cost still standing in the shipment's own rolls, by their metres (B18); the rest left by sale or return
       (select coalesce(sum(round((k.goods_taken + k.shared_taken)::numeric * r.remaining / nullif(r.received, 0))), 0)::bigint::text
          from item_caps k join (select item_id, sum(original_length) as received, sum(remaining_length) as remaining from rolls where shipment_id = s.id group by item_id) r
          on r.item_id = k.item_id where k.shipment_id = s.id) as cost_standing,
       (select coalesce(json_agg(json_build_object('id', o.id, 'reference', o.reference) order by o.id), '[]') from purchase_order_shipments x
          join purchase_orders o on o.id = x.order_id where x.shipment_id = s.id) as orders,
       (select coalesce(json_agg(distinct pp.name), '[]') from pur_documents d join parties pp on pp.id = d.party_id where d.shipment_id = s.id) as suppliers
     from shipments s left join parties p on p.id = s.supplier_id
     where ${where.join(' and ')} order by s.id desc limit ${cap(200)}`, args);
  return rows.map((r) => ({
    ...r,
    cost_base: text(BigInt(r.cost_base)), cost_taken: text(BigInt(r.cost_taken)),
    cost_standing: text(BigInt(r.cost_standing)), cost_left: text(BigInt(r.cost_taken) - BigInt(r.cost_standing)),
    receipt_status: BigInt(r.cost_base) === 0n ? 'none' : BigInt(r.cost_base) === BigInt(r.cost_taken) ? 'matched' : 'partial',
  }));
}

export async function listPurchasing(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.currency, d.state, d.reversed_by, d.reverses,
       e.number as entry_number, s.number as shipment_number
     from pur_documents d left join journal_entries e on e.id = d.entry_id left join shipments s on s.id = d.shipment_id
     where d.company_id = $1 order by d.id desc limit ${cap(40)}`, [c.companyId]);
  return rows;
}

// The whole document as it was issued: its lines, where each line landed, and
// the tax it carried. Reading this never recomputes anything.
export async function readDocument(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [doc] } = await tx.query(
    `select d.*, e.number as entry_number, s.number as shipment_number, p.name as party_name, o.reference as order_reference
     from pur_documents d left join journal_entries e on e.id = d.entry_id
     left join shipments s on s.id = d.shipment_id left join parties p on p.id = d.party_id
     left join purchase_orders o on o.id = d.order_id
     where d.id = $1 and d.company_id = $2`, [id, c.companyId]);
  if (!doc) fail('المستند غير موجود');
  const { rows: lines } = await tx.query(
    `select l.*, i.code as item_code, i.name_ar as item_name from purchasing_document_lines l
     left join items i on i.id = l.item_id where l.document_id = $1 order by l.line_no`, [id]);
  const { rows: splits } = await tx.query(
    `select a.*, s.number as shipment_number from purchase_line_shipment_allocations a
     left join shipments s on s.id = a.shipment_id
     where a.line_id = any($1::int[]) order by a.id`, [lines.map((l) => l.id)]);
  const { rows: taxes } = await tx.query('select * from document_tax_components where document_id = $1 order by id', [id]);
  // where this document's later cost difference went, from the entries actually posted beside it (not the planning
  // bucket): stock, cost of goods sold, and what stays on clearing for metres not received
  const { rows: [docRow] } = await tx.query('select kind, number from pur_documents where id = $1 and company_id = $2', [id, c.companyId]);
  const fateRefs = docRow ? [`late:${docRow.kind}:${docRow.number}`, ...(docRow.kind === 'invoice' ? [`late:${docRow.number}`] : []),
    ...(docRow.kind === 'reallocation' ? [`reallocation:${docRow.number}`] : []), ...(['supplier_credit_note', 'supplier_debit_note'].includes(docRow.kind) ? [`note:${docRow.number}`] : [])] : [];
  const [invAcc, cogsAcc, clrAcc] = [await role(tx, c, 'inventory', today()), await role(tx, c, 'cogs', today()), await role(tx, c, 'clearing', today())];
  const { rows: fate } = await tx.query(
    `select coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $3), 0)::numeric(20,2)::text as inv,
       coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $4), 0)::numeric(20,2)::text as cogs,
       coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $5), 0)::numeric(20,2)::text as clr
     from journal_entries e join journal_lines jl on jl.entry_id = e.id where e.company_id = $1 and e.reference = any($2::text[])`,
    [c.companyId, fateRefs, invAcc, cogsAcc, clrAcc]);
  const buckets = fate[0] && (Number(fate[0].inv) !== 0 || Number(fate[0].cogs) !== 0)
    ? [{ id: 1, bucket: 'stock', amount: fate[0].inv }, { id: 2, bucket: 'cogs', amount: fate[0].cogs }, { id: 3, bucket: 'clearing', amount: (-Number(fate[0].clr)).toFixed(2) }] : [];
  const cash = (v: unknown) => text(BigInt(v as string));
  const { rows: [lot] } = await tx.query('select remaining_original::text as r from supplier_open where document_id = $1 order by id limit 1', [id]);
  return {
    remaining: lot ? text(BigInt(lot.r)) : null,
    ...doc, payload: undefined,
    note: ['supplier_credit_note', 'supplier_debit_note'].includes(doc.kind) ? await noteOrigin(tx, c, doc) : null,
    lines: lines.map((l) => ({
      ...l,
      original_net: cash(l.original_net), original_discount: cash(l.original_discount), original_tax: cash(l.original_tax),
      net_base: cash(l.net_base), discount_base: cash(l.discount_base), tax_base: cash(l.tax_base),
      metres: qtyText(BigInt(l.metres)),
      shipments: splits.filter((s) => s.line_id === l.id).map((s) => ({
        ...s, base_amount: cash(s.base_amount), metres: qtyText(BigInt(s.metres)),
      })),
    })),
    taxes: taxes.map((t) => ({
      ...t, original_amount: cash(t.original_amount), amount_base: cash(t.amount_base),
      taxable_base: cash(t.taxable_base), recoverable_base: cash(t.recoverable_base),
      conversion_difference: cash(t.conversion_difference),
    })),
    buckets,
  };
}

// A supplier note traced to what it corrects (R05): its source invoice and that invoice's lines, the component each
// item's part corrects (goods, direct or shared cost, read from the source line), and the amounts its entry posted.
async function noteOrigin(tx: Tx, c: Ctx, doc: any) {
  const { rows: [n] } = await tx.query(
    `select n.kind, n.scope, n.price_only, n.metres::text, s.id as source_id, s.number as source_number, s.external_ref as source_ref, s.date as source_date,
       s.currency as source_currency, s.fx_rate::text as source_rate, r.id as return_id, r.number as return_number
     from supplier_notes n left join pur_documents s on s.id = n.source_document_id left join pur_documents r on r.id = n.return_document_id
     where n.document_id = $1 and n.company_id = $2`, [doc.id, c.companyId]);
  if (!n) return null;
  const { rows: srcLines } = n.source_id ? await tx.query(
    `select l.line_no, l.kind, l.item_id, i.code, i.name_ar, l.metres::text, l.net_base::text, l.tax_base::text from purchasing_document_lines l
     left join items i on i.id = l.item_id where l.document_id = $1 order by l.line_no`, [n.source_id]) : { rows: [] as any[] };
  const { rows: mine } = await tx.query(
    `select s.id, s.shipment_id, s.item_id, i.code, i.name_ar from shipment_sources s left join items i on i.id = s.item_id where s.document_id = $1 order by s.id`, [doc.id]);
  const items = [];
  for (const shipmentId of [...new Set(mine.map((r) => r.shipment_id as number))]) {
    const classes = await sourceClasses(tx, shipmentId);
    for (const r of mine.filter((x) => x.shipment_id === shipmentId)) {
      const k = classes.get(r.id)!;
      items.push({ shipment_id: shipmentId, item_id: r.item_id, code: r.code, name: r.name_ar, goods: text(k.goods), direct: text(k.direct), shared: text(k.shared),
        component: k.goods !== 0n && k.direct === 0n && k.shared === 0n ? 'goods' : k.direct !== 0n && k.goods === 0n && k.shared === 0n ? 'direct' : k.shared !== 0n && k.goods === 0n && k.direct === 0n ? 'shared' : 'mixed' });
    }
  }
  // the entry the note posted: its own, or the one beside it under «note:<number>» for a price note
  const { rows: [entry] } = await tx.query(
    `select e.id, e.number, e.description from journal_entries e where e.company_id = $1 and (e.id = $2 or e.reference = $3) order by e.id limit 1`,
    [c.companyId, doc.entry_id, `note:${doc.number}`]);
  let supplier = 0n, vat = 0n;
  if (entry) {
    const vatAcc = await role(tx, c, 'input_vat', day(doc.date));
    const { rows: el } = await tx.query('select account_id, party_id, debit::text, credit::text from journal_lines where entry_id = $1', [entry.id]);
    for (const l of el) {
      const signed = money(String(l.debit ?? '0')) - money(String(l.credit ?? '0'));
      if (l.party_id === doc.party_id) supplier += signed;
      else if (l.account_id === vatAcc) vat += signed;
    }
  }
  let net: string | null = null;
  try { const f = JSON.parse(String(doc.payload?.fingerprint ?? '{}')); net = f.amount != null ? String(f.amount) : null; } catch { /* older documents keep no fingerprint */ }
  return {
    kind: n.kind, scope: n.scope, price_only: n.price_only, metres: qtyText(BigInt(n.metres)),
    source: n.source_id ? { id: n.source_id, number: n.source_number, external_ref: n.source_ref, date: day(n.source_date), currency: n.source_currency } : null,
    return_document: n.return_id ? { id: n.return_id, number: n.return_number } : null,
    source_lines: srcLines.map((l) => ({ line_no: l.line_no, kind: l.kind, item_id: l.item_id, code: l.code, name: l.name_ar, metres: qtyText(BigInt(l.metres)), net: text(BigInt(l.net_base)), tax: text(BigInt(l.tax_base)) })),
    items, net, supplier_total: text(supplier < 0n ? -supplier : supplier), deductible_vat: text(vat < 0n ? -vat : vat),
    entry_number: entry?.number ?? null, reason: entry?.description ?? null,
  };
}

export type DraftInput = {
  id?: Id; kind?: string; date?: string; branch_id?: Id; party_id?: Id; shipment_id?: Id;
  external_ref?: string; currency?: string; rate?: RateText; body: Record<string, unknown>;
};

// A draft is a saved intention. It never reaches the journal, so it may be
// rewritten freely; posting turns it into a document that can no longer change.
export async function saveDraft(tx: Tx, c: Ctx, input: DraftInput) {
  requireOp(c, 'fabric');
  const current = input.id ? await draftRow(tx, c, whole(input.id, 'المسودة')) : null;
  if (current?.state === 'approved') fail('المسودة معتمدة — ارفع الاعتماد قبل التعديل');
  const kind = String(input.kind ?? 'invoice');
  const date = dated(input);
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const branchId = await branchOf(tx, c, input.branch_id);
  const partyId = input.party_id ? await party(tx, c, input.party_id) : null;
  const shipmentId = input.shipment_id ? (await shipment(tx, c, whole(input.shipment_id, 'الشحنة'))).id : null;
  const body = JSON.stringify(input.body ?? {});
  if (current) {
    const { rows: [row] } = await tx.query(
      `update pur_drafts set date = $3, branch_id = $4, party_id = $5, shipment_id = $6, external_ref = $7,
         currency = $8, fx_rate = $9::bigint, body = $10, updated_by = $11, updated_at = now()
       where id = $1 and company_id = $2 returning *`,
      [current.id, c.companyId, date, branchId, partyId, shipmentId, input.external_ref?.trim() || null,
        currency, rate.toString(), body, c.userId]);
    return row;
  }
  const { rows: [row] } = await tx.query(
    `insert into pur_drafts(company_id, kind, date, branch_id, party_id, shipment_id, external_ref, currency, fx_rate, body, created_by, updated_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10,$11,$11) returning *`,
    [c.companyId, kind, date, branchId, partyId, shipmentId, input.external_ref?.trim() || null,
      currency, rate.toString(), body, c.userId]);
  return row;
}

async function draftRow(tx: Tx, c: Ctx, id: number) {
  const { rows: [row] } = await tx.query('select * from pur_drafts where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!row) fail('المسودة غير موجودة');
  if (row.posted_document_id) fail('المسودة مرحّلة بالفعل');
  return row;
}

export async function listDrafts(tx: Tx, c: Ctx, filter: { kind?: string; state?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select d.*, p.name as party_name, s.number as shipment_number from pur_drafts d
     left join parties p on p.id = d.party_id left join shipments s on s.id = d.shipment_id
     where d.company_id = $1 and d.posted_document_id is null
       and ($2::text is null or d.kind = $2) and ($3::text is null or d.state = $3)
     order by d.id desc limit ${cap(100)}`,
    [c.companyId, filter.kind?.trim() || null, filter.state?.trim() || null]);
  return rows;
}

const DRAFT_STEPS: Record<string, string[]> = { draft: ['review'], review: ['draft', 'approved'], approved: ['review'] };

export async function moveDraft(tx: Tx, c: Ctx, id: number, state: string) {
  requireOp(c, 'fabric');
  const row = await draftRow(tx, c, id);
  if (!DRAFT_STEPS[row.state]?.includes(state)) fail(`لا يمكن نقل المسودة من ${row.state} إلى ${state}`);
  if (state === 'approved' && !isManager(c)) fail('اعتماد المسودة لمدير الشركة', 403);
  const { rows: [next] } = await tx.query(
    'update pur_drafts set state = $3, updated_by = $4, updated_at = now() where id = $1 and company_id = $2 returning *',
    [row.id, c.companyId, state, c.userId]);
  await audit(tx, c, 'pur_draft.move', 'pur_draft', row.id, { before: row.state, after: state });
  return next;
}

export async function deleteDraft(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const row = await draftRow(tx, c, id);
  if (row.state === 'approved' && !isManager(c)) fail('حذف مسودة معتمدة لمدير الشركة', 403);
  await tx.query('delete from pur_drafts where id = $1 and company_id = $2', [row.id, c.companyId]);
  await audit(tx, c, 'pur_draft.delete', 'pur_draft', row.id, { before: { kind: row.kind, state: row.state } });
  return { id: row.id, deleted: true };
}

// Posting a draft runs the same service a direct post runs. Only an approved
// draft may post, and the draft keeps the document it became.
export async function postDraft(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const row = await draftRow(tx, c, id);
  if (row.state !== 'approved') fail('رحّل المسودة بعد اعتمادها');
  if (row.kind !== 'invoice') fail('ترحيل هذا النوع من المسودات غير متاح بعد');
  const saved = await postInvoice(tx, c, {
    ...(row.body as Record<string, unknown>),
    date: day(row.date), branch_id: row.branch_id ?? undefined, party_id: row.party_id,
    shipment_id: row.shipment_id ?? undefined, external_ref: row.external_ref ?? undefined,
    currency: row.currency, rate: text6(BigInt(row.fx_rate)),
  } as InvoiceInput);
  await tx.query('update pur_drafts set posted_document_id = $3, updated_by = $4, updated_at = now() where id = $1 and company_id = $2',
    [row.id, c.companyId, saved.id, c.userId]);
  return saved;
}

// The invoice screen's «approve and post» on a saved draft: the draft's content posts through the same service as
// a direct invoice (same rights, same checks), and the draft keeps the link to the document it became.
export async function approveAndPostDraft(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const row = await draftRow(tx, c, id);
  if (row.kind !== 'invoice') fail('ترحيل هذا النوع من المسودات غير متاح بعد');
  const saved = await postInvoice(tx, c, {
    ...(row.body as Record<string, unknown>),
    date: day(row.date), branch_id: row.branch_id ?? undefined, party_id: row.party_id,
    shipment_id: row.shipment_id ?? undefined, external_ref: row.external_ref ?? undefined,
    currency: row.currency, rate: text6(BigInt(row.fx_rate)), request_id: `draft:${row.id}`,
  } as InvoiceInput);
  await tx.query(`update pur_drafts set state = 'approved', posted_document_id = $3, updated_by = $4, updated_at = now() where id = $1 and company_id = $2`,
    [row.id, c.companyId, saved.id, c.userId]);
  return saved;
}

const day = (value: unknown) => String(value instanceof Date ? value.toISOString() : value).slice(0, 10);
const text6 = (value: bigint) => {
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  return `${sign}${abs / RATE}.${String(abs % RATE).padStart(6, '0')}`;
};

export async function listUnallocated(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select u.id, u.base_amount::text, u.remaining_base::text, u.party_id, p.name as party_name,
       d.number as document_number, d.date, l.description, l.kind
     from unallocated_cost u
     join pur_documents d on d.id = u.document_id
     left join purchasing_document_lines l on l.id = u.line_id
     left join parties p on p.id = u.party_id
     where u.company_id = $1 and u.reclassed_by is null order by u.id`, [c.companyId]);
  return rows.map((r) => ({ ...r, base_amount: text(BigInt(r.base_amount)), remaining_base: text(BigInt(r.remaining_base)), date: day(r.date) }));
}

export type ReclassInput = DocInput & {
  scope_id: Id;
  shares: { shipment_id: Id; amount: Decimal; kind?: 'shared' | 'direct'; item_id?: Id }[];
};

// Eligible cost that waited in the unallocated scope moves into shipments once.
// It is a reclass inside clearing: no new supplier, no new tax, no new liability.
export async function reclassUnallocated(tx: Tx, c: Ctx, input: ReclassInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const { rows: [scope] } = await tx.query(
    'select * from unallocated_cost where id = $1 and company_id = $2 for update',
    [whole(input.scope_id, 'النطاق'), c.companyId]);
  if (!scope) fail('نطاق التكلفة غير الموزَّعة غير موجود');
  if (scope.reclassed_by) fail('هذا النطاق مُعاد تصنيفه بالفعل');
  const shares = Array.isArray(input.shares) ? input.shares : [];
  if (!shares.length) fail('حدد الشحنات التي تستقبل التكلفة');
  let total = 0n;
  const parts: { shipmentId: number; amount: bigint; kind: string; itemId: number | null }[] = [];
  for (const share of shares) {
    const amount = amt(share.amount, 'حصة الشحنة');
    if (amount <= 0n) fail('حصة الشحنة موجبة');
    const target = await shipment(tx, c, whole(share.shipment_id, 'الشحنة'));
    if (heldBeforeControl(target)) fail('لم تنتقل السيطرة على الشحنة المستقبِلة');
    const kind = share.kind === 'direct' ? 'direct' : 'shared';
    const itemId = kind === 'direct' ? (await itemOf(tx, c, share.item_id)).id : null;
    parts.push({ shipmentId: target.id, amount, kind, itemId });
    total += amount;
  }
  if (total !== BigInt(scope.remaining_base)) {
    fail(`مجموع الحصص ${text(total)} لا يساوي المتبقي في النطاق ${text(BigInt(scope.remaining_base))}`);
  }
  const saved = await postJournal(tx, c, {
    kind: 'reclass', date, branchId, partyId: scope.party_id, requestId: input.request_id ? String(input.request_id) : null,
    description: 'إعادة تصنيف تكلفة مؤهلة إلى الشحنات', lines: [], shipmentId: parts[0].shipmentId,
    fingerprint: JSON.stringify({ reclass: input }), currency: 'SAR', rate: RATE, external: null,
  });
  for (const part of parts) {
    await tx.query(
      `insert into shipment_sources(company_id, shipment_id, document_id, item_id, kind, pricing_unit, base_amount, metres, rolls)
       values ($1,$2,$3,$4,$5,'metre',$6::bigint,0,0)`,
      [c.companyId, part.shipmentId, saved.id, part.itemId, part.kind, part.amount.toString()]);
    if (part.kind === 'direct') await upsertCap(tx, c, part.shipmentId, part.itemId!, { goods: part.amount });
    await tx.query(`update allocation_versions set status = 'stale' where company_id = $1 and shipment_id = $2 and status = 'approved'`,
      [c.companyId, part.shipmentId]);
  }
  await tx.query('update unallocated_cost set remaining_base = 0, reclassed_by = $3 where id = $1 and company_id = $2',
    [scope.id, c.companyId, saved.id]);
  return { ...saved, scope_id: scope.id, shares: parts.map((p) => ({ shipment_id: p.shipmentId, amount: text(p.amount), kind: p.kind })) };
}

// --- tax files, notes, settlement, as-of -----------------------------------

const TAX_KINDS = ['vat', 'import_vat', 'reverse_charge', 'partial_recovery', 'withholding'] as const;
export type TaxFileKind = typeof TAX_KINDS[number];
export type TaxFileInput = {
  kind: TaxFileKind;
  name: string;
  effective_from: string;
  effective_to?: string | null;
  rate_ppm?: number | string;
  recoverable_ppm?: number | string;
  gross_up?: boolean;
  payload?: unknown;
};
export type NoteInput = DocInput & MoneyInput & {
  party_id: Id;
  kind: 'credit' | 'debit';
  amount: Decimal;
  // the note's own VAT in the document currency (a price note on a named invoice); the deductible share follows that invoice
  vat?: Decimal;
  description?: string;
  source_document_id?: Id;
  return_document_id?: Id;
  // the supplier's own document number for this note (its credit or debit note), unique per supplier
  external_ref?: string;
  scope?: 'source' | 'rolls' | 'metres' | 'price';
  metres?: Decimal;
  roll_ids?: Id[];
  item_id?: Id;
  shipment_id?: Id;
};
export type SettlementAllocInput = { lot_id: Id; amount: Decimal };
export type SettlementInput = DocInput & MoneyInput & {
  party_id: Id;
  kind: 'payment' | 'collection' | 'offset' | 'cross' | 'advance_cancel';
  cash_account_id?: Id;
  cash_branch_id?: Id;
  allocations: SettlementAllocInput[];
  fee?: Decimal;
  fee_account_id?: Id;
  withholding_file_id?: Id;
  bank_carrying?: Decimal;
};

async function lockLot(tx: Tx, c: Ctx, id: number, kind?: string) {
  const { rows: [row] } = await tx.query(
    `select * from supplier_open where id = $1 and company_id = $2 ${kind ? 'and kind = $3' : ''} for update`,
    kind ? [id, c.companyId, kind] : [id, c.companyId]);
  if (!row) fail('ذمة المورد غير موجودة');
  return row;
}

export async function saveTaxFile(tx: Tx, c: Ctx, input: TaxFileInput) {
  requireOp(c, 'fabric');
  if (!isManager(c)) fail('ملفات الضريبة والاستقطاع لمدير الشركة', 403);
  if (!TAX_KINDS.includes(input.kind)) fail('نوع الملف الضريبي غير معروف');
  if (!isDate(input.effective_from)) fail('تاريخ سريان الملف غير صالح');
  if (input.effective_to && !isDate(input.effective_to)) fail('تاريخ انتهاء الملف غير صالح');
  const ratePpm = BigInt(input.rate_ppm ?? 0);
  if (ratePpm < 0n || ratePpm >= RATE) fail('نسبة الملف بين صفر وواحد');
  const rec = BigInt(input.recoverable_ppm ?? RATE);
  if (rec < 0n || rec > RATE) fail('نسبة الاسترداد بين صفر وواحد');
  const { rows: [ver] } = await tx.query(
    'select coalesce(max(version),0)+1 as n from tax_files where company_id = $1 and kind = $2',
    [c.companyId, input.kind]);
  const { rows: [row] } = await tx.query(
    `insert into tax_files(company_id, kind, version, name, effective_from, effective_to, rate_ppm, recoverable_ppm, gross_up, payload, created_by)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8::bigint,$9,$10,$11)
     returning id, kind, version, name, state, effective_from, rate_ppm::text, recoverable_ppm::text, gross_up`,
    [c.companyId, input.kind, ver.n, input.name.trim(), input.effective_from, input.effective_to ?? null,
      ratePpm.toString(), rec.toString(), Boolean(input.gross_up), JSON.stringify(input.payload ?? {}), c.userId]);
  await audit(tx, c, 'tax_file.save', 'tax_file', row.id, { after: input });
  return { ...row, effective_from: day(row.effective_from) };
}

export async function approveTaxFile(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  if (!isManager(c)) fail('اعتماد الملف لمدير الشركة', 403);
  const { rows: [row] } = await tx.query('select * from tax_files where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!row) fail('الملف الضريبي غير موجود');
  if (row.state === 'approved') return { id: row.id, state: row.state, version: row.version };
  if (row.state !== 'draft') fail('لا يُعتمد إلا ملف مسودة');
  await tx.query(
    `update tax_files set state = 'approved', approved_by = $2, approved_at = now() where id = $1`,
    [row.id, c.userId]);
  await audit(tx, c, 'tax_file.approve', 'tax_file', row.id, { after: { state: 'approved' } });
  return { id: row.id, state: 'approved', version: row.version, kind: row.kind };
}

export async function listTaxFiles(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select id, kind, version, name, state, effective_from, effective_to, rate_ppm::text, recoverable_ppm::text, gross_up
     from tax_files where company_id = $1 order by kind, version desc`, [c.companyId]);
  return rows.map((r) => ({ ...r, effective_from: day(r.effective_from), effective_to: r.effective_to ? day(r.effective_to) : null }));
}

async function taxFileOn(tx: Tx, c: Ctx, id: number, date: string, kind?: string) {
  const { rows: [row] } = await tx.query('select * from tax_files where id = $1 and company_id = $2', [id, c.companyId]);
  if (!row) fail('ملف الضريبة أو الاستقطاع غير موجود');
  if (row.state !== 'approved') fail('الملف غير معتمد ولا يُفترض سعر');
  if (kind && row.kind !== kind) fail('نوع الملف لا يطابق المستند');
  const from = day(row.effective_from);
  const to = row.effective_to ? day(row.effective_to) : null;
  if (from > date || (to && to < date)) fail('الملف غير سارٍ في تاريخ المستند');
  return row;
}

export async function postSupplierNote(tx: Tx, c: Ctx, input: NoteInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const amount = amt(input.amount, 'مبلغ الإشعار');
  const base = toBase(amount, rate);
  const kind = input.kind === 'debit' ? 'debit' : 'credit';
  const scope = input.scope ?? 'price';
  if (!['source', 'rolls', 'metres', 'price'].includes(scope)) fail('نطاق الإشعار غير معروف');
  const metres = mtr(input.metres ?? '0', 'أمتار الإشعار');
  const priceOnly = scope === 'price' || metres === 0n;
  if (!priceOnly && metres <= 0n && !(input.roll_ids ?? []).length) fail('حدد الأمتار أو اللفات لنطاق غير سعري');
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ note: kind, amount: input.amount, source: input.source_document_id ?? null, scope });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  // one supplier document is recorded once, whichever screen (notes, voucher, journal) sends it
  const noteRef = input.external_ref ? String(input.external_ref).trim() : '';
  if (noteRef) {
    const { rows: [dup] } = await tx.query(
      `select number from pur_documents where company_id = $1 and party_id = $2 and kind in ('supplier_credit_note','supplier_debit_note') and external_ref is not null
         and lower(normalize(regexp_replace(external_ref, '\\s+', '', 'g'), NFKC)) = lower(normalize(regexp_replace($3, '\\s+', '', 'g'), NFKC))`, [c.companyId, supplierId, noteRef]);
    if (dup) fail(`إشعار المورد ${noteRef} مسجل سابقًا (المستند ${dup.number})`, 409, { field: 'external_ref', code: 'duplicate' });
  }
  const sourceId = input.source_document_id ? whole(input.source_document_id, 'مصدر الإشعار') : null;
  const returnId = input.return_document_id ? whole(input.return_document_id, 'مستند المرتجع') : null;
  // a price note on a named invoice adjusts that invoice: its balance, its VAT and its cost where the metres are now
  if (sourceId && !returnId && priceOnly) return postPriceNote(tx, c, { ...input, date, branchId: branchId!, supplierId, currency, rate, amount, kind, sourceId, requestId, fingerprint });
  if (returnId) {
    const { rows: [ret] } = await tx.query(
      `select id from pur_documents where id = $1 and company_id = $2 and kind = 'supplier_return'`, [returnId, c.companyId]);
    if (!ret) fail('مستند المرتجع غير موجود');
  }
  // a quantity note on a named invoice consumes the same correction balance as its returns and price notes (A03)
  if (sourceId && !returnId) {
    await lockSourceInvoice(tx, c, sourceId, supplierId, currency);
    const bal = await sourceBalance(tx, c, sourceId, null);
    if (kind === 'credit' && base > bal.left.net) fail(`الإشعار يتجاوز الباقي القابل للتصحيح على الفاتورة (${text(bal.left.net > 0n ? bal.left.net : 0n)})`, 409, { code: 'insufficient_remaining' });
  }
  const payAcc = await payables(tx, c, date, supplierId);
  const lines: Line[] = [];
  let creditLot = 0n, creditCarrying = 0n;
  let payableDelta: { id: number; remaining: bigint; carrying: bigint } | null = null;
  if (returnId) {
    // The return already issued the metres and the claim. This note is the
    // financial twin; it must not issue or claim them again.
  } else if (kind === 'credit') {
    const { rows: [open] } = await tx.query(
      `select * from supplier_open where company_id = $1 and party_id = $2 and currency = $3 and kind = 'payable' and remaining_original > 0
       order by id limit 1 for update`, [c.companyId, supplierId, currency]);
    let leftover = amount;
    let leftoverBase = base;
    if (open) {
      const takeOrig = leftover > BigInt(open.remaining_original) ? BigInt(open.remaining_original) : leftover;
      const takeBase = takeOrig === BigInt(open.remaining_original)
        ? BigInt(open.carrying_base)
        : roundRatio(BigInt(open.carrying_base) * takeOrig, BigInt(open.remaining_original));
      leftover -= takeOrig;
      leftoverBase -= takeBase;
      lines.push({ account_id: await payables(tx, c, date, supplierId, open), debit: text(takeBase), party_id: supplierId });
      payableDelta = { id: open.id, remaining: -takeOrig, carrying: -takeBase };
    }
    creditLot = leftover;
    creditCarrying = leftoverBase;
    if (leftover > 0n) lines.push({ account_id: payAcc, debit: text(leftoverBase), party_id: supplierId });
    const costAcc = await role(tx, c, 'clearing', date);
    lines.push({ account_id: costAcc, credit: text(base) });
  } else {
    lines.push({ account_id: await role(tx, c, 'clearing', date), debit: text(base) });
    lines.push({ account_id: payAcc, credit: text(base), party_id: supplierId });
  }
  const saved = await postJournal(tx, c, {
    kind: kind === 'credit' ? 'supplier_credit_note' : 'supplier_debit_note',
    date, branchId, partyId: supplierId, requestId,
    description: kind === 'credit' ? 'إشعار دائن من المورد' : 'إشعار مدين على المورد',
    lines, shipmentId: input.shipment_id ? Number(input.shipment_id) : null, fingerprint, currency, rate,
    external: input.external_ref ? String(input.external_ref).trim() : null,
  });
  if (payableDelta) await applyLotDelta(tx, c, payableDelta.id, date, saved.id, payableDelta);
  if (kind === 'credit' && creditLot > 0n) {
    await insertLot(tx, c, {
      partyId: supplierId, documentId: saved.id, shipmentId: input.shipment_id ? Number(input.shipment_id) : null,
      currency, kind: 'credit', original: creditLot, carrying: creditCarrying, historical: creditCarrying, rate, date, accountId: payAcc,
    });
  }
  if (kind === 'debit' && !returnId) {
    await insertLot(tx, c, {
      partyId: supplierId, documentId: saved.id, shipmentId: input.shipment_id ? Number(input.shipment_id) : null,
      currency, kind: 'payable', original: amount, carrying: base, historical: base, rate, date, accountId: payAcc,
    });
  }
  const { rows: [note] } = await tx.query(
    `insert into supplier_notes(company_id, document_id, source_document_id, return_document_id, kind, scope, metres, price_only)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8) returning id`,
    [c.companyId, saved.id, sourceId, returnId, kind, scope, metres.toString(), priceOnly]);
  if (sourceId && !returnId) await recordCorrection(tx, c, { documentId: saved.id, sourceId, kind: kind === 'credit' ? 'credit_note' : 'debit_note', net: base, tax: 0n, rec: 0n });
  for (const rollId of input.roll_ids ?? []) {
    const roll = await rollOf(tx, c, whole(rollId, 'اللفة'));
    await tx.query(
      `insert into supplier_note_rolls(company_id, note_id, roll_id, metres) values ($1,$2,$3,$4::bigint)`,
      [c.companyId, note.id, roll.id, BigInt(roll.remaining_length).toString()]);
  }
  return { ...saved, lot_kind: kind === 'credit' && creditLot > 0n ? 'credit' : kind === 'debit' ? 'payable' : 'applied', price_only: priceOnly };
}

export async function collectCreditLot(tx: Tx, c: Ctx, input: DocInput & MoneyInput & {
  party_id: Id; credit_id: Id; amount: Decimal; cash_account_id: Id;
}) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const amount = amt(input.amount, 'التحصيل');
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ collect: input.credit_id, amount: input.amount, rate: rate.toString() });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const lot = await lockLot(tx, c, whole(input.credit_id, 'الحق'), 'credit');
  if (lot.party_id !== supplierId || lot.currency !== currency) fail('الحق لنفس المورد والعملة');
  let collected;
  try { collected = collectCredit(asLot(lot), amount, rate); }
  catch (e) { fail(e instanceof Error ? e.message : 'تعذر التحصيل'); }
  const cashId = Number(input.cash_account_id);
  const lines: Line[] = [
    { account_id: cashId, debit: text(collected.cash) },
    { account_id: await payables(tx, c, date, supplierId, lot), credit: text(collected.creditRemoved), party_id: supplierId },
  ];
  lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), -collected.fx));
  const saved = await postJournal(tx, c, {
    kind: 'credit_collect', date, branchId, partyId: supplierId, requestId, description: 'تحصيل حق على مورد',
    lines, fingerprint, currency, rate,
  });
  await applyLotDelta(tx, c, lot.id, date, saved.id, { remaining: -amount, carrying: -collected.creditRemoved });
  return saved;
}

export async function offsetLots(tx: Tx, c: Ctx, input: DocInput & {
  party_id: Id; payable_id: Id; credit_id: Id; amount: Decimal;
}) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const amount = amt(input.amount, 'التقاص');
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ offset: input.payable_id, credit: input.credit_id, amount: input.amount });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const ap = await lockLot(tx, c, whole(input.payable_id, 'الذمة'), 'payable');
  const credit = await lockLot(tx, c, whole(input.credit_id, 'الحق'), 'credit');
  if (ap.party_id !== supplierId || credit.party_id !== supplierId) fail('التقاص لنفس المورد');
  if (ap.currency !== credit.currency) fail('التقاص بنفس العملة أو بمستند تحويل');
  let closed;
  try { closed = offsetCredit(asLot(ap), asLot(credit), amount); }
  catch (e) { fail(e instanceof Error ? e.message : 'تعذر التقاص'); }
  const lines: Line[] = [
    { account_id: await payables(tx, c, date, supplierId, ap), debit: text(closed.apRemoved), party_id: supplierId },
    { account_id: await payables(tx, c, date, supplierId, credit), credit: text(closed.creditRemoved), party_id: supplierId },
  ];
  lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), -closed.fx));
  const saved = await postJournal(tx, c, {
    kind: 'offset', date, branchId, partyId: supplierId, requestId, description: 'تقاص حق وذمة مورد',
    lines, fingerprint, currency: ap.currency, rate: BigInt(ap.rate),
  });
  await applyLotDelta(tx, c, ap.id, date, saved.id, { remaining: -amount, carrying: -closed.apRemoved });
  await applyLotDelta(tx, c, credit.id, date, saved.id, { remaining: -amount, carrying: -closed.creditRemoved });
  const unexplained = closed.apRemoved - closed.creditRemoved - closed.fx;
  if (unexplained !== 0n) fail('بقية التسوية غير مفسَّرة');
  return saved;
}

export async function cancelAdvance(tx: Tx, c: Ctx, input: DocInput & MoneyInput & {
  party_id: Id; advance_id: Id; cash_account_id: Id; amount?: Decimal; reason?: string; external_ref?: string;
}) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const adv = await lockLot(tx, c, whole(input.advance_id, 'المقدم'), 'advance');
  if (adv.party_id !== supplierId) fail('المقدم لنفس المورد');
  const open = BigInt(adv.remaining_original);
  if (open <= 0n) fail('لا متبقي لإلغاء المقدم');
  // a refund may be part of what is left (spec D15): 3 of 8 leaves 5; it never exceeds the unallocated amount
  const remaining = input.amount == null || String(input.amount).trim() === '' ? open : amt(input.amount, 'مبلغ الاسترداد');
  if (remaining <= 0n || remaining > open) fail(`مبلغ الاسترداد بين 0 و ${text(open)} ${adv.currency}`, 409, { field: 'amount', code: 'insufficient_remaining' });
  const historical = remaining === open ? BigInt(adv.historical_base) : roundRatio(BigInt(adv.historical_base) * remaining, open);
  const carrying = remaining === open ? BigInt(adv.carrying_base) : roundRatio(BigInt(adv.carrying_base) * remaining, open);
  // a foreign advance comes back at the refund's own rate: what the bank receives in SAR against the advance's book
  // value; the difference is exchange gain or loss (spec K39: 100 USD at 375 refunded as 380 → gain 5)
  const refundRate = adv.currency === 'SAR' ? RATE : (input.rate == null || String(input.rate).trim() === '' ? BigInt(adv.rate) : rateOf(input.rate, adv.currency));
  const cash = adv.currency === 'SAR' ? carrying : toBase(remaining, refundRate);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ cancel: input.advance_id, remaining: remaining.toString(), rate: refundRate.toString(), ref: input.external_ref ?? null });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const cashId = Number(input.cash_account_id);
  const lines: Line[] = [
    { account_id: cashId, debit: text(cash) },
    { account_id: await advances(tx, c, date, supplierId, adv), credit: text(carrying), party_id: supplierId },
  ];
  if (cash !== carrying) lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), carrying - cash));
  const saved = await postJournal(tx, c, {
    kind: 'advance_cancel', date, branchId, partyId: supplierId, requestId,
    description: `استرداد مقدم مورد${remaining < open ? ' (جزئي)' : ''}${input.reason ? ' — ' + String(input.reason).trim() : ''}`.slice(0, 500),
    lines, fingerprint, currency: adv.currency, rate: refundRate, external: input.external_ref ? String(input.external_ref).trim() : null,
  });
  await applyLotDelta(tx, c, adv.id, date, saved.id, { remaining: -remaining, carrying: -carrying, historical: -historical });
  return saved;
}

export async function postSettlement(tx: Tx, c: Ctx, input: SettlementInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const branchId = await branchOf(tx, c, input.branch_id);
  const supplierId = await party(tx, c, input.party_id);
  const kind = input.kind;
  if (!['payment', 'collection', 'offset', 'cross', 'advance_cancel'].includes(kind)) fail('نوع التسوية غير معروف');
  const currency = String(input.currency ?? 'SAR').toUpperCase();
  const rate = rateOf(input.rate, currency);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ settle: kind, allocations: input.allocations, fee: input.fee ?? null, wh: input.withholding_file_id ?? null });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const allocs = Array.isArray(input.allocations) ? input.allocations : [];
  if (!allocs.length) fail('حدد حصص التسوية');
  const fee = amt(input.fee ?? '0', 'عمولة البنك');
  const cashBranch = input.cash_branch_id ? await branchOf(tx, c, input.cash_branch_id) : branchId;
  const lines: Line[] = [];
  const components: {
    lotId: number; original: bigint; apRemoved: bigint; advRemoved: bigint; creditRemoved: bigint;
    cash: bigint; acquisition: bigint; fx: bigint; taxConv: bigint; fee: bigint;
  }[] = [];
  let cashTotal = 0n, withhold = 0n;
  if (kind === 'offset') {
    if (allocs.length !== 2) fail('التقاص يحتاج ذمة وحقًا');
    return offsetLots(tx, c, {
      date, branch_id: branchId, request_id: requestId ?? undefined, party_id: supplierId,
      payable_id: allocs[0].lot_id, credit_id: allocs[1].lot_id, amount: allocs[0].amount,
    });
  }
  if (kind === 'advance_cancel') {
    return cancelAdvance(tx, c, {
      date, branch_id: branchId, request_id: requestId ?? undefined, party_id: supplierId,
      advance_id: allocs[0].lot_id, cash_account_id: whole(input.cash_account_id, 'حساب النقد'),
      currency, rate: input.rate,
    });
  }
  const cashId = whole(input.cash_account_id, 'حساب النقد');
  if (kind === 'cross') {
    if (allocs.length !== 1) fail('التسوية عبر العملات ذمة واحدة');
    const ap = await lockLot(tx, c, whole(allocs[0].lot_id, 'الذمة'), 'payable');
    if (ap.party_id !== supplierId) fail('الذمة لنفس المورد');
    const bankCarrying = amt(input.bank_carrying ?? '0', 'القيمة الاقتصادية للبنك');
    if (bankCarrying <= 0n) fail('حدد القيمة الاقتصادية للبنك');
    const closed = crossSettle({ apCarrying: BigInt(ap.carrying_base), bankCarrying });
    const amount = BigInt(ap.remaining_original);
    lines.push({ account_id: await payables(tx, c, date, supplierId, ap), debit: text(closed.apRemoved), party_id: supplierId });
    lines.push({ account_id: cashId, credit: text(closed.cash) });
    lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), -closed.fx));
    if (fee > 0n) {
      if (!input.fee_account_id) fail('عمولة البنك حسابها الخاص');
      lines.push({ account_id: Number(input.fee_account_id), debit: text(fee) });
      lines.push({ account_id: cashId, credit: text(fee) });
    }
    const unexplained = closed.apRemoved - closed.cash - closed.fx;
    if (unexplained !== 0n) fail('بقية التسوية غير مفسَّرة');
    const saved = await postJournal(tx, c, {
      kind: 'settlement', date, branchId: cashBranch, partyId: supplierId, requestId, description: 'تسوية مورد عبر عملتين',
      lines, fingerprint, currency, rate,
    });
    await applyLotDelta(tx, c, ap.id, date, saved.id, { remaining: -amount, carrying: -closed.apRemoved });
    await saveSettlement(tx, c, saved.id, {
      partyId: supplierId, kind, cashId, cashBranch, liabilityBranch: branchId, currency, rate, fee,
      fileId: input.withholding_file_id ? Number(input.withholding_file_id) : null,
      rows: [{
        lotId: ap.id, original: amount, apRemoved: closed.apRemoved, advRemoved: 0n, creditRemoved: 0n,
        cash: closed.cash, acquisition: 0n, fx: closed.fx, taxConv: 0n, fee,
      }],
    });
    return saved;
  }
  for (const row of allocs) {
    const amount = amt(row.amount, 'حصة التسوية');
    if (kind === 'payment') {
      const ap = await lockLot(tx, c, whole(row.lot_id, 'الذمة'), 'payable');
      if (ap.party_id !== supplierId || ap.currency !== currency) fail('الذمة لنفس المورد والعملة');
      let settled;
      try { settled = settlePayable(asLot(ap), amount, rate); }
      catch (e) { fail(e instanceof Error ? e.message : 'تعذر السداد'); }
      components.push({
        lotId: ap.id, original: amount, apRemoved: settled.apRemoved, advRemoved: 0n, creditRemoved: 0n,
        cash: settled.cash, acquisition: 0n, fx: settled.fx, taxConv: 0n, fee: 0n,
      });
      cashTotal += settled.cash;
      lines.push({ account_id: await payables(tx, c, date, supplierId, ap), debit: text(settled.apRemoved), party_id: supplierId });
      lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), settled.fx));
    } else {
      const credit = await lockLot(tx, c, whole(row.lot_id, 'الحق'), 'credit');
      if (credit.party_id !== supplierId || credit.currency !== currency) fail('الحق لنفس المورد والعملة');
      let collected;
      try { collected = collectCredit(asLot(credit), amount, rate); }
      catch (e) { fail(e instanceof Error ? e.message : 'تعذر التحصيل'); }
      components.push({
        lotId: credit.id, original: amount, apRemoved: 0n, advRemoved: 0n, creditRemoved: collected.creditRemoved,
        cash: collected.cash, acquisition: 0n, fx: collected.fx, taxConv: 0n, fee: 0n,
      });
      cashTotal += collected.cash;
      lines.push({ account_id: await payables(tx, c, date, supplierId, credit), credit: text(collected.creditRemoved), party_id: supplierId });
      lines.push(...fxLines(await role(tx, c, 'fx_gain', date), await role(tx, c, 'fx_loss', date), -collected.fx));
    }
  }
  if (input.withholding_file_id) {
    const file = await taxFileOn(tx, c, Number(input.withholding_file_id), date, 'withholding');
    const ratePpm = BigInt(file.rate_ppm);
    if (ratePpm <= 0n) fail('ملف الاستقطاع المعتمد بلا نسبة لا يُستخدم');
    const gross = components.reduce((s, x) => s + x.original, 0n);
    const calc = file.gross_up ? grossUp({ netToSupplier: gross, ratePpm }) : withholdAt({ gross, ratePpm });
    withhold = calc.tax;
    lines.push({ account_id: await role(tx, c, 'withholding', date), credit: text(withhold) });
    cashTotal -= withhold;
  }
  if (kind === 'payment') lines.push({ account_id: cashId, credit: text(cashTotal + fee) });
  else lines.push({ account_id: cashId, debit: text(cashTotal - fee) });
  if (fee > 0n) {
    if (!input.fee_account_id) fail('عمولة البنك حسابها الخاص');
    lines.push({ account_id: Number(input.fee_account_id), debit: text(fee) });
  }
  const saved = await postJournal(tx, c, {
    kind: 'settlement', date, branchId: cashBranch, partyId: supplierId, requestId,
    description: kind === 'payment' ? 'تسوية سداد مورد' : 'تسوية تحصيل حق على مورد',
    lines, fingerprint, currency, rate,
  });
  for (const row of components) {
    await applyLotDelta(tx, c, row.lotId, date, saved.id, {
      remaining: -row.original,
      carrying: -(row.apRemoved || row.creditRemoved),
    });
  }
  await saveSettlement(tx, c, saved.id, {
    partyId: supplierId, kind, cashId, cashBranch, liabilityBranch: branchId, currency, rate, fee,
    fileId: input.withholding_file_id ? Number(input.withholding_file_id) : null,
    rows: components.map((r) => ({ ...r, fee })),
  });
  return saved;
}

async function saveSettlement(tx: Tx, c: Ctx, documentId: number, input: {
  partyId: number; kind: string; cashId: number; cashBranch: number; liabilityBranch: number;
  currency: string; rate: bigint; fee: bigint; fileId: number | null;
  rows: { lotId: number; original: bigint; apRemoved: bigint; advRemoved: bigint; creditRemoved: bigint;
    cash: bigint; acquisition: bigint; fx: bigint; taxConv: bigint; fee: bigint }[];
}) {
  const { rows: [doc] } = await tx.query(
    `insert into settlement_documents(company_id, document_id, party_id, kind, cash_account_id, cash_branch_id, liability_branch_id,
       currency, rate, fee_base, fee_account_id, withholding_file_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10::bigint,null,$11) returning id`,
    [c.companyId, documentId, input.partyId, input.kind, input.cashId, input.cashBranch, input.liabilityBranch,
      input.currency, input.rate.toString(), input.fee.toString(), input.fileId]);
  for (const row of input.rows) {
    const explained = row.apRemoved + row.creditRemoved - row.cash - row.fx - row.taxConv - row.fee + row.acquisition - row.advRemoved;
    if (explained !== 0n && input.kind !== 'cross') {
      const plug = row.apRemoved - row.cash - row.fx;
      if (plug !== 0n && input.kind === 'payment') fail('بقية التسوية غير مفسَّرة');
    }
    await tx.query(
      `insert into settlement_allocations(company_id, settlement_id, lot_id, original_amount, ap_carrying_removed,
         advance_historical_removed, credit_carrying_removed, cash_base, acquisition_cost_adjustment, realized_fx,
         tax_conversion, fee_component)
       values ($1,$2,$3,$4::bigint,$5::bigint,$6::bigint,$7::bigint,$8::bigint,$9::bigint,$10::bigint,$11::bigint,$12::bigint)`,
      [c.companyId, doc.id, row.lotId, row.original.toString(), row.apRemoved.toString(), row.advRemoved.toString(),
        row.creditRemoved.toString(), row.cash.toString(), row.acquisition.toString(), row.fx.toString(),
        row.taxConv.toString(), row.fee.toString()]);
  }
}

export async function listLots(tx: Tx, c: Ctx, filter: { party_id?: Id; kind?: string; currency?: string } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select o.id, o.party_id, p.name as party_name, o.document_id, d.number as document_number, d.kind as document_kind, d.date,
       o.currency, o.kind, o.original::text, o.remaining_original::text, o.carrying_base::text, o.historical_base::text, o.rate::text
     from supplier_open o join parties p on p.id = o.party_id
     left join pur_documents d on d.id = o.document_id
     where o.company_id = $1 and ($2::int is null or o.party_id = $2) and ($3::text is null or o.kind = $3)
       and ($4::text is null or o.currency = $4) and o.remaining_original <> 0
     order by o.id`,
    [c.companyId, filter.party_id ? Number(filter.party_id) : null, filter.kind ?? null, filter.currency ?? null]);
  return rows.map((r) => ({
    ...r, date: r.date ? day(r.date) : null,
    original: text(BigInt(r.original)), remaining_original: text(BigInt(r.remaining_original)),
    carrying_base: text(BigInt(r.carrying_base)), historical_base: text(BigInt(r.historical_base)),
  }));
}

export async function asOfStatement(tx: Tx, c: Ctx, input: { party_id: Id; date: string; currency?: string }) {
  requireOp(c, 'fabric');
  if (!isDate(input.date)) fail('تاريخ الكشف غير صالح');
  const supplierId = await party(tx, c, input.party_id);
  const asOf = input.date;
  const { rows } = await tx.query(
    `select o.id, o.kind, o.currency, o.document_id, d.number as document_number, d.kind as document_kind, d.date as issued,
       coalesce(sum(l.remaining_delta) filter (where l.date <= $3), 0)::text as remaining,
       coalesce(sum(l.carrying_delta) filter (where l.date <= $3), 0)::text as carrying,
       coalesce(sum(l.historical_delta) filter (where l.date <= $3), 0)::text as historical
     from supplier_open o
     join lot_ledger l on l.lot_id = o.id
     left join pur_documents d on d.id = o.document_id
     where o.company_id = $1 and o.party_id = $2 and ($4::text is null or o.currency = $4)
     group by o.id, o.kind, o.currency, o.document_id, d.number, d.kind, d.date
     having coalesce(sum(l.remaining_delta) filter (where l.date <= $3), 0) <> 0
     order by o.id`,
    [c.companyId, supplierId, asOf, input.currency ?? null]);
  const items = rows.map((r) => {
    const issued = r.issued ? day(r.issued) : asOf;
    const age = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(issued)) / 86400000));
    const bucket = age <= 30 ? '0-30' : age <= 60 ? '31-60' : age <= 90 ? '61-90' : '90+';
    return {
      lot_id: r.id, kind: r.kind, currency: r.currency, document_id: r.document_id,
      document_number: r.document_number, document_kind: r.document_kind, issued,
      remaining_original: text(BigInt(r.remaining)), carrying_base: text(BigInt(r.carrying)),
      historical_base: text(BigInt(r.historical)), age_days: age, bucket,
    };
  });
  const aging: Record<string, bigint> = { '0-30': 0n, '31-60': 0n, '61-90': 0n, '90+': 0n };
  let carrying = 0n;
  for (const item of items) {
    aging[item.bucket] += money(item.carrying_base);
    carrying += money(item.carrying_base);
  }
  return {
    party_id: supplierId, date: asOf, currency: input.currency ?? null,
    carrying_base: text(carrying),
    aging: Object.fromEntries(Object.entries(aging).map(([k, v]) => [k, text(v)])),
    items,
  };
}

// The supplier statement (spec D «كشف المورد»): every invoice, note, return, payment, advance, allocation and refund in
// date order, with its document, entry, original amount and currency, the SAR amount and the balance after it — kept
// apart for what the company owes (payable), what it paid in advance (advance) and what the supplier owes back (credit).
// Nothing is netted across them, and original amounts of different currencies are never added in one column.
export async function supplierStatement(tx: Tx, c: Ctx, input: { party_id: Id; from?: string; to?: string; currency?: string }) {
  requireOp(c, 'fabric');
  const supplierId = await party(tx, c, input.party_id);
  const from = input.from && isDate(input.from) ? input.from : '1900-01-01';
  const to = input.to && isDate(input.to) ? input.to : today();
  const cur = input.currency ? String(input.currency).toUpperCase() : null;
  const { rows: opening } = await tx.query(
    `select o.kind, o.currency, coalesce(sum(l.remaining_delta), 0)::text as original, coalesce(sum(l.carrying_delta), 0)::text as sar
     from lot_ledger l join supplier_open o on o.id = l.lot_id
     where o.company_id = $1 and o.party_id = $2 and l.date < $3 and ($4::text is null or o.currency = $4) group by o.kind, o.currency`,
    [c.companyId, supplierId, from, cur]);
  const { rows } = await tx.query(
    `select l.id, l.date, l.remaining_delta::text as original, l.carrying_delta::text as sar, o.kind as lot_kind, o.currency, o.id as lot_id,
       src.number as lot_document_number, src.kind as lot_document_kind,
       d.id as document_id, d.number as document_number, d.kind as document_kind, d.external_ref, e.number as entry_number
     from lot_ledger l join supplier_open o on o.id = l.lot_id
     left join pur_documents src on src.id = o.document_id
     left join pur_documents d on d.id = l.document_id
     left join journal_entries e on e.id = d.entry_id
     where o.company_id = $1 and o.party_id = $2 and l.date between $3 and $4 and ($5::text is null or o.currency = $5)
     order by l.date, l.id`, [c.companyId, supplierId, from, to, cur]);
  const key = (kind: string, currency: string) => `${kind}:${currency}`;
  const bal = new Map<string, { original: bigint; sar: bigint }>();
  for (const o of opening) bal.set(key(o.kind, o.currency), { original: BigInt(o.original), sar: BigInt(o.sar) });
  const opened = [...bal].map(([k, v]) => ({ kind: k.split(':')[0], currency: k.split(':')[1], original: text(v.original), sar: text(v.sar) }));
  const lines = rows.map((r) => {
    const k = key(r.lot_kind, r.currency);
    const b = bal.get(k) ?? { original: 0n, sar: 0n };
    b.original += BigInt(r.original); b.sar += BigInt(r.sar);
    bal.set(k, b);
    return {
      date: day(r.date), lot_kind: r.lot_kind, currency: r.currency, lot_id: r.lot_id,
      source: r.lot_document_number ? { kind: r.lot_document_kind, number: r.lot_document_number } : null,
      document: r.document_id ? { id: r.document_id, kind: r.document_kind, number: r.document_number, external_ref: r.external_ref, entry_number: r.entry_number } : null,
      original: text(BigInt(r.original)), sar: text(BigInt(r.sar)),
      balance_original: text(b.original), balance_sar: text(b.sar),
    };
  });
  const closing = [...bal].map(([k, v]) => ({ kind: k.split(':')[0], currency: k.split(':')[1], original: text(v.original), sar: text(v.sar) }));
  return { party_id: supplierId, from, to, currency: cur, opening: opened, lines, closing,
    note: 'الذمة الدائنة والمقدم وحق المورد أرصدة منفصلة؛ لا تُعرض صافية' };
}

// One shipment against the ledger (spec C §14 / REP-01): its cost sources, what was received and where it went, the
// clearing balance the engine expects against the clearing lines its documents posted, open GRNI and claims. A report:
// it reads only. Identities are the business numbers; internal ids stay for the links.
// A reading of the shipment against the ledger. It stays readable after the shipment is closed: reading takes no lock
// and creates nothing.
export async function shipmentReconciliation(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [ship] } = await tx.query('select * from shipments where id = $1 and company_id = $2', [id, c.companyId]);
  if (!ship) fail('الشحنة غير موجودة', 404);
  const { rows: sources } = await tx.query(
    `select s.id, s.kind, s.item_id, i.code, i.name_ar, d.id as document_id, d.number as document_number, d.kind as document_kind, d.external_ref, s.base_amount::text, s.metres::text
     from shipment_sources s join pur_documents d on d.id = s.document_id left join items i on i.id = s.item_id where s.shipment_id = $1 order by s.id`, [id]);
  // P, D and S by what each source corrects (a supplier note by its source invoice line), not by the row's storage kind
  const classes = await sourceClasses(tx, id);
  const byKind: Record<string, bigint> = { goods: 0n, direct: 0n, shared: 0n, ineligible: 0n };
  const corrections = new Map<number, { document_id: number; number: number; kind: string; external_ref: string | null; goods: bigint; direct: bigint; shared: bigint }>();
  for (const r of sources) {
    const k = classes.get(r.id)!;
    byKind.goods += k.goods; byKind.direct += k.direct; byKind.shared += k.shared; byKind.ineligible += k.ineligible;
    if (!k.note) continue;
    const x = corrections.get(r.document_id) ?? { document_id: r.document_id, number: r.document_number, kind: r.document_kind, external_ref: r.external_ref, goods: 0n, direct: 0n, shared: 0n };
    x.goods += k.goods; x.direct += k.direct; x.shared += k.shared;
    corrections.set(r.document_id, x);
  }
  const { rows: items } = await tx.query(
    `select k.item_id, i.code, i.name_ar, k.metres::text, k.taken_metres::text, k.goods_base::text, k.shared_base::text, k.goods_taken::text, k.shared_taken::text
     from item_caps k join items i on i.id = k.item_id where k.shipment_id = $1 order by i.code`, [id]);
  const { rows: [recv] } = await tx.query(
    `select coalesce(sum(e.qty), 0)::text as metres, coalesce(sum(e.cost), 0)::text as cost, count(*)::int as events
     from stock_events e where e.shipment_id = $1 and e.kind = 'receipt'`, [id]);
  const { rows: [late] } = await tx.query(
    `select coalesce(sum(a.amount), 0)::text as amount from stock_cost_adjustments a join stock_events e on e.id = a.event_id where e.shipment_id = $1`, [id]);
  // the fate of every later difference, read from the entries actually posted (late costs, reallocations, supplier
  // notes): what reached stock, cost of goods sold and other results, and what stayed on clearing for unreceived metres
  const inventory = await role(tx, c, 'inventory', today()), cogs = await role(tx, c, 'cogs', today());
  const { rows: fateRows } = await tx.query(
    `select d.id as document_id, d.kind, d.number, e.number as entry_number, e.reference,
       coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $3), 0)::numeric(20,2)::text as inv,
       coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $4), 0)::numeric(20,2)::text as cogs,
       coalesce(sum(jl.debit - jl.credit) filter (where jl.account_id = $5), 0)::numeric(20,2)::text as clearing
     from pur_documents d join journal_entries e on e.company_id = d.company_id
       and (e.reference = 'reallocation:' || d.number and d.kind = 'reallocation' or e.reference = 'late:' || d.number and d.kind = 'invoice'
         or e.reference = 'late:' || d.kind || ':' || d.number or e.reference = 'note:' || d.number and d.kind in ('supplier_credit_note','supplier_debit_note'))
     join journal_lines jl on jl.entry_id = e.id
     where d.shipment_id = $1 and d.company_id = $2 group by d.id, d.kind, d.number, e.number, e.reference order by e.number`, [id, c.companyId, inventory, cogs, await role(tx, c, 'clearing', today())]);
  const { rows: rolls } = await tx.query(
    `select status, count(*)::int as n, coalesce(sum(remaining_length), 0)::text as metres from rolls where shipment_id = $1 and company_id = $2 group by status order by status`, [id, c.companyId]);
  const { rows: [adj] } = await tx.query(
    `select coalesce(sum(amount) filter (where kind = 'shortage'), 0)::text as shortage, coalesce(sum(metres) filter (where kind = 'shortage'), 0)::text as shortage_metres
     from shipment_adjustments where shipment_id = $1`, [id]);
  const clearing = await role(tx, c, 'clearing', today());
  const { rows: [gl] } = await tx.query(
    // a document's own entry, or the entries posted beside it under its reference (late costs, reallocations, notes)
    `select coalesce(sum(jl.debit - jl.credit), 0)::numeric(20,2)::text as balance from journal_lines jl
     where jl.account_id = $3 and jl.entry_id in (
       select e.id from journal_entries e join pur_documents d on d.company_id = e.company_id
       where d.shipment_id = $1 and d.company_id = $2 and (e.id = d.entry_id or e.reference = d.kind || ':' || d.number
         or e.reference = 'late:' || d.kind || ':' || d.number or (d.kind = 'invoice' and e.reference = 'late:' || d.number)
         or (d.kind in ('supplier_credit_note','supplier_debit_note') and e.reference = 'note:' || d.number)))`, [id, c.companyId, clearing]);
  const { rows: [grni] } = await tx.query(
    `select coalesce(sum(qty - matched_qty), 0)::text as metres, coalesce(sum(carrying_open), 0)::text as amount from grni_lines where shipment_id = $1 and company_id = $2`, [id, c.companyId]);
  const { rows: claims } = await tx.query(
    `select id, number, reason, amount::text, collected::text, written_off::text, status from supplier_claims where shipment_id = $1 and company_id = $2 order by number`, [id, c.companyId]);
  const eligible = byKind.goods + byKind.direct + byKind.shared;
  const received = BigInt(recv.cost) + BigInt(late.amount);
  const expected = eligible - received - BigInt(adj.shortage);
  const glBalance = money(String(gl.balance));
  return {
    shipment: { id: ship.id, number: ship.number, name: ship.name, closed: ship.closed },
    sources: sources.map((r) => ({ ...r, base_amount: text(BigInt(r.base_amount)), metres: qtyText(BigInt(r.metres)) })),
    totals: { goods: text(byKind.goods), direct: text(byKind.direct), shared: text(byKind.shared), ineligible: text(byKind.ineligible), eligible: text(eligible) },
    corrections: [...corrections.values()].map((x) => ({ ...x, goods: text(x.goods), direct: text(x.direct), shared: text(x.shared), total: text(x.goods + x.direct + x.shared) })),
    items: items.map((r) => ({ item_id: r.item_id, code: r.code, name: r.name_ar, metres: qtyText(BigInt(r.metres)), received_metres: qtyText(BigInt(r.taken_metres)),
      open_metres: qtyText(BigInt(r.metres) - BigInt(r.taken_metres)), landed: text(BigInt(r.goods_base) + BigInt(r.shared_base)),
      taken: text(BigInt(r.goods_taken) + BigInt(r.shared_taken)) })),
    receipts: { events: recv.events, metres: qtyText(BigInt(recv.metres)), cost: text(BigInt(recv.cost)), later_adjustments: text(BigInt(late.amount)) },
    rolls: rolls.map((r) => ({ status: r.status, count: r.n, metres: qtyText(BigInt(r.metres)) })),
    shortages: { metres: qtyText(BigInt(adj.shortage_metres)), amount: text(BigInt(adj.shortage)) },
    fate: fateRows.map((r) => ({ document_id: r.document_id, kind: r.kind, number: r.number, entry_number: r.entry_number,
      inventory: r.inv, cogs: r.cogs, clearing_released: (-Number(r.clearing)).toFixed(2) })),
    fate_totals: {
      inventory: fateRows.reduce((t, r) => t + Number(r.inv), 0).toFixed(2), cogs: fateRows.reduce((t, r) => t + Number(r.cogs), 0).toFixed(2),
      // the stock's actual debit from this shipment: its receipts plus what later differences moved into stock
      inventory_debit: (Number(text(BigInt(recv.cost))) + fateRows.reduce((t, r) => t + Number(r.inv), 0)).toFixed(2),
    },
    clearing: { expected: text(expected), ledger: text(glBalance), difference: text(glBalance - expected), matches: glBalance === expected },
    grni: { metres: qtyText(BigInt(grni.metres)), amount: text(BigInt(grni.amount)) },
    claims: claims.map((r) => ({ ...r, amount: text(BigInt(r.amount)), collected: text(BigInt(r.collected)), written_off: text(BigInt(r.written_off)),
      open: text(BigInt(r.amount) - BigInt(r.collected) - BigInt(r.written_off)) })),
  };
}

export async function purchasingReports(tx: Tx, c: Ctx, input: { date?: string; item_id?: Id; party_id?: Id } = {}) {
  requireOp(c, 'fabric');
  const date = input.date && isDate(input.date) ? input.date : new Date().toISOString().slice(0, 10);
  const itemId = input.item_id ? whole(input.item_id, 'الصنف') : null;
  const { rows: rolls } = await tx.query(
    `select r.id, r.barcode, r.supplier_roll_no, r.status, r.original_length::text, r.remaining_length::text,
       i.code as item_code, s.number as shipment_number
     from rolls r join items i on i.id = r.item_id left join shipments s on s.id = r.shipment_id
     where r.company_id = $1 and ($2::int is null or r.item_id = $2) order by r.id desc limit ${cap(80)}`,
    [c.companyId, itemId]);
  const { rows: grni } = await tx.query(
    `select g.id, g.qty::text, g.matched_qty::text, g.historical_open::text, g.carrying_open::text, g.currency,
       i.code as item_code, s.number as shipment_number
     from grni_lines g join items i on i.id = g.item_id left join shipments s on s.id = g.shipment_id
     where g.company_id = $1 and g.original_open > 0 order by g.id`, [c.companyId]);
  const { rows: rounding } = await tx.query(
    `select i.code, v.bucket_rounding::text as rounding, v.qty::text, v.value::text, v.average::text
     from item_valuations v join items i on i.id = v.item_id
     where v.company_id = $1 and v.bucket_rounding <> 0 order by i.code`, [c.companyId]);
  const unallocated = await listUnallocated(tx, c);
  const lots = await listLots(tx, c, { party_id: input.party_id });
  const statement = input.party_id ? await asOfStatement(tx, c, { party_id: input.party_id, date }) : null;
  return {
    date,
    rolls: rolls.map((r) => ({ ...r, original_length: qtyText(BigInt(r.original_length)), remaining_length: qtyText(BigInt(r.remaining_length)) })),
    grni: grni.map((g) => ({
      ...g, qty: qtyText(BigInt(g.qty)), matched_qty: qtyText(BigInt(g.matched_qty)),
      historical_open: text(BigInt(g.historical_open)), carrying_open: text(BigInt(g.carrying_open)),
    })),
    rounding: rounding.map((r) => ({ ...r, rounding: text(BigInt(r.rounding)), qty: qtyText(BigInt(r.qty)), value: text(BigInt(r.value)), average: text(BigInt(r.average)) })),
    unallocated, lots, statement,
  };
}

// ---------------------------------------------------------------- a shipment cost paid directly (file 06 §6, file 10 §6)

export type CashCostInput = DocInput & {
  shipment_id: Id; cost_type: string; scope: 'shared' | 'direct'; item_id?: Id; reference: string; amount: Decimal;
  cash_account_id: Id; description: string;
  eligibility_confirmed?: boolean; not_previously_recorded_confirmed?: boolean; no_recoverable_vat_confirmed?: boolean;
};
export const COST_TYPES: Record<string, string> = {
  freight: 'نقل', clearance: 'تخليص', customs: 'رسم جمركي', insurance: 'تأمين', handling: 'مناولة', other: 'أخرى',
};
const refSql = (expr: string) => `lower(normalize(regexp_replace(${expr}, '\\s+', '', 'g'), NFKC))`;

// An eligible acquisition cost paid from a bank or cash account with no supplier invoice: debit the shipment's
// clearing account, credit the bank. It opens no supplier balance, adds no quantity and takes no input VAT; a cost
// with deductible VAT goes through a cost invoice and its payment. A known invoice number is refused here, so the
// same cost cannot be recorded twice (JRN-09, CORE-12).
export async function postCashCost(tx: Tx, c: Ctx, input: CashCostInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ cash_cost: { ...input, request_id: undefined } });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  if (input.eligibility_confirmed !== true) fail('أكد أن المبلغ تكلفة اقتناء مؤهلة لهذه الشحنة', 400, { field: 'eligibility_confirmed' });
  if (input.not_previously_recorded_confirmed !== true) fail('أكد أن التكلفة لم تسجل بمستند آخر', 400, { field: 'not_previously_recorded_confirmed' });
  if (input.no_recoverable_vat_confirmed !== true) fail('أكد أن المستند بلا ضريبة مدخلات قابلة للخصم؛ وإلا سجّل فاتورة تكلفة ثم سددها', 400, { field: 'no_recoverable_vat_confirmed' });
  if (!COST_TYPES[String(input.cost_type)]) fail('اختر نوع التكلفة', 400, { field: 'cost_type' });
  const description = String(input.description ?? '').trim();
  if (!description) fail('اكتب بيان التكلفة وصلتها بالاقتناء', 400, { field: 'description' });
  if (description.length > 500) fail('البيان حتى 500 حرف', 400, { field: 'description' });
  const reference = String(input.reference ?? '').trim();
  if (!reference) fail('أدخل مرجع مستند التكلفة', 400, { field: 'reference' });
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  if (heldBeforeControl(ship)) fail('الشحنة قبل انتقال السيطرة؛ لا تُحمّل عليها تكلفة اقتناء');
  if (ship.date && date < String(ship.date instanceof Date ? ship.date.toISOString() : ship.date).slice(0, 10)) fail('تاريخ التكلفة يسبق فتح الشحنة', 400, { field: 'date' });
  // a cost may reach the shipment before its goods invoice: it waits on the clearing account, and the allocation is
  // approved only once the goods are invoiced. A direct cost names an item the shipment carries or its orders state.
  const scope = input.scope === 'direct' ? 'direct' : 'shared';
  let itemId: number | null = null;
  if (scope === 'direct') {
    itemId = whole(input.item_id, 'الصنف');
    if (!(await shipmentItemIds(tx, c, ship.id)).includes(itemId)) fail('الصنف المستفيد ليس من أصناف الشحنة أو أوامرها المرتبطة', 400, { field: 'item_id' });
  } else if (input.item_id != null && String(input.item_id) !== '') fail('التكلفة المشتركة لا ترتبط بصنف مباشر', 400, { field: 'item_id' });
  const amount = amt(input.amount, 'المبلغ');
  if (amount <= 0n) fail('المبلغ موجب', 400, { field: 'amount' });
  const pay = whole(input.cash_account_id, 'حساب الدفع');
  const { payment } = await vatAccounts(tx, c);
  if (!payment.some((a) => a.id === pay)) fail('اختر حساب بنك أو صندوق حركة نشطًا', 400, { field: 'cash_account_id' });
  const { rows: known } = await tx.query(
    `select kind, number from pur_documents where company_id = $1 and kind in ('invoice','cash_cost') and external_ref is not null
       and ${refSql('external_ref')} = ${refSql('$2')} limit 1`, [c.companyId, reference]);
  if (known.length) fail(known[0].kind === 'invoice'
    ? `المرجع مسجل كفاتورة مشتريات ${known[0].number}؛ سدد الفاتورة من مصدرها ولا تسجلها تكلفة ثانية`
    : `المرجع مسجل سابقًا كتكلفة مدفوعة ${known[0].number}`, 409, { field: 'reference' });
  const { rows: drafts } = await tx.query(
    `select id from pur_drafts where company_id = $1 and external_ref is not null and posted_document_id is null and ${refSql('external_ref')} = ${refSql('$2')} limit 1`,
    [c.companyId, reference]);
  if (drafts.length) fail('المرجع موجود في مسودة فاتورة مشتريات؛ أكمل الفاتورة بدل تسجيل تكلفة مدفوعة', 409, { field: 'reference' });
  const clearing = await role(tx, c, 'clearing', date);
  const saved = await postJournal(tx, c, {
    kind: 'cash_cost', date, branchId: ship.branch_id, partyId: null, requestId,
    description: `${COST_TYPES[input.cost_type]} — ${description} (شحنة ${ship.number})`,
    lines: [{ account_id: clearing, debit: text(amount) }, { account_id: pay, credit: text(amount) }],
    shipmentId: ship.id, fingerprint, external: reference,
  });
  const late = await applyShipmentSource(tx, c, {
    documentId: saved.id, shipmentId: ship.id, itemId, kind: scope, pricing: 'metre', base: amount, metres: 0n, rolls: 0, date, clearing,
  });
  if (scope === 'shared') await tx.query(`update allocation_versions set status = 'stale' where company_id = $1 and shipment_id = $2 and status = 'approved'`, [c.companyId, ship.id]);
  if (late.length) {
    await postOwnedEntry(tx, c, {
      date, description: 'تسوية تكلفة لاحقة على متوسط الشركة', purpose: 'normal', branch_id: ship.branch_id,
      request_id: requestId ? `pur-late:${requestId}` : undefined, reference: `late:cash_cost:${saved.number}`,
      lines: late.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
  }
  return { ...saved, needs_allocation: scope === 'shared' };
}

// A customs declaration as its own document (spec 2026-10-21 D07): customs duty, and the import VAT on the declared base,
// paid by the company. The duty is acquisition cost on the shipment (shared, or direct on one item); the import VAT is
// input tax for its deductible share and cost for the rest; the bank or cash account is credited once. The declaration
// number is unique across this form and the invoice treatment IMP-PAID. Clearance fees are a service invoice, not here.
export type CustomsInput = DocInput & {
  shipment_id: Id; reference: string; declaration_date?: string; importer_confirmed?: boolean; description?: string;
  duty?: Decimal; duty_scope?: 'shared' | 'direct'; item_id?: Id;
  vat_base?: Decimal; vat?: Decimal; deductible_percent?: string | number; deductible_amount?: Decimal; deductible_confirmed?: boolean;
  payment_account_id: Id;
};
export async function postCustomsDeclaration(tx: Tx, c: Ctx, input: CustomsInput) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ customs: { ...input, request_id: undefined } });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const reference = String(input.reference ?? '').trim();
  if (!reference) fail('أدخل رقم البيان الجمركي', 400, { field: 'reference', code: 'field_invalid' });
  const ddate = String(input.declaration_date ?? date).trim();
  if (!isDate(ddate) || ddate > date) fail('تاريخ البيان صحيح ولا يتجاوز تاريخ القيد', 400, { field: 'declaration_date', code: 'field_invalid' });
  if (input.importer_confirmed !== true) fail('أكد أن المنشأة هي المستورد وفق البيان', 400, { field: 'importer_confirmed', code: 'field_invalid' });
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  if (heldBeforeControl(ship)) fail('الشحنة قبل انتقال السيطرة؛ لا تُحمّل عليها تكلفة اقتناء', 409, { code: 'source_not_ready' });
  const duty = input.duty == null || String(input.duty).trim() === '' ? 0n : amt(input.duty, 'الرسم الجمركي');
  const vat = input.vat == null || String(input.vat).trim() === '' ? 0n : amt(input.vat, 'ضريبة الاستيراد');
  if (duty === 0n && vat === 0n) fail('أدخل الرسم الجمركي أو ضريبة الاستيراد من البيان', 400, { code: 'field_invalid' });
  let base = 0n;
  if (vat > 0n) {
    if (input.vat_base == null || String(input.vat_base).trim() === '') fail('أدخل وعاء ضريبة الاستيراد من البيان', 400, { field: 'vat_base', code: 'field_invalid' });
    base = amt(input.vat_base, 'وعاء الضريبة');
    if (base <= 0n) fail('وعاء ضريبة الاستيراد موجب', 400, { field: 'vat_base', code: 'field_invalid' });
  }
  const pctH = input.deductible_percent == null || String(input.deductible_percent).trim() === '' ? 0n : parsePercent(input.deductible_percent, 'deductible_percent', 'نسبة الخصم المؤهلة');
  if (pctH > 0n && input.deductible_confirmed !== true) fail('أكد مراجعة أهلية خصم ضريبة الاستيراد ومستنداتها', 400, { field: 'deductible_confirmed', code: 'field_invalid' });
  const scope = input.duty_scope === 'direct' ? 'direct' : 'shared';
  let itemId: number | null = null;
  if (scope === 'direct') {
    itemId = whole(input.item_id, 'الصنف');
    if (!(await shipmentItemIds(tx, c, ship.id)).includes(itemId)) fail('الصنف المستفيد ليس من أصناف الشحنة أو أوامرها', 400, { field: 'item_id', code: 'source_missing' });
  }
  const pay = whole(input.payment_account_id, 'حساب السداد');
  const { payment } = await vatAccounts(tx, c);
  if (!payment.some((a) => a.id === pay)) fail('اختر حساب البنك أو الصندوق الذي سُدد منه البيان', 400, { field: 'payment_account_id', code: 'ineligible_account' });
  const key = customsKey(reference);
  const { rows: [used] } = await tx.query('select document_id from customs_declarations where company_id = $1 and customs_key = $2', [c.companyId, key]);
  if (used) fail('البيان الجمركي مسجل سابقًا (في فاتورة أو بيان مستقل)', 409, { field: 'reference', code: 'duplicate' });
  // the deductible part as an amount from the eligibility review, or as a share of the declared VAT
  const givenAmount = input.deductible_amount != null && String(input.deductible_amount).trim() !== '';
  if (givenAmount && input.deductible_confirmed !== true) fail('أكد مراجعة أهلية خصم ضريبة الاستيراد ومستنداتها', 400, { field: 'deductible_confirmed', code: 'field_invalid' });
  const recoverable = givenAmount ? amt(input.deductible_amount, 'المؤهل للخصم') : roundRatio(vat * pctH, 10000n);
  if (recoverable > vat) fail('المؤهل للخصم لا يتجاوز ضريبة البيان', 400, { field: 'deductible_amount', code: 'field_invalid' });
  const vatCost = vat - recoverable;
  const clearing = await role(tx, c, 'clearing', date);
  const lines: Line[] = [];
  if (duty + vatCost > 0n) lines.push({ account_id: clearing, debit: text(duty + vatCost) });
  if (recoverable > 0n) lines.push({ account_id: await role(tx, c, 'input_vat', date), debit: text(recoverable) });
  lines.push({ account_id: pay, credit: text(duty + vat) });
  const description = String(input.description ?? '').trim();
  const saved = await postJournal(tx, c, {
    kind: 'customs', date, branchId: ship.branch_id, partyId: null, requestId,
    description: `بيان جمركي ${reference}${description ? ' — ' + description : ''} (شحنة ${ship.number})`.slice(0, 500),
    lines, shipmentId: ship.id, fingerprint, external: reference,
  });
  await tx.query(
    `insert into customs_declarations(company_id, customs_key, reference, declaration_date, document_id, mechanism, base_halalas, tax_halalas)
     values ($1,$2,$3,$4,$5,'import_paid',$6::bigint,$7::bigint)`, [c.companyId, key, reference, ddate, saved.id, (base > 0n ? base : 1n).toString(), vat.toString()]);
  const late: Line[] = [];
  if (duty > 0n) late.push(...await applyShipmentSource(tx, c, { documentId: saved.id, shipmentId: ship.id, itemId, kind: scope, pricing: 'metre', base: duty, metres: 0n, rolls: 0, date, clearing }));
  // the non-deductible import VAT joins the shipment's shared costs
  if (vatCost > 0n) late.push(...await applyShipmentSource(tx, c, { documentId: saved.id, shipmentId: ship.id, itemId: null, kind: 'shared', pricing: 'metre', base: vatCost, metres: 0n, rolls: 0, date, clearing }));
  if (scope === 'shared' || vatCost > 0n) await tx.query(`update allocation_versions set status = 'stale' where company_id = $1 and shipment_id = $2 and status = 'approved'`, [c.companyId, ship.id]);
  if (late.length) {
    await postOwnedEntry(tx, c, {
      date, description: 'تسوية تكلفة لاحقة على متوسط الشركة', purpose: 'normal', branch_id: ship.branch_id,
      request_id: requestId ? `pur-late:${requestId}` : undefined, reference: `late:customs:${saved.number}`,
      lines: late.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
    }, { origin: 'invoice' });
  }
  return { ...saved, duty: text(duty), vat: text(vat), recoverable: text(recoverable), vat_cost: text(vatCost), needs_allocation: scope === 'shared' || vatCost > 0n };
}

// What the journal's shipment-cost screen offers: open shipments the company owns with goods on them, their items,
// and the bank or cash accounts a cost can be paid from.
// The items a shipment carries: invoiced on it, or stated by the purchase orders linked to it (not yet invoiced).
const SHIPMENT_ITEMS = `select k.shipment_id, k.item_id from item_caps k where k.company_id = $1 and k.shipment_id = any($2::int[])
  union select x.shipment_id, l.item_id from purchase_order_shipments x join purchase_orders o on o.id = x.order_id and o.state = 'approved'
    join purchase_order_lines l on l.order_id = o.id and l.kind = 'fabric' where o.company_id = $1 and x.shipment_id = any($2::int[])`;
async function shipmentItemIds(tx: Tx, c: Ctx, shipmentId: number) {
  const { rows } = await tx.query(SHIPMENT_ITEMS, [c.companyId, [shipmentId]]);
  return rows.map((r) => r.item_id as number);
}

export async function cashCostCatalog(tx: Tx, c: Ctx) {
  requireOp(c, 'fabric');
  // every open shipment; one before the transfer of control is shown with its reason and cannot take a cost
  const { rows: ships } = await tx.query(
    `select s.id, s.number, s.name, s.branch_id, s.date, s.ownership,
       exists (select 1 from item_caps k where k.shipment_id = s.id) as has_goods
     from shipments s where s.company_id = $1 and not s.closed order by s.id desc`, [c.companyId]);
  const { rows: items } = await tx.query(
    `select x.shipment_id, x.item_id, i.code, i.name_ar from (${SHIPMENT_ITEMS}) x join items i on i.id = x.item_id order by x.shipment_id, i.code`,
    [c.companyId, ships.map((s) => s.id)]);
  const { payment, defaults } = await vatAccounts(tx, c);
  return {
    shipments: ships.map((s) => ({ ...s,
      blocked: heldBeforeControl(s) ? 'قبل انتقال السيطرة — غيّر ملكية الشحنة أولًا' : null,
      note: s.has_goods ? null : 'لم تُفوتر بضاعتها بعد: تبقى التكلفة في وسيط الشحنة ويُعتمد التوزيع بعد فاتورة البضاعة',
      items: items.filter((i) => i.shipment_id === s.id).map((i) => ({ id: i.item_id, code: i.code, name: i.name_ar })) })),
    accounts: payment.map((a) => ({ id: a.id, code: a.code, name: a.name })), default_account_id: defaults.payment?.id ?? null,
    cost_types: Object.entries(COST_TYPES).map(([key, label]) => ({ key, label })),
  };
}

// One shipment as its card shows it: header and logistics, the orders it carries, every document that touched it,
// the cost per item (bought, direct, shared share, received), the allocation versions and the close checklist.
// The approved version's shares at both rounding levels: each allocation group (an order line, or an invoice line
// without an order) and its share, then that share split over the group's invoice lines by their weight.
async function lineShareRows(tx: Tx, c: Ctx, versionId: number | null) {
  if (!versionId) return [];
  const { rows } = await tx.query(
    `select s.group_key, s.item_id, i.code, i.name_ar, s.line_id, s.group_share::text, s.share::text, s.weight::text,
       d.id as document_id, d.number as document_number, d.external_ref, l.line_no, l.metres::text as metres, l.net_base::text as base,
       o.reference as order_reference, ol.line_no as order_line_no, v.method
     from allocation_line_shares s join allocation_versions v on v.id = s.version_id join items i on i.id = s.item_id
     left join purchasing_document_lines l on l.id = s.line_id left join pur_documents d on d.id = l.document_id
     left join purchase_order_lines ol on ol.id = l.order_line_id left join purchase_orders o on o.id = ol.order_id
     where s.version_id = $1 and s.company_id = $2 order by s.group_key, s.id`, [versionId, c.companyId]);
  return rows.map((r) => ({
    group_key: r.group_key, group_label: r.order_reference ? `${r.order_reference} / بند ${r.order_line_no}` : `فاتورة ${r.document_number ?? ''} / بند ${r.line_no ?? ''}`,
    item_id: r.item_id, code: r.code, name: r.name_ar, document_id: r.document_id, document_number: r.document_number, external_ref: r.external_ref, line_no: r.line_no,
    metres: r.metres == null ? null : qtyText(BigInt(r.metres)), base: r.base == null ? null : text(BigInt(r.base)),
    weight: r.method === 'metres' ? qtyText(BigInt(r.weight)) : r.method === 'rolls' ? r.weight : text(BigInt(r.weight)),
    group_share: text(BigInt(r.group_share)), share: text(BigInt(r.share)),
  }));
}

export async function readShipment(tx: Tx, c: Ctx, id: number) {
  requireOp(c, 'fabric');
  const { rows: [s] } = await tx.query(
    `select s.*, p.name as supplier_name, b.name as branch_name from shipments s left join parties p on p.id = s.supplier_id
     left join branches b on b.id = s.branch_id where s.id = $1 and s.company_id = $2`, [id, c.companyId]);
  if (!s) fail('الشحنة غير موجودة', 404);
  const { rows: orders } = await tx.query(
    `select o.id, o.reference, o.date, o.state, o.party_id, p.name as party_name, o.currency, x.linked_at
     from purchase_order_shipments x join purchase_orders o on o.id = x.order_id left join parties p on p.id = o.party_id
     where x.shipment_id = $1 order by o.id`, [id]);
  const { rows: docs } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.external_ref, d.currency, d.state, d.reversed_by, d.party_id, p.name as party_name, e.number as entry_number,
       (select coalesce(sum(base_amount),0)::text from shipment_sources ss where ss.document_id = d.id and ss.shipment_id = $1) as on_shipment
     from pur_documents d left join parties p on p.id = d.party_id left join journal_entries e on e.id = d.entry_id
     where d.company_id = $2 and (d.shipment_id = $1 or exists (select 1 from shipment_sources ss where ss.document_id = d.id and ss.shipment_id = $1))
     order by d.date, d.id`, [id, c.companyId]);
  const { rows: sources } = await tx.query(
    `select ss.id, ss.document_id, ss.item_id, ss.kind, ss.base_amount::text, ss.metres::text, ss.rolls, d.kind as doc_kind, d.number as doc_number,
       d.external_ref, d.currency, i.code as item_code, i.name_ar as item_name, l.line_no, l.description
     from shipment_sources ss join pur_documents d on d.id = ss.document_id left join items i on i.id = ss.item_id
     left join purchasing_document_lines l on l.id = ss.line_id
     where ss.shipment_id = $1 order by ss.id`, [id]);
  const { rows: caps } = await tx.query(
    `select k.*, i.code, i.name_ar,
       (select coalesce(sum(g.qty - g.cleared_qty), 0) from grni_lines g where g.shipment_id = k.shipment_id and g.item_id = k.item_id)::text as pending_grni
     from item_caps k join items i on i.id = k.item_id where k.shipment_id = $1 order by i.code`, [id]);
  const { rows: versions } = await tx.query(
    `select id, method, status, label, planning_only, created_at, shared_base::text, plan from allocation_versions where shipment_id = $1 and discarded_at is null order by id desc`, [id]);
  const { rows: grni } = await tx.query(
    `select g.id, g.item_id, i.code, i.name_ar, g.qty::text, (g.qty - g.matched_qty)::text as open_qty, g.historical_open::text, g.exception_reason from grni_lines g join items i on i.id = g.item_id
     where g.shipment_id = $1 order by g.id`, [id]);
  const { rows: events } = await tx.query(
    `select e.action, e.reason, e.evidence, e.before, e.after, e.created_at, u.full_name as by_name from shipment_events e left join users u on u.id = e.created_by
     where e.shipment_id = $1 order by e.id desc`, [id]);
  const cash = (v: unknown) => text(BigInt(String(v ?? '0')));
  return {
    shipment: { ...s, date: s.date && String(s.date instanceof Date ? s.date.toISOString() : s.date).slice(0, 10) },
    orders: orders.map((o) => ({ ...o, date: String(o.date instanceof Date ? o.date.toISOString() : o.date).slice(0, 10) })),
    documents: docs.map((d) => ({ ...d, on_shipment: cash(d.on_shipment) })),
    sources: sources.map((r) => ({ ...r, base_amount: cash(r.base_amount), metres: qtyText(BigInt(r.metres)) })),
    items: caps.map((k) => ({
      item_id: k.item_id, code: k.code, name: k.name_ar, pricing_unit: k.pricing_unit, metres: qtyText(BigInt(k.metres)), rolls: k.rolls,
      goods: cash(k.goods_base), shared: cash(k.shared_base), total: cash(BigInt(k.goods_base) + BigInt(k.shared_base)),
      received_metres: qtyText(BigInt(k.taken_metres)), received_rolls: k.taken_rolls, received_cost: cash(BigInt(k.goods_taken) + BigInt(k.shared_taken)),
      // physical (received in either way), billed (the source) and unmatched (received unbilled, not yet matched) apart
      physical_metres: qtyText(BigInt(k.taken_metres) + BigInt(k.pending_grni)), billed_metres: qtyText(BigInt(k.metres)),
      unmatched_metres: qtyText(BigInt(k.pending_grni)),
      open_metres: qtyText(BigInt(k.metres) - BigInt(k.taken_metres) - BigInt(k.pending_grni)),
    })),
    allocations: versions.map((v) => ({ ...v, shared_base: cash(v.shared_base) })),
    line_shares: await lineShareRows(tx, c, versions.find((v) => v.status === 'approved')?.id ?? null),
    unbilled: grni.map((g) => ({ ...g, qty: qtyText(BigInt(g.qty)), open_qty: qtyText(BigInt(g.open_qty)), historical_open: cash(g.historical_open) })),
    events,
    // the cycle stage the screens follow: gathering costs, ready to receive, or cost locked by the first receipt
    cost_locked: await costLocked(tx, c, id, false), ready_to_receive: await allocationReady(tx, c, id),
    checklist: await closeChecklist(tx, c, id),
  };
}

// The purchasing documents as a list a screen can filter: kind, supplier, shipment, order, text and dates. The supplier
// amount comes from the document's own lot (invoice, note, advance) in its currency, never recomputed.
export async function listDocuments(tx: Tx, c: Ctx, q: { kind?: string; party_id?: string | number; shipment_id?: string | number; order_id?: string | number; q?: string; from?: string; to?: string } = {}) {
  requireOp(c, 'fabric');
  const args: unknown[] = [c.companyId];
  const where = ['d.company_id = $1'];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replaceAll('?', `$${args.length}`)); };
  if (q.kind) add('d.kind = any(string_to_array(?, \',\'))', q.kind);
  if (q.party_id) add('d.party_id = ?', Number(q.party_id));
  if (q.shipment_id) add('d.shipment_id = ?', Number(q.shipment_id));
  if (q.order_id) add('exists (select 1 from purchasing_document_lines l where l.document_id = d.id and l.order_id = ?)', Number(q.order_id));
  if (q.from && isDate(q.from)) add('d.date >= ?', q.from);
  if (q.to && isDate(q.to)) add('d.date <= ?', q.to);
  if (q.q?.trim()) add('(d.number::text = ? or d.external_ref ilike \'%\' || ? || \'%\' or p.name ilike \'%\' || ? || \'%\')', q.q.trim());
  const { rows } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.currency, d.state, d.reversed_by, d.external_ref, d.party_id, p.name as party_name,
       d.shipment_id, s.number as shipment_number, d.order_id, o.reference as order_reference, e.number as entry_number, d.due_date,
       -- the document's own amount: the balance it opened, else the largest balance movement it made (a payment,
       -- an allocation, an offset, a refund), else its entry's total
       coalesce((select original::text from supplier_open x where x.document_id = d.id order by x.id limit 1),
         (select max(abs(remaining_delta))::text from lot_ledger g where g.document_id = d.id and g.remaining_delta <> 0),
         (select (sum(jl.debit) * 100)::bigint::text from journal_lines jl where jl.entry_id = d.entry_id)) as amount,
       (select remaining_original::text from supplier_open x where x.document_id = d.id order by x.id limit 1) as remaining,
       (select id from supplier_open x where x.document_id = d.id and x.kind = 'payable' order by x.id limit 1) as payable_id,
       exists (select 1 from pur_source_corrections k where k.source_document_id = d.id and k.kind = 'return') as returned
     from pur_documents d left join parties p on p.id = d.party_id left join shipments s on s.id = d.shipment_id
     left join purchase_orders o on o.id = d.order_id left join journal_entries e on e.id = d.entry_id
     where ${where.join(' and ')} order by d.date desc, d.id desc limit ${cap(300)}`, args);
  return rows.map((r) => ({
    ...r, date: day(r.date), due_date: r.due_date ? day(r.due_date) : null,
    amount: r.amount == null ? null : text(BigInt(r.amount)), remaining: r.remaining == null ? null : text(BigInt(r.remaining)),
    // an invoice's payment state (2026-11-19): reversed, paid, overdue, partly paid or unpaid
    pay_status: r.kind !== 'invoice' ? null : r.reversed_by || r.state === 'reversed' ? 'reversed' : r.remaining == null ? null
      : BigInt(r.remaining) <= 0n ? 'paid' : r.due_date && day(r.due_date)! < today() ? 'overdue' : r.amount != null && BigInt(r.remaining) < BigInt(r.amount) ? 'partial' : 'open',
  }));
}

// ---------------------------------------------------------------- reversing a posted purchase invoice (file 05 PINV-18)

// A posted invoice is reversed by a reversal document, never edited: its entry is mirrored, its supplier balance closed,
// its shipment sources and item quantities taken back. Refused once anything depends on it — a payment or allocation
// on its balance, a receipt or a later-cost replay on what it brought — because then the correction is a supplier
// note, a return or a later cost, each with its own document.
// The result of a posting by its request id, for a screen whose reply was lost (spec «unknown-result»). Company-scoped by
// row security like every read; a key of another company is simply not found.
export async function operationResult(tx: Tx, c: Ctx, requestId: string) {
  requireOp(c, 'fabric');
  const key = String(requestId ?? '').trim();
  if (!key) fail('رقم الطلب مطلوب', 400, { code: 'field_invalid' });
  const { rows: [d] } = await tx.query(
    `select d.id, d.kind, d.number, d.date, d.state, d.shipment_id, d.party_id, e.number as entry_number
     from pur_documents d left join journal_entries e on e.id = d.entry_id where d.company_id = $1 and d.request_id = $2`, [c.companyId, key]);
  return d ? { found: true, document: { ...d, date: day(d.date) } } : { found: false };
}

// Receipts with their shipment, items, warehouse, lengths, value and links to rolls and entry (spec C §10).
export async function listReceipts(tx: Tx, c: Ctx, q: { shipment_id?: string | number; item_id?: string | number; from?: string; to?: string; q?: string } = {}) {
  requireOp(c, 'fabric');
  const where = [`d.company_id = $1`, `d.kind in ('receipt','grni_receipt')`];
  const args: unknown[] = [c.companyId];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
  if (q.shipment_id) add('d.shipment_id = ?', Number(q.shipment_id));
  if (q.from && isDate(q.from)) add('d.date >= ?', q.from);
  if (q.to && isDate(q.to)) add('d.date <= ?', q.to);
  if (q.item_id) add('exists (select 1 from pur_document_links k join stock_events e on e.id = k.event_id where k.document_id = d.id and e.item_id = ?)', Number(q.item_id));
  if (q.q?.trim()) { args.push(`%${q.q.trim()}%`); where.push(`(d.number::text ilike $${args.length} or s.name ilike $${args.length} or exists (select 1 from pur_document_links k join rolls r on r.id = k.roll_id where k.document_id = d.id and r.barcode ilike $${args.length}))`); }
  const { rows } = await tx.query(
    `select d.id, d.number, d.kind, d.date, d.state, d.shipment_id, s.number as shipment_number, s.name as shipment_name, e.number as entry_number,
       coalesce((select json_agg(json_build_object('item_id', ev.item_id, 'code', i.code, 'name', i.name_ar, 'warehouse_id', ev.warehouse_id, 'warehouse', w.name,
         'metres', ev.qty::text, 'cost', ev.cost::text) order by ev.id)
         from pur_document_links k join stock_events ev on ev.id = k.event_id join items i on i.id = ev.item_id left join warehouses w on w.id = ev.warehouse_id
         where k.document_id = d.id), '[]') as lines,
       coalesce((select json_agg(json_build_object('id', r.id, 'barcode', r.barcode, 'item_id', r.item_id, 'metres', r.original_length::text, 'status', r.status) order by r.id)
         from pur_document_links k join rolls r on r.id = k.roll_id where k.document_id = d.id), '[]') as rolls
     from pur_documents d left join shipments s on s.id = d.shipment_id left join journal_entries e on e.id = d.entry_id
     where ${where.join(' and ')} order by d.date desc, d.id desc limit ${cap(300)}`, args);
  return rows.map((r) => {
    const lines = (r.lines as any[]).map((l) => ({ ...l, metres: qtyText(BigInt(l.metres)), cost: text(BigInt(l.cost)) }));
    return {
      ...r, date: day(r.date), lines, rolls: (r.rolls as any[]).map((x) => ({ ...x, metres: qtyText(BigInt(x.metres)) })),
      metres: qtyText(lines.reduce((t, l) => t + qty(l.metres), 0n)), value: text(lines.reduce((t, l) => t + money(l.cost), 0n)),
    };
  });
}

export async function reverseInvoice(tx: Tx, c: Ctx, id: number, input: { reason?: string; date?: string }) {
  requireOp(c, 'fabric');
  requireOp(c, 'reverse');
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب عكس الفاتورة', 400, { field: 'reason' });
  const { rows: [doc] } = await tx.query('select * from pur_documents where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!doc) fail('المستند غير موجود', 404);
  if (doc.kind !== 'invoice') fail('يُعكس من هذه الشاشة فاتورة المشتريات فقط');
  if (doc.reversed_by || doc.state === 'reversed') fail('الفاتورة معكوسة سابقًا', 409);
  const date = input.date && isDate(input.date) ? input.date : day(doc.date);
  if (date < day(doc.date)) fail('تاريخ العكس لا يسبق تاريخ الفاتورة');
  const { rows: lots } = await tx.query('select * from supplier_open where document_id = $1 for update', [id]);
  for (const lot of lots) {
    const { rows: [moves] } = await tx.query('select count(*)::int as n from lot_ledger where lot_id = $1', [lot.id]);
    if (moves.n > 1 || BigInt(lot.remaining_original) !== BigInt(lot.original)) fail('على الفاتورة سداد أو تخصيص أو إشعار؛ صححها بإشعار مورد بدل العكس', 409);
  }
  const { rows: adj } = await tx.query('select 1 from stock_cost_adjustments where document_id = $1 limit 1', [id]);
  if (adj.length) fail('دخلت تكلفة هذه الفاتورة المخزون أو المباع؛ صحح بإشعار مورد يتبع مصير الكمية', 409);
  const { rows: sources } = await tx.query('select * from shipment_sources where document_id = $1', [id]);
  const touched = new Set<number>();
  for (const src of sources) {
    const { rows: caps } = await tx.query('select * from item_caps where shipment_id = $1 for update', [src.shipment_id]);
    const { rows: [ship] } = await tx.query('select closed, number from shipments where id = $1', [src.shipment_id]);
    if (ship.closed) fail(`الشحنة ${ship.number} مقفلة؛ أعد فتحها بسبب قبل العكس`, 409);
    if (src.kind === 'shared' && caps.some((k) => BigInt(k.taken_metres) > 0n || Number(k.taken_rolls) > 0))
      fail(`بدأ الاستلام على الشحنة ${ship.number} بتوزيع يشمل هذه التكلفة؛ صحح بإشعار مورد`, 409);
    if (src.kind === 'goods' || src.kind === 'direct') {
      const cap = caps.find((k) => k.item_id === src.item_id);
      if (cap && (BigInt(cap.taken_metres) > 0n || Number(cap.taken_rolls) > 0)) fail(`استُلم الصنف من الشحنة ${ship.number}؛ استخدم مرتجع المورد أو إشعاره`, 409);
      if (cap) await tx.query(
        `update item_caps set metres = metres - $3::bigint, rolls = rolls - $4, goods_base = goods_base - $5::bigint where shipment_id = $1 and item_id = $2`,
        [src.shipment_id, src.item_id, src.metres, src.rolls, src.base_amount]);
    }
    touched.add(src.shipment_id);
  }
  const { rows: unalloc } = await tx.query('select * from unallocated_cost where document_id = $1 for update', [id]);
  for (const u of unalloc) if (BigInt(u.remaining_base) !== BigInt(u.base_amount)) fail('نُقلت تكلفة الفاتورة غير الموزعة إلى شحنة؛ صحح بإشعار', 409);
  // the mirror of every entry the invoice posted (the invoice, and its later-cost entry when there was one)
  const { rows: entries } = await tx.query(
    `select id, number, branch_id from journal_entries where company_id = $1 and (id = $2 or reference = $3) order by id`,
    [c.companyId, doc.entry_id, `late:${doc.number}`]);
  const saved = await insertDoc(tx, c, { kind: 'reversal', number: await nextNumber(tx, c, 'reversal'), date, branchId: doc.branch_id, partyId: doc.party_id,
    requestId: null, shipmentId: doc.shipment_id, entryId: null, fingerprint: JSON.stringify({ reverses: id }), currency: doc.currency, rate: BigInt(doc.fx_rate),
    external: null, reverses: id });
  const numbers: number[] = [];
  for (const e of entries) {
    const { rows: ol } = await tx.query('select account_id, debit::text, credit::text, party_id, cost_center_id, branch_id from journal_lines where entry_id = $1 order by line_no', [e.id]);
    const posted = await postOwnedEntry(tx, c, {
      date, description: `عكس فاتورة مشتريات ${doc.number} — ${reason}`.slice(0, 500), purpose: 'normal', branch_id: e.branch_id,
      reference: `reversal:${saved.number}`, reverses_entry_id: e.id,
      lines: ol.map((l) => ({ account_id: l.account_id, debit: Number(l.credit) ? l.credit : null, credit: Number(l.debit) ? l.debit : null,
        party_id: l.party_id, cost_center_id: l.cost_center_id, branch_id: l.branch_id })),
    }, { origin: 'invoice' });
    numbers.push(posted.number);
  }
  for (const lot of lots) await applyLotDelta(tx, c, lot.id, date, saved.id, {
    remaining: -BigInt(lot.remaining_original), carrying: -BigInt(lot.carrying_base), historical: -BigInt(lot.historical_base) });
  for (const u of unalloc) await tx.query('update unallocated_cost set remaining_base = 0 where id = $1', [u.id]);
  await tx.query('delete from shipment_sources where document_id = $1', [id]);
  await tx.query(`delete from item_caps where shipment_id = any($1::int[]) and metres = 0 and rolls = 0 and goods_base = 0 and shared_base = 0 and taken_metres = 0 and taken_rolls = 0`, [[...touched]]);
  for (const s of touched) await tx.query(`update allocation_versions set status = 'stale' where shipment_id = $1 and status = 'approved'`, [s]);
  await tx.query(`update pur_documents set reversed_by = $2, state = 'reversed' where id = $1`, [id, saved.id]);
  await audit(tx, c, 'pur.invoice.reverse', 'pur_document', id, { reason, after: { reversal: saved.id, entries: numbers } });
  return { id: saved.id, number: saved.number, reverses: id, entry_numbers: numbers };
}

// Reversing an isolated allocation (an advance applied to an invoice, or a credit offset against one; review 2026-10-22
// R06): the advance or credit and the invoice's payable come back by exactly what the allocation moved, with the mirror
// of its entry. No cash, quantity, cost or VAT moves. Refused, with the dependency named, when the allocation also
// changed shipment cost (a historical advance's acquisition adjustment) or a tax conversion. A payable paid since then
// simply opens again by the reversed amount.
export async function reverseApplication(tx: Tx, c: Ctx, id: number, input: { reason?: string; date?: string }) {
  requireOp(c, 'fabric');
  requireOp(c, 'reverse');
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب عكس التخصيص', 400, { field: 'reason' });
  const { rows: [doc] } = await tx.query('select * from pur_documents where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!doc) fail('المستند غير موجود', 404);
  if (!['apply_advance', 'offset'].includes(doc.kind)) fail('يُعكس هنا تخصيص مقدم أو مقاصة حق فقط؛ صحح المستندات الأخرى من مصدرها', 400, { code: 'business_rule' });
  if (doc.reversed_by || doc.state === 'reversed') fail('التخصيص معكوس سابقًا', 409, { code: 'duplicate' });
  const date = input.date && isDate(input.date) ? input.date : today();
  if (date < day(doc.date)) fail('تاريخ العكس لا يسبق تاريخ التخصيص', 400, { field: 'date' });
  const blockers: string[] = [];
  const { rows: adj } = await tx.query('select count(*)::int as n from stock_cost_adjustments where document_id = $1', [id]);
  if (adj[0].n) blockers.push('عدّل التخصيص تكلفة المخزون المستلم');
  const { rows: [e0] } = doc.entry_id ? await tx.query('select id, branch_id from journal_entries where id = $1', [doc.entry_id]) : { rows: [] as any[] };
  const { rows: ol } = e0 ? await tx.query('select account_id, debit::text, credit::text, party_id, cost_center_id, branch_id from journal_lines where entry_id = $1 order by line_no', [e0.id]) : { rows: [] as any[] };
  const taxAcc = await role(tx, c, 'tax_conversion', date).catch(() => null);
  const clearing = await role(tx, c, 'clearing', date);
  if (taxAcc && ol.some((l) => l.account_id === taxAcc)) blockers.push('سجل التخصيص فرق تحويل ضريبي');
  if (ol.some((l) => l.account_id === clearing)) blockers.push('خفّض التخصيص تكلفة الشحنة غير المستلمة');
  const { rows: moves } = await tx.query(
    `select g.lot_id, sum(g.remaining_delta)::text as remaining, sum(g.carrying_delta)::text as carrying, sum(g.historical_delta)::text as historical, o.kind, o.remaining_original::text as open
     from lot_ledger g join supplier_open o on o.id = g.lot_id where g.document_id = $1 group by g.lot_id, o.kind, o.remaining_original`, [id]);
  for (const m of moves) await tx.query('select id from supplier_open where id = $1 for update', [m.lot_id]);
  if (blockers.length) fail(`لا يُعكس هذا التخصيص منفردًا: ${blockers.join('؛ ')}. صححه بالمستند المؤيد من مصدره`, 409, { code: 'business_rule' });
  const saved = await insertDoc(tx, c, { kind: 'reversal', number: await nextNumber(tx, c, 'reversal'), date, branchId: doc.branch_id, partyId: doc.party_id,
    requestId: null, shipmentId: doc.shipment_id, entryId: null, fingerprint: JSON.stringify({ reverses: id }), currency: doc.currency, rate: BigInt(doc.fx_rate),
    external: null, reverses: id });
  let entryNumber: number | null = null;
  if (e0) {
    const posted = await postOwnedEntry(tx, c, {
      date, description: `عكس ${doc.kind === 'offset' ? 'مقاصة' : 'تخصيص مقدم'} ${doc.number} — ${reason}`.slice(0, 500), purpose: 'normal', branch_id: e0.branch_id,
      reference: `reversal:${saved.number}`, reverses_entry_id: e0.id,
      lines: ol.map((l) => ({ account_id: l.account_id, debit: Number(l.credit) ? l.credit : null, credit: Number(l.debit) ? l.debit : null,
        party_id: l.party_id, cost_center_id: l.cost_center_id, branch_id: l.branch_id })),
    }, { origin: 'invoice' });
    entryNumber = posted.number;
  }
  for (const m of moves) await applyLotDelta(tx, c, m.lot_id, date, saved.id, {
    remaining: -BigInt(m.remaining), carrying: -BigInt(m.carrying), historical: -BigInt(m.historical) });
  await tx.query(`update pur_documents set reversed_by = $2, state = 'reversed' where id = $1`, [id, saved.id]);
  await audit(tx, c, `pur.${doc.kind}.reverse`, 'pur_document', id, { reason, after: { reversal: saved.id, entry: entryNumber } });
  return { id: saved.id, number: saved.number, reverses: id, entry_number: entryNumber,
    lots: moves.map((m) => ({ lot_id: m.lot_id, kind: m.kind, restored: text(-BigInt(m.remaining)) })) };
}

// ---------------------------------------------------------------- shortages, quantity amendments and claims (file 06 §11–12)

// Metres of a shipment that will never arrive. Their share of the shipment's unreceived cost leaves the clearing account
// to a loss, or to a claim on the supplier or carrier; the received metres keep their own cost (the shortage is not
// loaded onto them). Needs the allocation the receipts use, so the share is the one the item really carries.
export async function postShortage(tx: Tx, c: Ctx, input: DocInput & {
  shipment_id: Id; item_id: Id; metres: Decimal; reason: string; outcome: 'loss' | 'claim'; party_id?: Id;
}) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ shortage: { ...input, request_id: undefined } });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب النقص ومستنده', 400, { field: 'reason' });
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  const itemId = whole(input.item_id, 'الصنف');
  const metres = mtr(input.metres, 'أمتار النقص');
  if (metres <= 0n) fail('أمتار النقص موجبة');
  if (!(await allocationReady(tx, c, ship.id))) fail('اعتمد توزيع التكاليف المشتركة الحالي قبل تسوية النقص');
  const { rows: [cap] } = await tx.query('select * from item_caps where shipment_id = $1 and item_id = $2 for update', [ship.id, itemId]);
  if (!cap) fail('الصنف ليس على الشحنة');
  const open = BigInt(cap.metres) - BigInt(cap.taken_metres);
  if (metres > open) fail(`النقص يتجاوز غير المستلم (${qtyText(open)} م)`);
  const goods = slice(BigInt(cap.goods_base) - BigInt(cap.goods_taken), metres, open - metres);
  const shared = slice(BigInt(cap.shared_base) - BigInt(cap.shared_taken), metres, open - metres);
  const amount = goods + shared;
  await tx.query(
    `update item_caps set taken_metres = taken_metres + $3::bigint, goods_taken = goods_taken + $4::bigint, shared_taken = shared_taken + $5::bigint
     where shipment_id = $1 and item_id = $2`, [ship.id, itemId, metres.toString(), goods.toString(), shared.toString()]);
  const outcome = input.outcome === 'claim' ? 'claim' : 'loss';
  const partyId = outcome === 'claim' ? whole(input.party_id, 'الطرف المطالب') : null;
  if (partyId) {
    const { rows: [p] } = await tx.query('select id from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
    if (!p) fail('الطرف المطالب غير موجود');
  }
  const lines: Line[] = amount === 0n ? [] : [
    { account_id: await role(tx, c, outcome === 'claim' ? 'claims' : 'loss', date), debit: text(amount), party_id: partyId },
    { account_id: await role(tx, c, 'clearing', date), credit: text(amount) },
  ];
  const saved = await postJournal(tx, c, {
    kind: 'shortage', date, branchId: ship.branch_id, partyId, requestId,
    description: `نقص ${qtyText(metres)} م في الشحنة ${ship.number} — ${reason}`.slice(0, 500), lines, shipmentId: ship.id, fingerprint,
  });
  let claimId: number | null = null;
  if (outcome === 'claim' && amount > 0n) claimId = (await insertClaim(tx, c, { partyId: partyId!, shipmentId: ship.id, sourceDocumentId: null, reason, amount, date, documentId: saved.id })).id;
  await tx.query(
    `insert into shipment_adjustments(company_id, shipment_id, item_id, kind, metres, amount, outcome, reason, document_id, claim_id, created_by)
     values ($1,$2,$3,'shortage',$4::bigint,$5::bigint,$6,$7,$8,$9,$10)`,
    [c.companyId, ship.id, itemId, metres.toString(), amount.toString(), outcome, reason, saved.id, claimId, c.userId]);
  return { ...saved, amount: text(amount), claim_id: claimId };
}

// Differences the distribution leaves: an item whose quantity is all received or settled while some of its distributed cost
// is still on the shipment clearing account (rounding between receipts, a cost that reached the item after its stock was in).
// They can only go to an expense; the stock already received keeps its cost.
async function residuesOf(tx: Tx, shipmentId: number) {
  const { rows } = await tx.query(
    `select k.item_id, i.code, i.name_ar, k.goods_base, k.shared_base, k.goods_taken, k.shared_taken, k.metres, k.taken_metres, k.rolls, k.taken_rolls
     from item_caps k join items i on i.id = k.item_id where k.shipment_id = $1 order by i.code`, [shipmentId]);
  return rows.map((k) => {
    const goods = BigInt(k.goods_base) - BigInt(k.goods_taken), shared = BigInt(k.shared_base) - BigInt(k.shared_taken);
    const done = BigInt(k.taken_metres) >= BigInt(k.metres) && Number(k.taken_rolls) >= Number(k.rolls);
    return { item_id: k.item_id as number, code: k.code as string, name: k.name_ar as string, goods, shared, amount: goods + shared, done };
  }).filter((r) => r.done && r.amount !== 0n);
}

export async function shipmentResidues(tx: Tx, c: Ctx, shipmentId: number) {
  requireOp(c, 'fabric');
  const rows = await residuesOf(tx, shipmentId);
  // the expense they may go to: any posting expense account; the default is the non-capitalisable costs role
  const { rows: accounts } = await tx.query(
    `select a.id, d.code, d.name from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and a.classification = 'expense' and not a.is_group and a.deleted_at is null order by d.code`, [c.companyId]);
  const fallback = await role(tx, c, 'ineligible', today()).catch(() => null);
  return { rows: rows.map((r) => ({ item_id: r.item_id, code: r.code, name: r.name, amount: text(r.amount) })), total: text(rows.reduce((t, r) => t + r.amount, 0n)),
    accounts, default_account_id: fallback };
}

export async function expenseResidues(tx: Tx, c: Ctx, input: DocInput & { shipment_id: Id; item_ids?: Id[]; account_id?: Id; reason?: string }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const requestId = input.request_id ? String(input.request_id) : null;
  const fingerprint = JSON.stringify({ residue: { ...input, request_id: undefined } });
  const again = await replay(tx, c, requestId, fingerprint);
  if (again) return again;
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  await tx.query('select 1 from item_caps where shipment_id = $1 for update', [ship.id]);
  const only = Array.isArray(input.item_ids) && input.item_ids.length ? new Set(input.item_ids.map(Number)) : null;
  const rows = (await residuesOf(tx, ship.id)).filter((r) => !only || only.has(r.item_id));
  if (!rows.length) fail('لا فروقات توزيع على هذه الشحنة');
  const total = rows.reduce((t, r) => t + r.amount, 0n);
  let expenseAcc: number;
  if (input.account_id) {
    const { rows: [a] } = await tx.query(
      `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
       where a.id = $1 and a.company_id = $2 and a.deleted_at is null and not a.is_group and a.classification = 'expense'`, [Number(input.account_id), c.companyId]);
    if (!a) fail('اختر حساب مصروف للترحيل', 400, { field: 'account_id' });
    expenseAcc = a.id;
  } else expenseAcc = await role(tx, c, 'ineligible', date);
  const clearing = await role(tx, c, 'clearing', date);
  const reason = String(input.reason ?? '').trim() || 'فروقات توزيع تكاليف الشحنة';
  const lines: Line[] = total > 0n
    ? [{ account_id: expenseAcc, debit: text(total) }, { account_id: clearing, credit: text(total) }]
    : [{ account_id: clearing, debit: text(-total) }, { account_id: expenseAcc, credit: text(-total) }];
  const saved = await postJournal(tx, c, {
    kind: 'residue', date, branchId: ship.branch_id, partyId: null, requestId,
    description: `فروقات توزيع الشحنة ${ship.number} إلى المصروفات — ${reason}`.slice(0, 500), lines, shipmentId: ship.id, fingerprint,
  });
  for (const r of rows) {
    await tx.query('update item_caps set goods_taken = goods_taken + $3::bigint, shared_taken = shared_taken + $4::bigint where shipment_id = $1 and item_id = $2',
      [ship.id, r.item_id, r.goods.toString(), r.shared.toString()]);
    await tx.query(
      `insert into shipment_adjustments(company_id, shipment_id, item_id, kind, metres, amount, outcome, reason, document_id, created_by)
       values ($1,$2,$3,'residue',0,$4::bigint,'expense',$5,$6,$7)`, [c.companyId, ship.id, r.item_id, r.amount.toString(), reason, saved.id, c.userId]);
  }
  return { ...saved, amount: text(total), items: rows.length };
}

// An accepted change to what the shipment is to deliver of an item (a contractual tolerance, a corrected count). It never
// goes below what was received or settled, posts nothing, and marks the allocation for review.
export async function amendQuantity(tx: Tx, c: Ctx, input: DocInput & { shipment_id: Id; item_id: Id; metres: Decimal; reason: string }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب تعديل الكمية ومستنده', 400, { field: 'reason' });
  const ship = await shipment(tx, c, whole(input.shipment_id, 'الشحنة'));
  const itemId = whole(input.item_id, 'الصنف');
  const metres = mtr(input.metres, 'الكمية المقبولة');
  const { rows: [cap] } = await tx.query('select * from item_caps where shipment_id = $1 and item_id = $2 for update', [ship.id, itemId]);
  if (!cap) fail('الصنف ليس على الشحنة');
  if (metres < BigInt(cap.taken_metres)) fail(`الكمية لا تقل عن المستلم والنقص المسوّى (${qtyText(BigInt(cap.taken_metres))} م)`);
  const delta = metres - BigInt(cap.metres);
  if (delta === 0n) fail('الكمية لم تتغير');
  await tx.query('update item_caps set metres = $3::bigint where shipment_id = $1 and item_id = $2', [ship.id, itemId, metres.toString()]);
  await tx.query(`update allocation_versions set status = 'stale' where shipment_id = $1 and status = 'approved'`, [ship.id]);
  const saved = await postJournal(tx, c, {
    kind: 'amend', date, branchId: ship.branch_id, partyId: null, requestId: null, lines: [],
    description: `تعديل كمية ${qtyText(BigInt(cap.metres))} → ${qtyText(metres)} م — ${reason}`.slice(0, 500), shipmentId: ship.id,
    fingerprint: JSON.stringify({ amend: ship.id, item: itemId, metres: qtyText(metres), at: Date.now() }),
  });
  await tx.query(
    `insert into shipment_adjustments(company_id, shipment_id, item_id, kind, metres, reason, document_id, created_by)
     values ($1,$2,$3,'amend',$4::bigint,$5,$6,$7)`, [c.companyId, ship.id, itemId, delta.toString(), reason, saved.id, c.userId]);
  return { ...saved, from: qtyText(BigInt(cap.metres)), to: qtyText(metres) };
}

async function insertClaim(tx: Tx, c: Ctx, a: { partyId: number; shipmentId: number | null; sourceDocumentId: number | null; reason: string; amount: bigint; date: string; documentId: number | null }) {
  const { rows: [n] } = await tx.query('select coalesce(max(number), 0) + 1 as n from supplier_claims where company_id = $1', [c.companyId]);
  const { rows: [row] } = await tx.query(
    `insert into supplier_claims(company_id, number, party_id, shipment_id, source_document_id, reason, amount, date, document_id, created_by)
     values ($1,$2,$3,$4,$5,$6,$7::bigint,$8,$9,$10) returning id, number`,
    [c.companyId, n.n, a.partyId, a.shipmentId, a.sourceDocumentId, a.reason, a.amount.toString(), a.date, a.documentId, c.userId]);
  return row as { id: number; number: number };
}

// A claim for a loss the books already carry (a damage, a shortage settled to loss): the right moves from the loss to
// the claim account, against one named counterparty and source.
export async function postClaim(tx: Tx, c: Ctx, input: DocInput & { party_id: Id; amount: Decimal; reason: string; shipment_id?: Id; source_document_id?: Id; supported?: boolean }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const reason = String(input.reason ?? '').trim();
  if (!reason) fail('اذكر سبب المطالبة', 400, { field: 'reason' });
  if (input.supported !== true) fail('أكد وجود المستند المؤيد للمطالبة (محضر نقص أو تلف أو مراسلة)', 400, { field: 'supported' });
  const partyId = whole(input.party_id, 'الطرف المطالب');
  const amount = amt(input.amount, 'مبلغ المطالبة');
  if (amount <= 0n) fail('مبلغ المطالبة موجب');
  const branchId = await branchOf(tx, c, input.branch_id);
  const shipmentId = input.shipment_id ? whole(input.shipment_id, 'الشحنة') : null;
  const saved = await postJournal(tx, c, {
    kind: 'claim', date, branchId: branchId!, partyId, requestId: input.request_id ? String(input.request_id) : null,
    description: `مطالبة — ${reason}`.slice(0, 500), shipmentId, fingerprint: JSON.stringify({ claim: { ...input, request_id: undefined } }),
    lines: [{ account_id: await role(tx, c, 'claims', date), debit: text(amount), party_id: partyId }, { account_id: await role(tx, c, 'loss', date), credit: text(amount) }],
  });
  const claim = await insertClaim(tx, c, { partyId, shipmentId, sourceDocumentId: input.source_document_id ? whole(input.source_document_id, 'المصدر') : null, reason, amount, date, documentId: saved.id });
  return { ...saved, claim_id: claim.id, claim_number: claim.number };
}

// Collecting or writing off one claim, never beyond what that claim still has open.
export async function settleClaim(tx: Tx, c: Ctx, id: number, input: DocInput & { kind: 'collect' | 'write_off'; amount: Decimal; cash_account_id?: Id; reason?: string }) {
  requireOp(c, 'fabric');
  const date = dated(input);
  const { rows: [cl] } = await tx.query('select * from supplier_claims where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!cl) fail('المطالبة غير موجودة', 404);
  const open = BigInt(cl.amount) - BigInt(cl.collected) - BigInt(cl.written_off);
  const amount = amt(input.amount, 'المبلغ');
  if (amount <= 0n || amount > open) fail(`المبلغ يتجاوز المفتوح على المطالبة (${text(open)})`);
  const kind = input.kind === 'write_off' ? 'write_off' : 'collect';
  let debit: number;
  if (kind === 'collect') {
    const cash = whole(input.cash_account_id, 'حساب القبض');
    const { payment } = await vatAccounts(tx, c);
    if (!payment.some((a) => a.id === cash)) fail('اختر حساب بنك أو صندوق حركة نشطًا');
    debit = cash;
  } else {
    if (!String(input.reason ?? '').trim()) fail('اذكر سبب شطب المطالبة', 400, { field: 'reason' });
    debit = await role(tx, c, 'loss', date);
  }
  // the claim's own shipment branch unless the user names one
  const { rows: [sb] } = cl.shipment_id ? await tx.query('select branch_id from shipments where id = $1', [cl.shipment_id]) : { rows: [] as any[] };
  const branchId = input.branch_id ? await branchOf(tx, c, input.branch_id) : sb?.branch_id ?? await branchOf(tx, c, undefined);
  const saved = await postJournal(tx, c, {
    kind: kind === 'collect' ? 'claim_collect' : 'claim_write_off', date, branchId: branchId!, partyId: cl.party_id, requestId: input.request_id ? String(input.request_id) : null,
    description: `${kind === 'collect' ? 'تحصيل' : 'شطب'} مطالبة ${cl.number}${input.reason ? ' — ' + input.reason : ''}`.slice(0, 500), shipmentId: cl.shipment_id,
    fingerprint: JSON.stringify({ claim_move: id, ...input, request_id: undefined }),
    lines: [{ account_id: debit, debit: text(amount) }, { account_id: await role(tx, c, 'claims', date), credit: text(amount), party_id: cl.party_id }],
  });
  const collected = BigInt(cl.collected) + (kind === 'collect' ? amount : 0n);
  const written = BigInt(cl.written_off) + (kind === 'write_off' ? amount : 0n);
  const status = collected + written === BigInt(cl.amount) ? 'closed' : 'partial';
  await tx.query('update supplier_claims set collected = $2::bigint, written_off = $3::bigint, status = $4 where id = $1', [id, collected.toString(), written.toString(), status]);
  await tx.query(`insert into supplier_claim_moves(company_id, claim_id, kind, amount, date, document_id, created_by) values ($1,$2,$3,$4::bigint,$5,$6,$7)`,
    [c.companyId, id, kind, amount.toString(), date, saved.id, c.userId]);
  return { ...saved, status, open: text(open - amount) };
}

export async function listClaims(tx: Tx, c: Ctx, q: { party_id?: string | number; status?: string; shipment_id?: string | number } = {}) {
  requireOp(c, 'fabric');
  const { rows } = await tx.query(
    `select k.*, p.name as party_name, s.number as shipment_number from supplier_claims k join parties p on p.id = k.party_id
     left join shipments s on s.id = k.shipment_id
     where k.company_id = $1 and ($2::int is null or k.party_id = $2) and ($3::text is null or k.status = $3) and ($4::int is null or k.shipment_id = $4)
     order by k.id desc`, [c.companyId, q.party_id ? Number(q.party_id) : null, q.status || null, q.shipment_id ? Number(q.shipment_id) : null]);
  return rows.map((k) => ({ ...k, date: day(k.date), amount: text(BigInt(k.amount)), collected: text(BigInt(k.collected)), written_off: text(BigInt(k.written_off)),
    open: text(BigInt(k.amount) - BigInt(k.collected) - BigInt(k.written_off)) }));
}

// A price note (credit or debit) on one posted invoice. The supplier side is that invoice's own balance (a credit beyond it
// becomes a credit balance); the VAT side takes the invoice's deductible share; the cost side is spread over the invoice's
// lines by their value and follows each line: goods and direct costs of a shipment move like a later direct cost (the
// received metres to stock or cost of goods sold, the rest on the clearing account), shared costs go to the shipment's
// items by their cost, costs with no shipment stay on the clearing account, and ineligible services on their expense.
async function postPriceNote(tx: Tx, c: Ctx, a: Omit<NoteInput, 'amount' | 'kind' | 'rate'> & { date: string; branchId: number; supplierId: number; currency: string; rate: bigint;
  amount: bigint; kind: 'credit' | 'debit'; sourceId: number; requestId: string | null; fingerprint: string }) {
  const { rows: [src] } = await tx.query('select * from pur_documents where id = $1 and company_id = $2', [a.sourceId, c.companyId]);
  if (!src || src.kind !== 'invoice') fail('مصدر الإشعار فاتورة مشتريات مرحّلة');
  if (src.reversed_by) fail('فاتورة المصدر معكوسة');
  if (src.party_id !== a.supplierId) fail('فاتورة المصدر لمورد آخر');
  if (src.currency !== a.currency) fail(`عملة الإشعار تختلف عن عملة الفاتورة (${src.currency})`);
  if (a.amount <= 0n) fail('مبلغ الإشعار موجب');
  await tx.query('select id from pur_documents where id = $1 for update', [src.id]);
  const sign = a.kind === 'credit' ? -1n : 1n;
  const vatOrig = amt(a.vat ?? '0', 'ضريبة الإشعار');
  const net = toBase(a.amount, a.rate), vat = toBase(vatOrig, a.rate);
  const { rows: [tc] } = await tx.query(
    `select coalesce(sum(amount_base),0)::text as tax, coalesce(sum(recoverable_base),0)::text as rec from document_tax_components where document_id = $1`, [src.id]);
  const vatRec = BigInt(tc.tax) > 0n ? roundRatio(vat * BigInt(tc.rec), BigInt(tc.tax)) : 0n;
  if (vat > 0n && BigInt(tc.tax) === 0n) fail('فاتورة المصدر بلا ضريبة؛ لا تُسجل ضريبة على إشعارها');
  // one correction balance per invoice (A03): returns and notes already recorded on it are consumed; the supplier's
  // open balance is not the only ceiling (a correction of a paid invoice becomes a named right on the supplier)
  if (a.kind === 'credit') {
    const bal = await sourceBalance(tx, c, src.id, null);
    if (net > bal.left.net || vat > bal.left.tax) {
      fail(`الإشعار يتجاوز الباقي القابل للتصحيح على الفاتورة ${src.number}: صافي ${text(bal.left.net > 0n ? bal.left.net : 0n)} وضريبة ${text(bal.left.tax > 0n ? bal.left.tax : 0n)} (بعد المرتجعات والإشعارات السابقة)`,
        409, { code: 'insufficient_remaining', left_net: text(bal.left.net), left_tax: text(bal.left.tax) });
    }
  }
  const costDelta = net + (vat - vatRec);
  const gross = a.amount + vatOrig, grossBase = net + vat;
  const date = a.date;
  const payAcc = await payables(tx, c, date, a.supplierId);
  const clearing = await role(tx, c, 'clearing', date);
  const lines: Line[] = [];
  // supplier side
  let payableDelta: { id: number; remaining: bigint; carrying: bigint } | null = null;
  let creditLot = 0n, creditCarrying = 0n;
  if (a.kind === 'credit') {
    const { rows: [open] } = await tx.query(`select * from supplier_open where document_id = $1 and kind = 'payable' for update`, [src.id]);
    let left = gross, leftBase = grossBase;
    if (open && BigInt(open.remaining_original) > 0n) {
      const take = left > BigInt(open.remaining_original) ? BigInt(open.remaining_original) : left;
      const takeBase = take === BigInt(open.remaining_original) ? BigInt(open.carrying_base) : roundRatio(BigInt(open.carrying_base) * take, BigInt(open.remaining_original));
      left -= take; leftBase -= takeBase;
      lines.push({ account_id: await payables(tx, c, date, a.supplierId, open), debit: text(takeBase), party_id: a.supplierId });
      payableDelta = { id: open.id, remaining: -take, carrying: -takeBase };
    }
    creditLot = left; creditCarrying = leftBase;
    if (left > 0n) lines.push({ account_id: payAcc, debit: text(leftBase), party_id: a.supplierId });
    if (vatRec > 0n) lines.push({ account_id: await role(tx, c, 'input_vat', date), credit: text(vatRec) });
  } else {
    lines.push({ account_id: payAcc, credit: text(grossBase), party_id: a.supplierId });
    if (vatRec > 0n) lines.push({ account_id: await role(tx, c, 'input_vat', date), debit: text(vatRec) });
  }
  // cost side: shares of the change over the source lines, then each share where its line lives
  const { rows: srcLines } = await tx.query('select id, kind, item_id, net_base::text, item_snapshot from purchasing_document_lines where document_id = $1 order by line_no', [src.id]);
  const weightOf = (l: any) => BigInt(l.net_base) > 0n ? BigInt(l.net_base) : 0n;
  if (!srcLines.some((l) => weightOf(l) > 0n)) fail('لا توجد بنود بقيمة في فاتورة المصدر');
  const lineShares = allocate(costDelta, srcLines.filter((l) => weightOf(l) > 0n).map((l) => ({ key: String(l.id), weight: weightOf(l) })));
  const saved = await postJournal(tx, c, {
    kind: a.kind === 'credit' ? 'supplier_credit_note' : 'supplier_debit_note', date, branchId: a.branchId, partyId: a.supplierId, requestId: a.requestId,
    description: (a.description?.trim() || (a.kind === 'credit' ? `إشعار دائن على فاتورة المشتريات ${src.number}` : `إشعار مدين على فاتورة المشتريات ${src.number}`)).slice(0, 500),
    lines: [], shipmentId: src.shipment_id, fingerprint: a.fingerprint, currency: a.currency, rate: a.rate,
    external: a.external_ref ? String(a.external_ref).trim() : null,
  });
  let toClearing = 0n;
  for (const share of lineShares) {
    if (share.amount === 0n) continue;
    const l = srcLines.find((x) => String(x.id) === share.key)!;
    const signed = sign * share.amount;
    if (l.kind === 'ineligible') {
      const own = (l.item_snapshot?.posting_account_id ?? l.item_snapshot?.expense_account_id) as number | undefined;
      const acc = own ?? await role(tx, c, 'ineligible', date);
      lines.push(signed < 0n ? { account_id: acc, credit: text(-signed) } : { account_id: acc, debit: text(signed) });
      continue;
    }
    const { rows: splits } = await tx.query('select shipment_id, base_amount::text from purchase_line_shipment_allocations where line_id = $1 order by id', [l.id]);
    const parts = splits.length ? allocate(signed, splits.map((x, i) => ({ key: `${i}`, weight: BigInt(x.base_amount) > 0n ? BigInt(x.base_amount) : 1n })))
      .map((p, i) => ({ shipmentId: splits[i].shipment_id as number | null, amount: p.amount })) : [{ shipmentId: null, amount: signed }];
    for (const part of parts) {
      if (part.amount === 0n) continue;
      toClearing += part.amount;
      if (part.shipmentId == null) continue;
      if (l.kind === 'goods' || l.kind === 'direct') {
        lines.push(...await applyShipmentSource(tx, c, { documentId: saved.id, shipmentId: part.shipmentId, itemId: l.item_id, kind: 'direct', pricing: 'metre',
          base: part.amount, metres: 0n, rolls: 0, date, clearing }));
      } else {
        // a shared cost changed: each item of the shipment takes its part by what it already carries
        const { rows: caps } = await tx.query('select item_id, (goods_base + shared_base)::text as w from item_caps where shipment_id = $1 order by item_id', [part.shipmentId]);
        const items = caps.filter((k) => BigInt(k.w) > 0n);
        if (!items.length) continue;
        for (const it of allocate(part.amount, items.map((k) => ({ key: String(k.item_id), weight: BigInt(k.w) })))) {
          if (it.amount === 0n) continue;
          lines.push(...await applyShipmentSource(tx, c, { documentId: saved.id, shipmentId: part.shipmentId, itemId: Number(it.key), kind: 'direct', pricing: 'metre',
            base: it.amount, metres: 0n, rolls: 0, date, clearing }));
        }
      }
    }
  }
  if (toClearing !== 0n) lines.push(toClearing < 0n ? { account_id: clearing, credit: text(-toClearing) } : { account_id: clearing, debit: text(toClearing) });
  const alive = lines.filter((l) => l.debit || l.credit);
  const entry = await postOwnedEntry(tx, c, {
    date, description: (a.kind === 'credit' ? `إشعار دائن على فاتورة المشتريات ${src.number}` : `إشعار مدين على فاتورة المشتريات ${src.number}`), purpose: 'normal',
    branch_id: a.branchId, reference: `note:${saved.number}`,
    lines: alive.map((l) => ({ account_id: l.account_id, debit: l.debit ?? null, credit: l.credit ?? null, party_id: l.party_id ?? null })),
  }, { origin: 'invoice' });
  if (payableDelta) await applyLotDelta(tx, c, payableDelta.id, date, saved.id, payableDelta);
  if (a.kind === 'credit' && creditLot > 0n) await insertLot(tx, c, { partyId: a.supplierId, documentId: saved.id, shipmentId: src.shipment_id, currency: a.currency, kind: 'credit',
    original: creditLot, carrying: creditCarrying, historical: creditCarrying, rate: a.rate, date, accountId: payAcc });
  if (a.kind === 'debit') await insertLot(tx, c, { partyId: a.supplierId, documentId: saved.id, shipmentId: src.shipment_id, currency: a.currency, kind: 'payable',
    original: gross, carrying: grossBase, historical: grossBase, rate: a.rate, date, accountId: payAcc });
  await tx.query(
    `insert into supplier_notes(company_id, document_id, source_document_id, return_document_id, kind, scope, metres, price_only) values ($1,$2,$3,null,$4,'price',0,true)`,
    [c.companyId, saved.id, src.id, a.kind]);
  await recordCorrection(tx, c, { documentId: saved.id, sourceId: src.id, kind: a.kind === 'credit' ? 'credit_note' : 'debit_note', net, tax: vat, rec: vatRec,
    reason: a.description?.trim() || null });
  return { ...saved, entry_number: entry.number, lot_kind: a.kind === 'credit' && creditLot > 0n ? 'credit' : a.kind === 'debit' ? 'payable' : 'applied', price_only: true,
    net: text(net), vat: text(vat), deductible_vat: text(vatRec) };
}

// ---------------------------------------------------------------- pricing the shipment's items from one reference item (file 07 §10.1)

// Price suggestions for every item of a shipment from one item's price: the margin the reference price gives on its own
// landed cost per unit (goods and direct plus its shared share), applied to each item's landed cost per unit. Works for
// any number of items, in metres or yards (0.9144 m). Nothing is written; accepting prices is a separate step.
export async function priceSuggestions(tx: Tx, c: Ctx, shipmentId: number, input: { anchor_item_id?: Id; anchor_price?: Decimal; unit?: string }) {
  requireOp(c, 'fabric');
  const { rows: [ship] } = await tx.query('select id, number from shipments where id = $1 and company_id = $2', [shipmentId, c.companyId]);
  if (!ship) fail('الشحنة غير موجودة', 404);
  const unit = input.unit === 'yard' ? 'yard' : 'metre';
  const caps = await capsOf(tx, ship.id);
  if (!caps.length) fail('لا توجد أصناف على الشحنة');
  const ready = await allocationReady(tx, c, ship.id);
  // landed cost per unit kept to six places of a halala: per metre = total ÷ metres; per yard = total × 0.9144 ÷ metres
  const SCALE = 1_000_000n;
  const per = (k: any) => {
    const metres = BigInt(k.metres);
    if (metres <= 0n) return null;
    const total = BigInt(k.goods_base) + BigInt(k.shared_base);
    return unit === 'yard' ? (total * 9144n * QTY * SCALE) / (metres * 10000n) : (total * QTY * SCALE) / metres;
  };
  const anchorId = whole(input.anchor_item_id, 'الصنف المرجعي');
  const anchor = caps.find((k) => k.item_id === anchorId);
  if (!anchor) fail('الصنف المرجعي ليس على الشحنة');
  const anchorCost = per(anchor);
  if (!anchorCost || anchorCost <= 0n) fail('لا تكلفة وحدة للصنف المرجعي (لا أمتار له)');
  const anchorPrice = amt(input.anchor_price, 'سعر الصنف المرجعي');
  if (anchorPrice <= 0n) fail('سعر الصنف المرجعي موجب');
  const { rows: names } = await tx.query('select id, code, name_ar from items where id = any($1::int[])', [caps.map((k) => k.item_id)]);
  // the card's current prices for this unit: the starting suggestion and what «restore card prices» brings back
  const { rows: cards } = await tx.query(
    `select p.item_id, p.wholesale_price::text, p.retail_price::text, p.sale_includes_tax from item_prices p join units u on u.id = p.unit_id
     where p.company_id = $1 and u.key = $2 and p.item_id = any($3::int[])`, [c.companyId, unit, caps.map((k) => k.item_id)]);
  const rows = caps.map((k) => {
    const cost = per(k);
    const n = names.find((x) => x.id === k.item_id);
    const card = cards.find((x) => x.item_id === k.item_id);
    const price = cost == null ? null : roundRatio(cost * anchorPrice, anchorCost);
    return {
      card_wholesale: card?.wholesale_price == null ? null : text(BigInt(card.wholesale_price)), card_retail: card?.retail_price == null ? null : text(BigInt(card.retail_price)),
      card_includes_tax: card?.sale_includes_tax ?? false,
      item_id: k.item_id, code: n?.code, name: n?.name_ar, unit,
      unit_cost: cost == null ? null : text(roundRatio(cost, SCALE)),
      price: price == null ? null : text(price),
      margin_pct: price == null || price === 0n ? null : (Number(price * 10000n - roundRatio(cost! * 10000n, SCALE)) / Number(price) / 100).toFixed(2),
    };
  });
  const margin = (Number(anchorPrice * SCALE - anchorCost) / Number(anchorPrice * SCALE) * 100).toFixed(4);
  return { shipment_id: ship.id, unit, anchor_item_id: anchorId, anchor_price: text(anchorPrice), margin_pct: margin, allocation_current: ready,
    note: ready ? null : 'التوزيع غير معتمد على المصادر الحالية؛ التكلفة مؤقتة', rows };
}

// Accepting suggested (or edited) prices onto the item cards, per sale unit. Only units the item allows; a price includes no
// tax. The card keeps its other prices.
export async function acceptPrices(tx: Tx, c: Ctx, input: { tier?: 'wholesale' | 'retail'; unit?: string; prices?: { item_id: Id; price: Decimal }[];
  preview?: boolean; effective_from?: string; reason?: string; shipment_id?: Id }) {
  requireOp(c, 'fabric');
  // writing scenario prices onto the cards is its own authorised step: a before/after list first, then a manager applies it
  const effective = input.effective_from && isDate(input.effective_from) ? input.effective_from : today();
  if (effective > today()) fail('سريان السعر من اليوم أو قبله؛ الأسعار المستقبلية غير مدعومة في البطاقة بعد', 400, { code: 'field_invalid', field: 'effective_from' });
  const tier = input.tier === 'retail' ? 'retail_price' : 'wholesale_price';
  if (input.preview) {
    const key0 = input.unit === 'yard' ? 'yard' : 'metre';
    const out = [];
    for (const p of input.prices ?? []) {
      const itemId = whole(p.item_id, 'الصنف');
      const { rows: [cur] } = await tx.query(
        `select i.code, i.name_ar, p.${tier}::text as price from items i left join item_prices p on p.item_id = i.id and p.unit_id = (select id from units where company_id = $1 and key = $3)
         where i.id = $2 and i.company_id = $1`, [c.companyId, itemId, key0]);
      out.push({ item_id: itemId, code: cur?.code, name: cur?.name_ar, tier, unit: key0, before: cur?.price == null ? null : text(BigInt(cur.price)), after: text(amt(p.price, 'السعر')), effective_from: effective });
    }
    return { preview: true, rows: out };
  }
  if (!isManager(c)) fail('تطبيق الأسعار على بطاقات الأصناف لمدير الشركة', 403, { code: 'not_permitted' });
  const key = input.unit === 'yard' ? 'yard' : 'metre';
  const { rows: [u] } = await tx.query('select id, name_ar, active from units where company_id = $1 and key = $2', [c.companyId, key]);
  if (!u || !u.active) fail('الوحدة غير متاحة');
  const done: { item_id: number; price: string }[] = [];
  for (const p of input.prices ?? []) {
    const itemId = whole(p.item_id, 'الصنف');
    const price = amt(p.price, 'السعر');
    const { rows: [prof] } = await tx.query('select allowed_unit_ids from item_unit_profiles where item_id = $1 and company_id = $2', [itemId, c.companyId]);
    if (prof && !prof.allowed_unit_ids.includes(u.id)) fail(`الوحدة «${u.name_ar}» غير مسموحة للصنف ${itemId}`);
    const { rows: [before] } = await tx.query(`select ${tier}::text as price from item_prices where item_id = $1 and unit_id = $2`, [itemId, u.id]);
    await tx.query(
      `insert into item_prices(company_id, item_id, unit_id, ${tier}) values ($1,$2,$3,$4::bigint)
       on conflict (item_id, unit_id) do update set ${tier} = excluded.${tier}`, [c.companyId, itemId, u.id, price.toString()]);
    await tx.query(
      `insert into item_price_changes(company_id, item_id, unit_id, tier, before_price, after_price, effective_from, shipment_id, reason, changed_by)
       values ($1,$2,$3,$4,$5::bigint,$6::bigint,$7,$8,$9,$10)`,
      [c.companyId, itemId, u.id, tier, before?.price ?? null, price.toString(), effective, input.shipment_id ? Number(input.shipment_id) : null, input.reason?.trim() || null, c.userId]);
    await audit(tx, c, 'item.price', 'item', itemId, { after: { [tier]: text(price), unit: key, source: 'shipment_pricing' } });
    done.push({ item_id: itemId, price: text(price) });
  }
  return { saved: done };
}

import type { Tx } from '../db/pools.ts';
import type { Ctx, VoucherKind } from '../core/types.ts';
import { VOUCHER_LABEL, requireOp } from '../core/types.ts';
import { fail } from '../core/errors.ts';
import { audit, today, isDate } from '../core/audit.ts';
import { sar, strictHalala, numberHalalasToStr, toStr } from '../core/money.ts';
import { postOwnedEntry, reverseAndPost, getEntry } from '../core/journal.ts';
import { lockCompanyWrite } from '../core/write-lock.ts';
import { resolveBranch, branchCash, packAccounts, channelRequestKey, channelRequestHash, conflictingDocument } from './invoices.ts';
import { commandObject, optionalId, optionalText } from '../core/command-validation.ts';
import { controlAccounts, partyControl } from './control.ts';
import { pageOf, pageQuery, type PageQuery } from '../core/paging.ts';


const VOUCHER_FIELDS = ['kind', 'branch_id', 'date', 'ref', 'sales_rep_id', 'cost_center_id', 'counterparty', 'method', 'cheque_no', 'cheque_date',
  'about', 'cash_account_id', 'cash_memo', 'notes', 'lines', 'request_id'];
const VOUCHER_LINE_FIELDS = ['account_id', 'party_id', 'amount', 'description', 'cost_center_id'];
function submittedVoucher(input: any, branchId: number, date: string) {
  commandObject(input, VOUCHER_FIELDS, 'السند');
  for (const key of ['branch_id', 'sales_rep_id', 'cost_center_id', 'cash_account_id']) optionalId(input[key], key);
  for (const key of ['ref', 'counterparty', 'cheque_no', 'cheque_date', 'about', 'cash_memo', 'notes']) optionalText(input[key], key === 'notes' ? 5000 : 500, key);
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 200) fail('أدخل من سطر واحد إلى 200 سطر للسند');
  return { kind: input.kind, branch_id: branchId, date, ref: input.ref ?? null, sales_rep_id: input.sales_rep_id ?? null, cost_center_id: input.cost_center_id ?? null,
    counterparty: input.counterparty ?? null, method: input.method ?? 'cash', cheque_no: input.cheque_no ?? null, cheque_date: input.cheque_date ?? null,
    about: input.about ?? null, cash_account_id: input.cash_account_id ?? null, cash_memo: input.cash_memo ?? null, notes: input.notes ?? null,
    lines: input.lines.map((l: any, i: number) => {
      commandObject(l, VOUCHER_LINE_FIELDS, `سطر السند ${i + 1}`);
      for (const key of ['account_id', 'party_id', 'cost_center_id']) optionalId(l[key], key);
      optionalText(l.description, 500, 'بيان السطر');
      return { account_id: l.account_id ?? null, party_id: l.party_id ?? null, amount: numberHalalasToStr(strictHalala(l.amount, `السطر ${i + 1}`)),
        description: l.description ?? null, cost_center_id: l.cost_center_id ?? null };
    }) };
}

// cash_group also contains unsettled receivables, so ancestry alone is not proof
// of cash eligibility. Existing explicit cash/bank roles are preserved; custom
// cash accounts require the dated, evidenced cash-flow definition.
async function assertVoucherCash(tx: Tx, c: Ctx, id: number, branchId: number, date: string, pack: Record<string, number>) {
  optionalId(id, 'حساب النقدية');
  const { rows: [a] } = await tx.query('select * from accounts where id=$1 and company_id=$2 and deleted_at is null', [id, c.companyId]);
  if (!a || a.is_group || a.classification !== 'asset' || a.closing !== 'permanent') fail('حساب النقدية يجب أن يكون أصلًا نقديًا دائمًا قابلًا للترحيل من الشركة نفسها');
  if (date < a.start_date || (a.stop_date && date > a.stop_date)) fail('حساب النقدية غير سارٍ في تاريخ السند');
  if (a.branch_id && a.branch_id !== branchId) fail('حساب النقدية يخص فرعًا آخر', 403);
  // An explicit noncash definition supersedes the legacy cash/bank role; only
  // absence of a dated definition may use the existing product-role fallback.
  const { explicitCashAccountKind } = await import('../core/cashflow.ts');
  const kind = await explicitCashAccountKind(tx, c, id, date);
  // The cash box the system itself created for this branch carries the same product role as pack.cash/bank
  // (branches added before their boxes were defined explicitly keep working).
  const branchBox = kind === null && id !== pack.cash && id !== pack.bank
    && (await tx.query('select 1 from branches where id = $1 and company_id = $2 and cash_account_id = $3', [branchId, c.companyId, id])).rows.length > 0;
  // Sitting under the cash group is not evidence: that group also holds non-cash items (collections pending settlement).
  if (kind !== 'cash' && kind !== 'cash_equivalent' && (kind !== null || (id !== pack.cash && id !== pack.bank && !branchBox)))
    fail('الحساب غير معرف صراحةً كنقد أو ما في حكمه في تاريخ السند — لا يكفي اسمه أو مجموعته');
}

// سند قبض: cash/bank debited, lines credited.  سند صرف: lines debited, cash/bank credited.
// A line may name a customer/supplier: its control account is used with the party on the line (subsidiary ledger).
export async function createVoucher(tx: Tx, c: Ctx, input: any) {
  requireOp(c, 'post');
  await lockCompanyWrite(tx, c.companyId);
  commandObject(input, VOUCHER_FIELDS, 'السند');
  const kind: VoucherKind = input.kind;
  if (kind !== 'receipt' && kind !== 'payment') fail('نوع السند: قبض أو صرف (للقيود العامة استخدم سند القيد)');
  optionalId(input.branch_id, 'الفرع');
  const requestId = channelRequestKey(input.request_id);
  const branchId = await resolveBranch(tx, c, input.branch_id);
  const date = input.date ?? today();
  if (!isDate(date)) fail('التاريخ غير صالح');
  if (input.method !== undefined && input.method !== null && !['cash', 'cheque'].includes(input.method)) fail('طريقة السند: نقد أو شيك');
  const requestHash = channelRequestHash(submittedVoucher(input, branchId, date));
  if (requestId) {
    const { rows: [ex] } = await tx.query('select id, kind, number, request_hash from vouchers where company_id = $1 and request_id = $2', [c.companyId, requestId]);
    if (ex) {
      if (ex.request_hash !== requestHash) conflictingDocument('voucher', ex);
      return getVoucher(tx, c, ex.id);
    }
  }
  if (input.method === 'cheque' && !input.cheque_no) fail('أدخل رقم الشيك');
  const pack = await packAccounts(tx, c);
  const lines: { account_id: number; party_id: number | null; amount: number; description: string | null; cost_center_id: number | null }[] = [];
  for (const [i, l] of (input.lines ?? []).entries()) {
    const amount = strictHalala(l.amount, `السطر ${i + 1}`);
    if (!l.account_id && !l.party_id && !amount) continue;
    if (amount <= 0) fail(`السطر ${i + 1}: أدخل المبلغ`);
    let accountId = l.account_id ?? null, partyId = l.party_id ?? null;
    if (partyId) {
      const { rows: [p] } = await tx.query('select kind from parties where id = $1 and company_id = $2', [partyId, c.companyId]);
      if (!p) fail(`السطر ${i + 1}: الطرف غير موجود`);
      // A named account must be one of this kind's control accounts (to settle a balance kept on its source account).
      if (accountId && !(await controlAccounts(tx, c, p.kind)).includes(Number(accountId)))
        fail(`السطر ${i + 1}: حساب الطرف يكون أحد حسابات ${p.kind === 'customer' ? 'العملاء' : 'الموردين'} المرتبطة`);
      // a supplier whose invoices live on the purchasing engine is paid against those invoices (سندات الموردين), so the
      // supplier's open balances and the ledger stay one; a general voucher would lower the ledger and not the invoice
      if (p.kind === 'supplier') {
        const { rows: lots } = await tx.query('select 1 from supplier_open where company_id = $1 and party_id = $2 limit 1', [c.companyId, partyId]);
        if (lots.length) fail(`السطر ${i + 1}: هذا المورد له فواتير على دورة المشتريات؛ سدده من «سندات الموردين» على فاتورته`);
      }
      accountId = accountId ? Number(accountId) : await partyControl(tx, c, partyId);
    }
    if (!accountId) fail(`السطر ${i + 1}: اختر الحساب أو العميل/المورد`);
    lines.push({ account_id: accountId, party_id: partyId, amount, description: l.description ?? null, cost_center_id: l.cost_center_id ?? input.cost_center_id ?? null });
  }
  if (!lines.length) fail('أدخل سطرًا واحدًا على الأقل');
  const cashId = input.cash_account_id ?? await branchCash(tx, c, branchId);
  await assertVoucherCash(tx, c, cashId, branchId, date, pack);
  if (lines.some((l) => l.account_id === cashId && !l.party_id)) fail('لا يمكن أن يكون الطرف النقدي هو نفس حساب السطر');
  const total = lines.reduce((s, l) => s + l.amount, 0);
  numberHalalasToStr(total, 'إجمالي السند');
  const { rows: [{ n: number }] } = await tx.query(
    `insert into doc_sequences(company_id, kind, next) values ($1,$2,2) on conflict (company_id, kind) do update set next = doc_sequences.next + 1 returning next - 1 as n`, [c.companyId, `v_${kind}`]);
  const { rows: [v] } = await tx.query(
    `insert into vouchers(company_id, kind, number, branch_id, date, ref, sales_rep_id, cost_center_id, counterparty, method, cheque_no, cheque_date, about, cash_account_id, cash_memo, notes, total,
       created_by, created_by_name, via, request_id, request_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) returning id`,
    [c.companyId, kind, number, branchId, date, input.ref ?? null, input.sales_rep_id ?? null, input.cost_center_id ?? null, input.counterparty ?? null,
      input.method ?? 'cash', input.cheque_no ?? null, input.cheque_date ?? null, input.about ?? null, cashId, input.cash_memo ?? null, input.notes ?? null, total,
      c.userId, c.userName, c.via === 'ai' ? 'ai' : c.via === 'seed' ? 'seed' : 'web', requestId, requestId ? requestHash : null]);
  for (const l of lines)
    await tx.query(`insert into voucher_lines(company_id, voucher_id, branch_id, account_id, party_id, description, amount, cost_center_id) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [c.companyId, v.id, branchId, l.account_id, l.party_id, l.description, l.amount, l.cost_center_id]);
  const amt = (h: number) => numberHalalasToStr(h);
  const J: any[] = lines.map((l) => ({ account_id: l.account_id, party_id: l.party_id, cost_center_id: l.cost_center_id, description: l.description,
    debit: kind === 'payment' ? amt(l.amount) : null, credit: kind === 'receipt' ? amt(l.amount) : null }));
  const cashLine = { account_id: cashId, description: input.cash_memo ?? null, debit: kind === 'receipt' ? amt(total) : null, credit: kind === 'payment' ? amt(total) : null };
  if (kind === 'receipt') J.unshift(cashLine); else J.push(cashLine);
  const entry = await postOwnedEntry(tx, c, {
    date, description: `${VOUCHER_LABEL[kind]} رقم ${number}${input.about ? ' - ' + input.about : input.counterparty ? ' - ' + input.counterparty : ''}`.slice(0, 500),
    purpose: 'normal', reference: input.ref ?? null, branch_id: branchId, lines: J,
  }, { origin: 'voucher' });
  await tx.query('update vouchers set entry_id = $2 where id = $1', [v.id, entry.id]);
  await audit(tx, c, 'voucher.create', `voucher:${kind}`, v.id, { after: { number, total: sar(total), entry: entry.number } });
  return getVoucher(tx, c, v.id);
}

// Vouchers are never deleted: voiding posts a linked full reversal (§17.2) and marks the voucher.
export async function voidVoucher(tx: Tx, c: Ctx, id: number, reason?: string, date?: string) {
  requireOp(c, 'reverse');
  await lockCompanyWrite(tx, c.companyId);
  const { rows: [v] } = await tx.query('select * from vouchers where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!v) fail('السند غير موجود', 404);
  if (c.role === 'employee' && c.branchId && v.branch_id !== c.branchId) fail('لا تملك صلاحية على هذا الفرع', 403);
  if (v.status === 'voided') fail('السند ملغى مسبقًا');
  const rev = await reverseAndPost(tx, c, v.entry_id, date ?? today(), `إلغاء ${VOUCHER_LABEL[v.kind as VoucherKind]} رقم ${v.number}${reason ? ' - ' + reason : ''}`.slice(0, 500));
  await tx.query(`update vouchers set status = 'voided', void_entry_id = $2 where id = $1`, [id, rev.id]);
  await audit(tx, c, 'voucher.void', `voucher:${v.kind}`, id, { reason });
  return getVoucher(tx, c, id);
}

export async function getVoucher(tx: Tx, c: Ctx, id: number) {
  const { rows: [v] } = await tx.query(
    `select v.*, v.total::text as _total_halalas, b.name as branch_name, r.name as sales_rep_name, cc.name as cost_center_name, e.number as entry_number, ve.number as void_entry_number
     from vouchers v join branches b on b.id = v.branch_id left join sales_reps r on r.id = v.sales_rep_id left join cost_centers cc on cc.id = v.cost_center_id
     left join journal_entries e on e.id = v.entry_id left join journal_entries ve on ve.id = v.void_entry_id where v.id = $1 and v.company_id = $2`, [id, c.companyId]);
  if (!v) return fail('السند غير موجود', 404);
  const entry = await getEntry(tx, c, v.entry_id);
  const { rows: lines } = await tx.query(
    `select l.*, l.amount::text as _amount_halalas, p.name as party_name from voucher_lines l left join parties p on p.id = l.party_id where l.voucher_id = $1 order by l.id`, [id]);
  const cashLine = entry.lines.find((l) => l.account_id === v.cash_account_id && !l.party_id);
  return {
    id: v.id, request_id: v.request_id, kind: v.kind, label: VOUCHER_LABEL[v.kind as VoucherKind], number: v.number, date: v.date, status: v.status, branch_id: v.branch_id, branch_name: v.branch_name,
    ref: v.ref, sales_rep_id: v.sales_rep_id, sales_rep_name: v.sales_rep_name, cost_center_id: v.cost_center_id, cost_center_name: v.cost_center_name,
    counterparty: v.counterparty, method: v.method, cheque_no: v.cheque_no, cheque_date: v.cheque_date, about: v.about,
    cash_account_id: v.cash_account_id, cash_account_code: cashLine?.account_code, cash_account_name: cashLine?.account_name, cash_memo: v.cash_memo,
    notes: v.notes, total: sar(v.total), total_exact: toStr(BigInt(v._total_halalas)), created_by_name: v.created_by_name, via: v.via, created_at: v.created_at,
    entry_id: v.entry_id, entry_number: v.entry_number, void_entry_number: v.void_entry_number,
    lines: lines.map((l) => {
      const el = entry.lines.find((x) => x.account_id === l.account_id && (x.party_id ?? null) === (l.party_id ?? null));
      return { account_id: l.account_id, account_code: el?.account_code, account_name: el?.account_name, party_id: l.party_id, party_name: l.party_name, description: l.description, amount: sar(l.amount), amount_exact: toStr(BigInt(l._amount_halalas)) };
    }),
    journal: entry.lines.map((l) => ({ account_code: l.account_code, account_name: l.account_name, debit: Number(l.debit), credit: Number(l.credit), debit_exact: l.debit, credit_exact: l.credit, party_name: l.party_name })),
  };
}

export async function findVoucher(tx: Tx, c: Ctx, kind: VoucherKind, number: number) {
  const { rows } = await tx.query('select id from vouchers where company_id = $1 and kind = $2 and number = $3', [c.companyId, kind, number]);
  if (!rows.length) fail(`${VOUCHER_LABEL[kind]} رقم ${number} غير موجود`, 404);
  return getVoucher(tx, c, rows[0].id);
}

export async function voucherNav(tx: Tx, c: Ctx, kind: VoucherKind) {
  const { rows } = await tx.query('select number from vouchers where company_id = $1 and kind = $2 order by number', [c.companyId, kind]);
  return rows.map((r) => r.number as number);
}

export async function listVouchers(tx: Tx, c: Ctx, f: { kind?: VoucherKind; from?: string; to?: string; branch_id?: number } & PageQuery) {
  const sql =
    `select v.id, v.kind, v.number, v.date, v.counterparty, v.about, v.total, v.total::text as _total_halalas, v.status, b.name as branch_name, v.created_by_name, v.via
     from vouchers v join branches b on b.id = v.branch_id
     where v.company_id = $1 and ($2::text is null or kind = $2) and ($3::date is null or date >= $3) and ($4::date is null or date <= $4) and ($5::int is null or v.branch_id = $5)
     order by date desc, number desc`;
  const args = [c.companyId, f.kind ?? null, f.from ?? null, f.to ?? null, f.branch_id ?? null];
  const shape = (r: any) => { const { _total_halalas, ...publicFields } = r; return { ...publicFields, label: VOUCHER_LABEL[r.kind as VoucherKind], total: sar(r.total), total_exact: toStr(BigInt(_total_halalas)) }; };
  if (pageOf(f)) { const pg = await pageQuery(tx, sql, args, f); return { ...pg, rows: pg.rows.map(shape) }; }
  return (await tx.query(`${sql} limit 500`, args)).rows.map(shape);
}

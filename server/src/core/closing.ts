import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { requireOp } from './types.ts';
import { fail } from './errors.ts';
import { audit, bumpBook } from './audit.ts';
import { fromDb, parseAmount, toStr } from './money.ts';
import { consumeReauth } from './reauth.ts';
import { postOwnedEntry } from './journal.ts';
import { incomeStatement, balanceSheet, equityChanges } from './statements.ts';
import { freeze } from './snapshots.ts';
import { definitionsAsOf } from './accounts.ts';
import { YEAR_LABEL } from './fiscal.ts';
import { lockCompanyWrite } from './write-lock.ts';

// What is still left in each result (temporary) account for the year, including earlier closings (§25.3).
export async function remainders(tx: Tx, c: Ctx, year: any) {
  const { rows } = await tx.query(
    `select jl.account_id, coalesce(sum(jl.debit - jl.credit),0)::text as v from journal_lines jl join accounts a on a.id = jl.account_id
     where jl.company_id = $1 and a.closing = 'temporary' and jl.date between $2 and $3 group by jl.account_id`, [c.companyId, year.start_date, year.end_date]);
  return rows.map((r) => ({ account_id: r.account_id as number, v: fromDb(r.v) })).filter((r) => r.v !== 0n);
}

export async function closingPreview(tx: Tx, c: Ctx, yearId: number) {
  const { rows: [y] } = await tx.query('select * from fiscal_years where id = $1 and company_id = $2', [yearId, c.companyId]);
  if (!y) fail('السنة غير موجودة', 404);
  const rem = await remainders(tx, c, y);
  const defs = await definitionsAsOf(tx, c.companyId, y.end_date);
  const net = rem.reduce((s, r) => s - r.v, 0n);
  const blockers = await finalBlockers(tx, c, y);
  const { rows: runs } = await tx.query(
    `select r.id, r.run_no, r.mode, r.kind, r.amount, r.user_name, r.reason, r.at, r.entry_id,
            (select x.number from journal_entries x where x.reverses_entry_id = r.entry_id) as reversed_by
     from closing_runs r where r.year_id = $1 order by r.run_no`, [y.id]);
  const { rows: [co] } = await tx.query('select result_account_id, book_version from companies where id = $1', [c.companyId]);
  const proposed = co.result_account_id
    ? [...expectedClose(rem, net, co.result_account_id).entries()].filter(([, v]) => v !== 0n).map(([id, v]) => {
      const def = defs.get(id);
      return { account_id: id, code: def?.code ?? '', name: def?.name ?? '', debit: v > 0n ? toStr(v) : null, credit: v < 0n ? toStr(-v) : null };
    })
    : [];
  return { year: { ...y, status_label: YEAR_LABEL[y.status] }, book_version: co.book_version,
    lines: rem.map((r) => ({ account_id: r.account_id, code: defs.get(r.account_id)!.code, name: defs.get(r.account_id)!.name, remaining: toStr(r.v) })),
    proposed, net_result: toStr(net), blockers, runs };
}

// The close the service will post. Debit-positive: a credit balance (v < 0) is debited back.
function expectedClose(rem: { account_id: number; v: bigint }[], net: bigint, resultId: number) {
  const out = new Map<number, bigint>();
  for (const r of rem) out.set(r.account_id, -r.v);
  if (net !== 0n) out.set(resultId, (out.get(resultId) ?? 0n) - net);
  return out;
}

function givenClose(lines: { account_id: number; debit?: string | null; credit?: string | null }[]) {
  const out = new Map<number, bigint>();
  for (const l of lines) {
    if (!l?.account_id) fail('سطر إقفال بلا حساب');
    if (out.has(l.account_id)) fail('تكرر حساب في أسطر الإقفال');
    const debit = parseAmount(l.debit ?? '', 'مدين') ?? 0n;
    const credit = parseAmount(l.credit ?? '', 'دائن') ?? 0n;
    if ((debit === 0n) === (credit === 0n)) fail('كل سطر إقفال يحتاج مدينًا أو دائنًا واحدًا');
    out.set(l.account_id, debit - credit);
  }
  return out;
}

function sameClose(expect: Map<number, bigint>, got: Map<number, bigint>) {
  if (expect.size !== got.size) return false;
  for (const [id, v] of expect) if (got.get(id) !== v) return false;
  return true;
}

async function finalBlockers(tx: Tx, c: Ctx, y: any) {
  const out: string[] = [];
  const { rows: [co] } = await tx.query('select result_account_id from companies where id = $1', [c.companyId]);
  if (!co.result_account_id) out.push('حدد حساب تحويل النتيجة');
  else {
    const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2', [co.result_account_id, c.companyId]);
    if (!a || a.is_group || a.classification !== 'equity' || a.closing !== 'permanent' || a.deleted_at) out.push('حساب تحويل النتيجة ليس حساب حقوق ملكية دائمًا قابلًا للترحيل');
  }
  const { rows: [d] } = await tx.query(`select count(*)::int as n from drafts where company_id = $1 and status = 'draft' and date between $2 and $3`, [c.companyId, y.start_date, y.end_date]);
  if (d.n) out.push(`${d.n} مسودة غير محسومة داخل السنة — رحّلها أو ألغها أو أجّلها مسببًا`);
  const { rows: prev } = await tx.query(`select name from fiscal_years where company_id = $1 and end_date < $2 and (status <> 'final' or needs_dependency_review)`, [c.companyId, y.start_date]);
  if (prev.length) out.push(`السنوات السابقة غير نهائية: ${prev.map((p) => p.name).join('، ')}`);
  const is = await incomeStatement(tx, c, { from: y.start_date, to: y.end_date });
  const bs = await balanceSheet(tx, c, { to: y.end_date });
  const eq = await equityChanges(tx, c, { from: y.start_date, to: y.end_date });
  for (const i of [...is.issues, ...bs.issues, ...eq.issues]) out.push(i.message);
  return [...new Set(out)];
}

// §25 year-end close. 'preliminary' transfers the result and keeps the year under review;
// 'final' also approves: periods locked, five reference snapshots saved. Re-running only moves what is left.
export async function closeYear(tx: Tx, c: Ctx, input: {
  year_id: number; mode: 'preliminary' | 'final'; reason: string; reauth?: string; request_id?: string;
  lines?: { account_id: number; debit?: string | null; credit?: string | null }[] | null;
  expected_book_version?: number | string | null;
}) {
  requireOp(c, 'periods');
  if (input.mode !== 'preliminary' && input.mode !== 'final') fail('نوع الإقفال غير صالح');
  await lockCompanyWrite(tx, c.companyId);
  if (!input.reason?.trim()) fail('سبب الإجراء مطلوب');
  if (input.request_id) {
    const { rows: [ex] } = await tx.query('select * from closing_runs where company_id = $1 and request_id = $2', [c.companyId, input.request_id]);
    if (ex) return { run: ex, repeated: true };
  }
  await consumeReauth(tx, input.reauth, c.userId, c.companyId, 'year.close');
  const { rows: [y] } = await tx.query('select * from fiscal_years where id = $1 and company_id = $2 for update', [input.year_id, c.companyId]);
  if (!y) fail('السنة غير موجودة', 404);
  if (y.status === 'final' && !y.needs_dependency_review) {
    const rem0 = await remainders(tx, c, y);
    if (!rem0.length) {
      const { rows: [prev] } = await tx.query('select * from closing_runs where year_id = $1 order by run_no desc limit 1', [y.id]);
      if (prev) return { run: prev, repeated: true };
      fail('السنة معتمدة نهائيًا ولا يوجد متبقٍ يحتاج تحويلًا');
    }
  }
  const { rows: [co] } = await tx.query('select result_account_id, book_version from companies where id = $1', [c.companyId]);
  if (input.mode === 'final') {
    const b = await finalBlockers(tx, c, y);
    if (b.length) fail('لا يكتمل الإقفال النهائي: ' + b.join('؛ '));
  } else if (!co.result_account_id) fail('حدد حساب تحويل النتيجة');

  const rem = await remainders(tx, c, y);
  if (!rem.length && input.mode === 'preliminary') {
    const { rows: [prev] } = await tx.query('select * from closing_runs where year_id = $1 order by run_no desc limit 1', [y.id]);
    if (prev) return { run: prev, repeated: true };
  }
  const net = rem.reduce((s, r) => s - r.v, 0n); // profit > 0
  const { rows: [priorReversal] } = await tx.query(
    `select e.id from closing_runs r join journal_entries e on e.id = r.entry_id
     where r.year_id = $1 and r.kind = 'reversal'
       and r.run_no > coalesce((select max(run_no) from closing_runs where year_id = $1 and kind = 'transfer'), 0)
     order by r.run_no desc limit 1`, [y.id]);
  if (input.lines) {
    if (!sameClose(expectedClose(rem, net, co.result_account_id), givenClose(input.lines)))
      fail('أسطر الإقفال لا تطابق المتبقي من الحسابات المؤقتة وحساب تحويل النتيجة');
  }
  if (input.expected_book_version != null && String(input.expected_book_version) !== String(co.book_version))
    fail('تغيرت البيانات بعد المعاينة — حدّث المعاينة قبل الإقفال', 409);
  const { rows: [{ n }] } = await tx.query('select coalesce(max(run_no),0) + 1 as n from closing_runs where year_id = $1', [y.id]);
  const { rows: [run] } = await tx.query(
    `insert into closing_runs(company_id, year_id, run_no, mode, kind, book_version, result_account_id, amount, reason, user_id, user_name, request_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
    [c.companyId, y.id, n, input.mode, rem.length ? 'transfer' : 'verify', co.book_version, co.result_account_id, toStr(net < 0n ? -net : net), input.reason.trim(), c.userId, c.userName, input.request_id ?? null]);
  let entry: any = null;
  if (rem.length) {
    const lines: any[] = rem.map((r) => ({ account_id: r.account_id, debit: r.v < 0n ? toStr(-r.v) : null, credit: r.v > 0n ? toStr(r.v) : null }));
    // profit credits equity, loss debits it; a zero result needs no equity line (§25.3)
    if (net > 0n) lines.push({ account_id: co.result_account_id, credit: toStr(net) });
    if (net < 0n) lines.push({ account_id: co.result_account_id, debit: toStr(-net) });
    entry = await postOwnedEntry(tx, c, {
      date: y.end_date, description: `${n === 1 ? 'إقفال' : 'إقفال تكميلي'} نتيجة ${y.name}`, purpose: 'closing',
      source_entry_id: priorReversal?.id ?? null, lines,
    }, { origin: 'closing', closing_run_id: run.id, system: true });
    await tx.query('update closing_runs set entry_id = $2 where id = $1', [run.id, entry.id]);
  }
  const status = input.mode === 'final' ? 'final' : 'under_review';
  await tx.query('update fiscal_years set status = $2, last_closing_run_id = $3, needs_dependency_review = case when $2 = \'final\' then false else needs_dependency_review end where id = $1', [y.id, status, run.id]);
  // Capture the final revision in closing snapshots, rather than making them
  // immediately stale with a version bump after their insertion.
  await bumpBook(tx, c.companyId);
  if (input.mode === 'final') {
    await tx.query(`update periods set status = 'locked' where year_id = $1`, [y.id]);
    const p = { from: y.start_date, to: y.end_date };
    for (const [type, params] of [['trial_balance', { ...p, mode: 'after_adjustments' }], ['trial_balance', { ...p, mode: 'after_close' }],
      ['income_statement', p], ['balance_sheet', { to: y.end_date }], ['equity_changes', p]] as const) {
      await freeze(tx, c, { report_type: type, params, purpose: `إقفال ${y.name} — إجراء رقم ${n}` }, { closingRunId: run.id });
    }
  }
  await audit(tx, c, `year.close_${input.mode}`, 'fiscal_year', y.id, { reason: input.reason, after: { run_no: n, kind: run.kind, net: toStr(net), entry: entry?.number ?? null } });
  return { run: { ...run, entry_id: entry?.id ?? null }, entry, net_result: toStr(net) };
}

// Undoes the latest unreversed transfer. The original stays. A second call returns that reversal.
export async function reverseClose(tx: Tx, c: Ctx, input: { year_id: number; reason: string; reauth?: string; request_id?: string; expected_book_version?: number | string | null }) {
  requireOp(c, 'periods');
  await lockCompanyWrite(tx, c.companyId);
  if (!input.reason?.trim()) fail('سبب الإجراء مطلوب');
  if (input.request_id) {
    const { rows: [ex] } = await tx.query('select * from closing_runs where company_id = $1 and request_id = $2', [c.companyId, input.request_id]);
    if (ex) return { run: ex, repeated: true };
  }
  await consumeReauth(tx, input.reauth, c.userId, c.companyId, 'year.close');
  const { rows: [y] } = await tx.query('select * from fiscal_years where id = $1 and company_id = $2 for update', [input.year_id, c.companyId]);
  if (!y) fail('السنة غير موجودة', 404);
  if (y.status === 'final') fail('السنة معتمدة نهائيًا — أعد فتحها بسبب قبل عكس الإقفال');
  const { rows: [target] } = await tx.query(
    `select r.*, e.date as entry_date from closing_runs r join journal_entries e on e.id = r.entry_id
     where r.year_id = $1 and r.kind = 'transfer' and e.reverses_entry_id is null
     order by r.run_no desc limit 1`, [y.id]);
  if (!target) fail('لا يوجد إقفال مالي لعكسه');
  const { rows: [already] } = await tx.query(
    `select r.* from closing_runs r join journal_entries e on e.id = r.entry_id where e.reverses_entry_id = $1`, [target.entry_id]);
  if (already) return { run: already, repeated: true };
  const { rows: [co] } = await tx.query('select result_account_id, book_version from companies where id = $1', [c.companyId]);
  if (input.expected_book_version != null && String(input.expected_book_version) !== String(co.book_version))
    fail('تغيرت البيانات بعد المعاينة — حدّث المعاينة قبل العكس', 409);
  const { rows: ol } = await tx.query('select * from journal_lines where entry_id = $1 order by line_no', [target.entry_id]);
  const { rows: [{ n }] } = await tx.query('select coalesce(max(run_no),0) + 1 as n from closing_runs where year_id = $1', [y.id]);
  const { rows: [run] } = await tx.query(
    `insert into closing_runs(company_id, year_id, run_no, mode, kind, book_version, result_account_id, amount, reason, user_id, user_name, request_id)
     values ($1,$2,$3,$4,'reversal',$5,$6,$7,$8,$9,$10,$11) returning *`,
    [c.companyId, y.id, n, target.mode, co.book_version, co.result_account_id, target.amount, input.reason.trim(), c.userId, c.userName, input.request_id ?? null]);
  const entry = await postOwnedEntry(tx, c, {
    date: target.entry_date, description: `عكس إقفال ${y.name}`, purpose: 'closing', reverses_entry_id: target.entry_id,
    lines: ol.map((l) => ({ account_id: l.account_id, debit: fromDb(l.credit) === 0n ? null : l.credit, credit: fromDb(l.debit) === 0n ? null : l.debit,
      description: l.description, party_id: l.party_id, cost_center_id: l.cost_center_id, branch_id: l.branch_id })),
  }, { origin: 'closing', closing_run_id: run.id, system: true });
  await tx.query('update closing_runs set entry_id = $2 where id = $1', [run.id, entry.id]);
  await tx.query('update fiscal_years set last_closing_run_id = $2 where id = $1', [y.id, run.id]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'year.close_reverse', 'fiscal_year', y.id, { reason: input.reason, after: { run_no: n, reverses: target.entry_id, entry: entry.number } });
  return { run: { ...run, entry_id: entry.id }, entry, repeated: false };
}

import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { requireOp } from './types.ts';
import { fail } from './errors.ts';
import { audit, bumpBook, isDate, addDays, today } from './audit.ts';
import { lockCompanyWrite } from './write-lock.ts';

export type Presentation = { type: 'fixed'; line: number } | { type: 'by_balance'; debit_line: number; credit_line: number } | null;
export type Def = { code: string; name: string; presentation: Presentation; valid_from: string };
const CLASSES = ['asset', 'liability', 'equity', 'revenue', 'expense'];

// Date.parse alone normalizes impossible calendar dates, such as 2026-02-30.
const validDate = (date: unknown): date is string => isDate(date) && date >= '0001-01-01' && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;

// Validate the complete next state, not merely the fields included in a patch.
// The caller holds the company write lock, shared with the posting path.
async function assertAccountState(tx: Tx, companyId: number, next: any) {
  if (!CLASSES.includes(next.classification)) fail('حدد تصنيف الحساب');
  if (typeof next.is_group !== 'boolean') fail('نوع الحساب يجب أن يكون تجميعيًا أو قابلًا للترحيل');
  if (!validDate(next.start_date)) fail('تاريخ بداية الاستخدام غير صالح');
  if (next.stop_date !== null && next.stop_date !== undefined && (!validDate(next.stop_date) || next.stop_date < next.start_date))
    fail('تاريخ الإيقاف غير صالح أو يسبق بداية الاستخدام');
  if (!next.is_group) {
    if (!['debit', 'credit', 'variable'].includes(next.nature) || !['permanent', 'temporary'].includes(next.closing))
      fail('الحساب القابل للترحيل يحتاج طبيعة وسلوك إقفال صالحين');
    const temporary = ['revenue', 'expense'].includes(next.classification);
    if ((next.closing === 'temporary') !== temporary)
      fail('حساب الإيراد أو المصروف مؤقت؛ وحساب الأصل أو الالتزام أو حقوق الملكية دائم');
  }
  if (next.parent_id !== null && next.parent_id !== undefined) {
    if (!Number.isSafeInteger(next.parent_id) || next.parent_id <= 0) fail('معرف الحساب الأب غير صالح');
    const { rows: [parent] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [next.parent_id, companyId]);
    if (!parent || !parent.is_group) fail('الأب يجب أن يكون حسابًا تجميعيًا من الشركة نفسها');
    if (parent.classification !== next.classification) fail('التصنيف يجب أن يطابق تصنيف الأب');
    if (next.id) {
      const { rows: [cycle] } = await tx.query(
        `with recursive t as (select id from accounts where id = $1 and company_id = $3
         union select a.id from accounts a join t on a.parent_id = t.id where a.company_id = $3)
         select exists (select 1 from t where id = $2) as bad`, [next.id, next.parent_id, companyId]);
      if (cycle.bad) fail('لا يصبح الحساب أبًا لنفسه أو لأحد أحفاده');
    }
  }
  if (next.id) {
    const { rows: children } = await tx.query('select classification from accounts where parent_id = $1 and deleted_at is null', [next.id]);
    if (!next.is_group && children.length) fail('الحساب القابل للترحيل لا يحتوي أبناء');
    if (children.some((child) => child.classification !== next.classification)) fail('التصنيف يجب أن يطابق تصنيف جميع الأبناء');
    const { rows: [co] } = await tx.query('select result_account_id from companies where id = $1', [companyId]);
    if (co.result_account_id === next.id && (next.is_group || next.classification !== 'equity' || next.closing !== 'permanent'))
      fail('حساب تحويل النتيجة يبقى حساب حقوق ملكية دائمًا قابلًا للترحيل');
  }
}

function checkPresentation(p: unknown): Presentation {
  if (p === null || p === undefined) return null;
  const x = p as any;
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 37;
  if (x.type === 'fixed' && ok(x.line)) return { type: 'fixed', line: x.line };
  if (x.type === 'by_balance' && ok(x.debit_line) && ok(x.credit_line)) return { type: 'by_balance', debit_line: x.debit_line, credit_line: x.credit_line };
  return fail('قاعدة العرض غير صالحة');
}

// The statement line a new posting account inherits: the one most posting accounts under its nearest ancestor already
// use — the parent's own children first, then wider. Only lines of the statement its closing rule belongs to count
// (permanent → balance sheet lines 1–26, temporary → income statement lines 27–37). null when the family has none.
export async function familyPresentation(tx: Tx, companyId: number, parentId: number, closing: string): Promise<Presentation> {
  const { rows: [r] } = await tx.query(
    `with recursive up(id, depth) as (
       select $2::int, 0
       union all select a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id and a.company_id = $1 where a.parent_id is not null and up.depth < 30),
     down(root, id) as (
       select id, id from up
       union all select down.root, a.id from down join accounts a on a.parent_id = down.id and a.company_id = $1 and a.deleted_at is null)
     select up.depth, d.presentation, count(*) as n
       from up join down on down.root = up.id
       join accounts b on b.id = down.id and not b.is_group and b.closing = $3
       join lateral (select presentation from account_definitions x where x.account_id = b.id order by valid_from desc limit 1) d on d.presentation is not null
      where (case when d.presentation->>'type' = 'fixed' then (d.presentation->>'line')::int else (d.presentation->>'debit_line')::int end)
            between (case when $3 = 'temporary' then 27 else 1 end) and (case when $3 = 'temporary' then 37 else 26 end)
      group by up.depth, d.presentation order by up.depth, n desc, d.presentation::text limit 1`, [companyId, parentId, closing]);
  return r?.presentation ?? null;
}

export async function underBankGroup(tx: Tx, companyId: number, parentId: number): Promise<boolean> {
  const { rows: [r] } = await tx.query(
    `with recursive up(id, depth) as (select $2::int, 0 union all select a.parent_id, up.depth + 1 from up join accounts a on a.id = up.id where a.parent_id is not null and up.depth < 30)
     select exists(select 1 from up join companies co on co.id = $1 where up.id = (co.pack_accounts->>'bank_group')::int
       and up.id is distinct from (co.pack_accounts->>'cash_group')::int) as ok`, [companyId, parentId]);
  return !!r?.ok;
}

// Definition of every account as of a date. Before an account's first definition, its first one applies.
export async function definitionsAsOf(tx: Tx, companyId: number, date: string, ids?: number[]): Promise<Map<number, Def>> {
  const { rows } = await tx.query(
    `select distinct on (account_id) account_id, code, name, presentation, valid_from
     from account_definitions where company_id = $1 and ($3::int[] is null or account_id = any($3))
     order by account_id, (valid_from <= $2::date) desc, case when valid_from <= $2::date then valid_from end desc nulls last, valid_from asc`,
    [companyId, date, ids ?? null]);
  return new Map(rows.map((r) => [r.account_id, { code: r.code, name: r.name, presentation: r.presentation, valid_from: r.valid_from }]));
}

export async function chartState(tx: Tx, companyId: number) {
  const { rows: [c] } = await tx.query('select chart_state, result_account_id, chart_start_date from companies where id = $1', [companyId]);
  return c;
}

async function usedIds(tx: Tx, companyId: number): Promise<Set<number>> {
  const { rows } = await tx.query('select distinct account_id from journal_lines where company_id = $1', [companyId]);
  return new Set(rows.map((r) => r.account_id));
}

// The tree as of a date, with usage and protection flags for the UI.
export async function listAccounts(tx: Tx, c: Ctx, asOf = today()) {
  const { rows } = await tx.query(
    `select a.*, (select count(*) from account_definitions d where d.account_id = a.id)::int as definitions
     from accounts a where a.company_id = $1 and a.deleted_at is null order by a.id`, [c.companyId]);
  const defs = await definitionsAsOf(tx, c.companyId, asOf);
  const used = await usedIds(tx, c.companyId);
  const { rows: [co] } = await tx.query('select result_account_id from companies where id = $1', [c.companyId]);
  const byParent = new Map<number | null, any[]>();
  for (const a of rows) { const k = a.parent_id ?? null; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k)!.push(a); }
  const usedDeep = (a: any): boolean => used.has(a.id) || (byParent.get(a.id) ?? []).some(usedDeep);
  const out = rows.map((a) => {
    const d = defs.get(a.id)!;
    return {
      id: a.id, parent_id: a.parent_id, code: d.code, name: d.name, classification: a.classification, is_group: a.is_group,
      nature: a.nature, closing: a.closing, presentation: d.presentation, start_date: a.start_date, stop_date: a.stop_date,
      ref_function: a.ref_function, template_origin: a.template_origin, branch_id: a.branch_id,
      active: a.start_date <= asOf && (!a.stop_date || a.stop_date >= asOf),
      used: usedDeep(a), has_children: (byParent.get(a.id) ?? []).length > 0, definitions: a.definitions,
      is_result_account: co.result_account_id === a.id,
      unmapped: !a.is_group && !d.presentation,
    };
  });
  return out.sort((x, y) => x.code.localeCompare(y.code, 'en'));
}

// A save names the version it was read at; a card changed meanwhile by someone else is refused, not overwritten.
function cardVersion(a: any, lastDefinitionId: number) {
  return [a.parent_id ?? '', a.is_group, a.stop_date ?? '', a.nature ?? '', a.closing ?? '', lastDefinitionId].join('|');
}

async function assertVersion(tx: Tx, a: any, expected: unknown) {
  if (expected === undefined || expected === null) return;
  const { rows: [d] } = await tx.query('select id from account_definitions where account_id = $1 order by valid_from desc limit 1', [a.id]);
  if (cardVersion(a, d.id) !== expected) fail('تغيّرت بطاقة الحساب منذ فتحها — حدّث البيانات وراجع تعديلك قبل الحفظ', 409);
}

const LINK_LABEL: Record<string, string> = {
  sales: 'مبيعات', sales_returns: 'مردودات المبيعات', allowances: 'خصومات المبيعات', cogs: 'تكلفة المبيعات', inventory: 'المخزون',
  input_vat: 'ضريبة المدخلات', output_vat: 'ضريبة المخرجات', customers: 'العملاء المحليون', customers_foreign: 'العملاء الخارجيون',
  suppliers: 'الموردون المحليون', suppliers_foreign: 'الموردون الخارجيون', cash: 'الصندوق', bank: 'البنك', capital: 'رأس المال',
  cash_group: 'مجموعة النقدية', bank_group: 'مجموعة البنوك',
};

export async function getAccount(tx: Tx, c: Ctx, id: number) {
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [id, c.companyId]);
  if (!a) return fail('الحساب غير موجود', 404);
  const { rows: defs } = await tx.query('select id, code, name, presentation, valid_from, valid_to, created_at from account_definitions where account_id = $1 order by valid_from', [id]);
  const { rows: [u] } = await tx.query('select count(*)::int as n, min(date) as first, max(date) as last from journal_lines where account_id = $1', [id]);
  // Where it sits: the chain of parents as of today.
  const { rows: chain } = await tx.query(
    `with recursive up as (select id, parent_id, 0 as depth from accounts where id = $1 and company_id = $2
       union all select a.id, a.parent_id, up.depth + 1 from accounts a join up on a.id = up.parent_id where a.company_id = $2)
     select up.id, up.depth, d.code, d.name from up join account_definitions d on d.account_id = up.id and d.valid_to is null order by up.depth desc`,
    [id, c.companyId]);
  // The approved reference row this card came from, read from the published template; nothing is filled in by guess.
  let reference: Record<string, unknown> | null = null;
  const origin = a.template_origin ? /^(.+)@(.+):(.+)$/.exec(a.template_origin) : null;
  if (origin) {
    const { rows: [t] } = await tx.query(
      `select x from chart_templates, jsonb_array_elements(content->'accounts') x where slug = $1 and version = $2 and x->>'code' = $3`, [origin[1], origin[2], origin[3]]);
    if (t) reference = { template: `${origin[1]}@${origin[2]}`, code: t.x.code, name: t.x.name, condition: t.x.condition ?? null, function: t.x.function ?? null,
      control: t.x.control ?? null, notes: t.x.notes ?? null, description: t.x.description ?? null, module: t.x.module ?? null };
  }
  // Actual links only: operation links, dated role bindings, branch cash boxes, the result account.
  const { rows: [co] } = await tx.query('select pack_accounts, result_account_id from companies where id = $1', [c.companyId]);
  const links: { kind: string; label: string; since?: string }[] = [];
  for (const [k, v] of Object.entries(co.pack_accounts ?? {})) if (v === id) links.push({ kind: 'operation', label: LINK_LABEL[k] ?? k });
  const { rows: roles } = await tx.query(
    `select role_key, effective_from::text as since from account_role_bindings where company_id = $1 and account_id = $2 and (effective_to is null or effective_to >= current_date)`, [c.companyId, id]);
  for (const r of roles) links.push({ kind: 'role', label: r.role_key, since: r.since });
  const { rows: boxes } = await tx.query('select name from branches where company_id = $1 and cash_account_id = $2', [c.companyId, id]);
  for (const b of boxes) links.push({ kind: 'branch', label: `صندوق فرع ${b.name}` });
  if (co.result_account_id === id) links.push({ kind: 'result', label: 'تحويل نتيجة السنة' });
  const { rows: history } = await tx.query(
    `select at, user_name, action, reason, before, after from audit_log where company_id = $1 and entity = 'account' and entity_id = $2 order by at desc limit 50`,
    [c.companyId, id]);
  const now = today();
  return { ...a, definitions: defs, usage: u, path: chain, level: chain.length, reference, links, history,
    active: a.start_date <= now && (!a.stop_date || a.stop_date >= now),
    source: a.template_origin ? 'template' : 'company', version: cardVersion(a, defs[defs.length - 1].id) };
}

export async function searchAccounts(tx: Tx, c: Ctx, q: string, opts: { postable?: boolean; groups?: boolean; date?: string } = {}) {
  const date = opts.date ?? today();
  const all = await listAccounts(tx, c, date);
  const s = q.trim();
  return all.filter((a) => (opts.groups ? a.is_group : !opts.postable || (!a.is_group && a.active)) && (!s || a.code.startsWith(s) || a.name.includes(s))).slice(0, 40);
}

async function reserveCode(tx: Tx, companyId: number, code: string, accountId: number) {
  await tx.query('insert into account_codes(company_id, code, account_id) values ($1,$2,$3) on conflict do nothing', [companyId, code, accountId]);
  const { rows: [r] } = await tx.query('select account_id from account_codes where company_id = $1 and code = $2', [companyId, code]);
  if (r.account_id !== accountId) fail(`الرمز ${code} مستخدم (أو كان مستخدمًا تاريخيًا) لحساب آخر ولا يُعاد منحه`);
}

async function assertNotInFinalYear(tx: Tx, companyId: number, date: string) {
  const { rows } = await tx.query(`select name from fiscal_years where company_id = $1 and $2::date between start_date and end_date and status = 'final'`, [companyId, date]);
  if (rows.length) fail(`لا يبدأ تعريف جديد داخل سنة معتمدة نهائيًا (${rows[0].name}) — اختر تاريخ سريان لاحقًا`);
}

export type NewAccount = {
  parent_id?: number | null; code: string; name: string; classification?: string; is_group: boolean;
  nature?: 'debit' | 'credit' | 'variable'; closing?: 'permanent' | 'temporary'; start_date?: string;
  presentation?: Presentation; ref_function?: string | null; template_origin?: string | null; branch_id?: number | null;
};

export async function createAccount(tx: Tx, c: Ctx, input: NewAccount, opts: { skipStateCheck?: boolean; skipAudit?: boolean } = {}) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  if (!opts.skipStateCheck) {
    const st = await chartState(tx, c.companyId);
    if (st.chart_state === 'pending_template') fail('أسس دليل الحسابات أولًا: اختر قالبًا أو حدد أن الدليل يدوي');
  }
  const code = (input.code ?? '').trim(), name = (input.name ?? '').trim();
  if (!code || code.length > 50) fail('رمز الحساب مطلوب (حتى 50 خانة)');
  if (!name || name.length > 200) fail('اسم الحساب مطلوب (حتى 200 حرف)');
  let classification = input.classification;
  if (input.parent_id) {
    const { rows: [p] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [input.parent_id, c.companyId]);
    if (!p) fail('الحساب الأب غير موجود في هذه الشركة');
    if (!p.is_group) fail('لا يضاف حساب تحت حساب قابل للترحيل؛ اختر حسابًا تجميعيًا');
    if (classification && classification !== p.classification) fail('تصنيف الحساب يجب أن يطابق تصنيف الأب');
    classification = p.classification;
  }
  const start = input.start_date ?? today();
  await assertAccountState(tx, c.companyId, { ...input, parent_id: input.parent_id ?? null, classification, start_date: start, stop_date: null });
  if (input.branch_id !== undefined && input.branch_id !== null) {
    if (!Number.isSafeInteger(input.branch_id) || input.branch_id <= 0) fail('معرف فرع الحساب غير صالح');
    const { rows } = await tx.query('select id from branches where id = $1 and company_id = $2', [input.branch_id, c.companyId]);
    if (!rows.length) fail('فرع الحساب غير موجود في هذه الشركة');
  }
  // A posting account added without a statement line (the chart screen, an account the system opens on first use) takes
  // its family's line — otherwise the statements leave it out of every line and its balance never shows (2026-11-19).
  // Template accounts keep exactly what the template says.
  const pres = input.is_group ? null
    : input.presentation == null && input.parent_id && !input.template_origin ? await familyPresentation(tx, c.companyId, input.parent_id, input.closing ?? 'permanent')
    : checkPresentation(input.presentation);
  const { rows: [a] } = await tx.query(
    `insert into accounts(company_id, parent_id, classification, is_group, nature, closing, start_date, ref_function, template_origin, branch_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [c.companyId, input.parent_id ?? null, classification, input.is_group, input.is_group ? null : input.nature, input.is_group ? null : input.closing,
      start, input.ref_function ?? null, input.template_origin ?? null, input.branch_id ?? null]);
  await reserveCode(tx, c.companyId, code, a.id);
  await tx.query(`insert into account_definitions(company_id, account_id, code, name, presentation, valid_from, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
    [c.companyId, a.id, code, name, pres ? JSON.stringify(pres) : null, start, c.userId]);
  // A posting account opened under the bank group is a bank account: define it as cash from its start, so receipts and
  // payments accept it and the cash-flow statement counts it — the same as the cash box the system opens for a branch.
  // (The cash-box group is left alone: it also holds collections still pending settlement.)
  if (!input.is_group && !input.template_origin && classification === 'asset' && input.closing === 'permanent' && input.parent_id
      && await underBankGroup(tx, c.companyId, input.parent_id)) {
    // the cash-flow guard admits only a manager with the full company scope; anyone else still gets the account, and a
    // manager can define it from the cash-flow screen
    await tx.query('savepoint bank_cash');
    try {
      await tx.query(`insert into cash_flow_account_definitions(company_id, account_id, valid_from, kind, rationale, created_by) values ($1,$2,$3,'cash',$4,$5)`,
        [c.companyId, a.id, start, `حساب بنكي «${name}» تحت مجموعة البنوك — عرّفه النظام نقدًا عند إنشائه`, c.userId]);
      await tx.query('release savepoint bank_cash');
    } catch { await tx.query('rollback to savepoint bank_cash'); }
  }
  if (!opts.skipAudit) { await bumpBook(tx, c.companyId); await audit(tx, c, 'account.create', 'account', a.id, { after: { code, name, classification, is_group: input.is_group } }); }
  return a;
}

// §10: a new dated definition (name/code/presentation). Identity and balance never move.
export async function addDefinition(tx: Tx, c: Ctx, accountId: number, input: { code?: string; name?: string; presentation?: Presentation; valid_from: string; reason?: string; version?: string }) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  if (!validDate(input.valid_from)) fail('تاريخ السريان غير صالح');
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [accountId, c.companyId]);
  if (!a) fail('الحساب غير موجود', 404);
  await assertVersion(tx, a, input.version);
  const { rows: [last] } = await tx.query('select * from account_definitions where account_id = $1 order by valid_from desc limit 1', [accountId]);
  const code = (input.code ?? last.code).trim(), name = (input.name ?? last.name).trim();
  if (!code || code.length > 50 || !name || name.length > 200) fail('الرمز (≤50) والاسم (≤200) مطلوبان');
  const pres = a.is_group ? null : input.presentation === undefined ? last.presentation : checkPresentation(input.presentation);
  if (code === last.code && name === last.name && JSON.stringify(pres) === JSON.stringify(last.presentation)) fail('لا يوجد تغيير في التعريف');
  if (input.valid_from <= last.valid_from) fail(`يبدأ التعريف الجديد بعد آخر تعريف محفوظ (${last.valid_from}) — لا يُستبدل تعريف تاريخي`);
  if (input.valid_from < a.start_date) fail('لا يسري تعريف قبل بداية استخدام الحساب');
  await assertNotInFinalYear(tx, c.companyId, input.valid_from);
  if (code !== last.code) await reserveCode(tx, c.companyId, code, accountId);
  await tx.query('update account_definitions set valid_to = $2 where id = $1', [last.id, addDays(input.valid_from, -1)]);
  await tx.query(`insert into account_definitions(company_id, account_id, code, name, presentation, valid_from, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
    [c.companyId, accountId, code, name, pres ? JSON.stringify(pres) : null, input.valid_from, c.userId]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'account.definition', 'account', accountId, { reason: input.reason, before: { code: last.code, name: last.name, presentation: last.presentation }, after: { code, name, presentation: pres, valid_from: input.valid_from } });
  return getAccount(tx, c, accountId);
}

async function isUsedDeep(tx: Tx, accountId: number) {
  const { rows: [r] } = await tx.query(
    `with recursive t as (select id from accounts where id = $1 union select a.id from accounts a join t on a.parent_id = t.id)
     select exists (select 1 from journal_lines where account_id in (select id from t)) as used`, [accountId]);
  return r.used as boolean;
}

// Structural changes are only allowed while no entry (on it or below it) exists (§9.3).
export async function updateStructure(tx: Tx, c: Ctx, accountId: number, patch: { parent_id?: number | null; classification?: string; is_group?: boolean; closing?: 'permanent' | 'temporary'; nature?: 'debit' | 'credit' | 'variable'; start_date?: string; version?: string }) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('تعديل بنية الحساب غير صالح');
  const { version, ...fields } = patch;
  const allowed = ['parent_id', 'classification', 'is_group', 'closing', 'nature', 'start_date'];
  if (Object.keys(fields).some((key) => !allowed.includes(key))) fail('تعديل البنية يحتوي حقولًا غير مسموحة');
  const changes = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [accountId, c.companyId]);
  if (!a) fail('الحساب غير موجود', 404);
  await assertVersion(tx, a, version);
  const next = { ...a, ...changes };
  // Preserve the existing group convention: descriptive leaf fields are null.
  if (next.is_group) { next.nature = null; next.closing = null; }
  const structural = ['parent_id', 'classification', 'is_group', 'closing', 'start_date'].filter((key) => next[key] !== a[key]);
  // A used posting account can move under a new group. Its entries stay on it. Its type cannot change.
  // Moving to the top of the chart is a detach, not a move: a used account always keeps a parent group.
  const locked = structural.filter((key) => key !== 'parent_id' || next.parent_id === null);
  if (locked.length && (await isUsedDeep(tx, accountId)))
    fail('لا يتغير التصنيف أو النوع أو سلوك الإقفال أو بداية الاستخدام لحساب عليه حركات (أو تحته حركات). انقل الحساب تحت أب جديد وأبقِه حساب حركة.');
  await assertAccountState(tx, c.companyId, next);
  await tx.query(`update accounts set parent_id = $2, classification = $3, is_group = $4, closing = $5, nature = $6, start_date = $7 where id = $1`,
    [accountId, next.parent_id, next.classification, next.is_group, next.is_group ? null : next.closing, next.is_group ? null : next.nature, next.start_date]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'account.structure', 'account', accountId, { before: a, after: Object.fromEntries(allowed.map((key) => [key, next[key]])) });
  return getAccount(tx, c, accountId);
}

// Stop new everyday entries after a date (null = re-activate). Reports keep the account.
export async function setStopDate(tx: Tx, c: Ctx, accountId: number, stop: string | null, reason?: string, version?: string) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [accountId, c.companyId]);
  if (!a) fail('الحساب غير موجود', 404);
  await assertVersion(tx, a, version);
  await assertAccountState(tx, c.companyId, { ...a, stop_date: stop });
  await tx.query('update accounts set stop_date = $2 where id = $1', [accountId, stop]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, stop ? 'account.stop' : 'account.reactivate', 'account', accountId, { reason, before: { stop_date: a.stop_date }, after: { stop_date: stop } });
  return getAccount(tx, c, accountId);
}

// Only an unused leaf with no protected role can go. Its codes stay reserved forever.
export async function deleteAccount(tx: Tx, c: Ctx, accountId: number) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [accountId, c.companyId]);
  if (!a) fail('الحساب غير موجود', 404);
  if (await isUsedDeep(tx, accountId)) fail('لا يحذف حساب مستخدم في قيد — يمكنك إيقاف استخدامه الجديد');
  const { rows: kids } = await tx.query('select 1 from accounts where parent_id = $1 and deleted_at is null limit 1', [accountId]);
  if (kids.length) fail('لا يحذف حساب له أبناء');
  const { rows: [co] } = await tx.query('select result_account_id from companies where id = $1', [c.companyId]);
  if (co.result_account_id === accountId) fail('لا يحذف حساب تحويل النتيجة');
  if (a.ref_function) fail('لا يحذف حساب مرتبط بوظيفة مرجعية يستخدمها النظام');
  const { rows: br } = await tx.query('select 1 from branches where cash_account_id = $1 limit 1', [accountId]);
  if (br.length) fail('لا يحذف صندوق فرع مرتبط بفرع');
  const { rows: dr } = await tx.query(`select 1 from drafts where status = 'draft' and lines @> $1::jsonb limit 1`, [JSON.stringify([{ account_id: accountId }])]);
  if (dr.length) fail('الحساب مستخدم في مسودة قائمة');
  await tx.query('update accounts set deleted_at = now() where id = $1', [accountId]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'account.delete', 'account', accountId);
  return { ok: true };
}

export async function setResultAccount(tx: Tx, c: Ctx, accountId: number) {
  requireOp(c, 'chart');
  await lockCompanyWrite(tx, c.companyId);
  const { rows: [a] } = await tx.query('select * from accounts where id = $1 and company_id = $2 and deleted_at is null', [accountId, c.companyId]);
  if (!a || a.is_group || a.classification !== 'equity' || a.closing !== 'permanent') fail('حساب تحويل النتيجة يجب أن يكون حساب حقوق ملكية دائمًا قابلًا للترحيل');
  const { rows: runs } = await tx.query('select 1 from closing_runs where company_id = $1 limit 1', [c.companyId]);
  const { rows: [co] } = await tx.query('select result_account_id from companies where id = $1', [c.companyId]);
  if (runs.length && co.result_account_id && co.result_account_id !== accountId) fail('لا يتغير حساب تحويل النتيجة بعد وجود إقفال مسجل');
  await tx.query('update companies set result_account_id = $2 where id = $1', [c.companyId, accountId]);
  await audit(tx, c, 'company.result_account', 'account', accountId, { before: co.result_account_id, after: accountId });
}

// Move the chart's first use earlier so historical entries can be posted. Accounts the
// company already gave a different start date are left alone, and no journal line moves.
export async function advanceChartStart(tx: Tx, c: Ctx, startDate: string, reason: string) {
  requireOp(c, 'chart');
  if (!reason?.trim()) fail('سبب تقديم بداية الدليل مطلوب');
  if (!validDate(startDate)) fail('تاريخ البداية غير صالح');
  await lockCompanyWrite(tx, c.companyId);
  const { rows: [co] } = await tx.query('select chart_state, chart_start_date from companies where id = $1 for update', [c.companyId]);
  if (!co || co.chart_state === 'pending_template') fail('الدليل غير مؤسس');
  if (!co.chart_start_date) fail('لا يوجد تاريخ بداية مسجل للدليل');
  if (startDate >= co.chart_start_date) fail('تاريخ البداية الجديد يجب أن يسبق البداية الحالية');
  const { rows } = await tx.query(
    `update accounts set start_date = $3 where company_id = $1 and deleted_at is null and start_date = $2 returning id`,
    [c.companyId, co.chart_start_date, startDate]);
  if (rows.length) await tx.query(
    `update account_definitions set valid_from = $3 where company_id = $1 and account_id = any($2) and valid_from = $4`,
    [c.companyId, rows.map((r) => r.id), startDate, co.chart_start_date]);
  await tx.query('update companies set chart_start_date = $2 where id = $1', [c.companyId, startDate]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'company.chart_start', 'company', c.companyId, { reason: reason.trim(), before: co.chart_start_date, after: { start_date: startDate, accounts: rows.length } });
  return { from: co.chart_start_date, to: startDate, accounts: rows.length };
}

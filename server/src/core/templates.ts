import { createHash } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { fail } from './errors.ts';
import { requireOp } from './types.ts';
import { audit, bumpBook, isDate } from './audit.ts';
import { createAccount } from './accounts.ts';

const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');

// §8.2 checks before a template version can be published.
export function validateTemplate(content: any): string[] {
  const errs: string[] = [];
  const accs: any[] = content?.accounts ?? [];
  if (!accs.length) errs.push('القالب بلا حسابات');
  const by = new Map<string, any>();
  for (const a of accs) { if (by.has(a.code)) errs.push(`رمز مكرر ${a.code}`); by.set(a.code, a); }
  for (const a of accs) {
    if (a.parent) {
      const p = by.get(a.parent);
      if (!p) errs.push(`أب غير موجود للحساب ${a.code}`);
      else {
        if (!p.is_group) errs.push(`الأب ${p.code} ليس تجميعيًا`);
        if (p.classification !== a.classification) errs.push(`تصنيف ${a.code} يخالف أباه`);
      }
    }
    // no cycles
    const seen = new Set<string>(); let x = a;
    while (x?.parent) { if (seen.has(x.code)) { errs.push(`دوران في الشجرة عند ${a.code}`); break; } seen.add(x.code); x = by.get(x.parent); }
    if (!a.is_group) {
      if (!a.nature || !a.closing) errs.push(`الحساب ${a.code} بلا طبيعة أو سلوك إقفال`);
      if (!a.presentation) errs.push(`الحساب ${a.code} بلا قاعدة عرض`);
      if (a.closing === 'temporary' && !['revenue', 'expense'].includes(a.classification)) errs.push(`الحساب المؤقت ${a.code} يجب أن يكون إيرادًا أو مصروفًا`);
      if (a.closing === 'permanent' && ['revenue', 'expense'].includes(a.classification)) errs.push(`حساب النتيجة ${a.code} يجب أن يكون مؤقتًا`);
    }
  }
  const refs = accs.filter((a) => a.ref_function).map((a) => a.ref_function);
  if (new Set(refs).size !== refs.length) errs.push('وظيفة مرجعية مكررة لأكثر من حساب');
  const re = accs.find((a) => a.ref_function === 'retained_earnings');
  if (!re || re.is_group || re.classification !== 'equity' || re.closing !== 'permanent') errs.push('حساب الأرباح المبقاة غير صالح لتحويل النتيجة');
  return errs;
}

// Explicit platform action; never on start-up (§8.2).
export async function publishTemplate(tx: Tx, userId: number, content: any) {
  const errs = validateTemplate(content);
  if (errs.length) fail('القالب غير صالح: ' + errs.slice(0, 5).join('؛ '));
  const { rows: [ex] } = await tx.query('select * from chart_templates where slug = $1 and version = $2', [content.slug, content.version]);
  if (ex) {
    if (ex.content_hash !== hash(content)) fail('هذا الإصدار منشور بمحتوى مختلف — انشر رقم إصدار جديدًا');
    return ex;
  }
  const { rows: [t] } = await tx.query(
    `insert into chart_templates(slug, version, name, activity, currency, description, content, content_hash, status, published_at, published_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'published',now(),$9) returning *`,
    [content.slug, content.version, content.name, content.activity, content.currency, content.description, JSON.stringify(content), hash(content), userId]);
  await tx.query('insert into platform_audit(user_id, action, detail) values ($1,$2,$3)', [userId, 'template.publish', JSON.stringify({ slug: t.slug, version: t.version })]);
  return t;
}

export async function listTemplates(tx: Tx) {
  const { rows } = await tx.query(`select id, slug, version, name, activity, currency, description, published_at,
    jsonb_array_length(content->'accounts') as accounts from chart_templates where status = 'published' order by published_at desc`);
  return rows;
}

export async function templatePreview(tx: Tx, id: number) {
  const { rows: [t] } = await tx.query(`select * from chart_templates where id = $1 and status = 'published'`, [id]);
  if (!t) fail('القالب غير منشور', 404);
  const a = t.content.accounts;
  return { id: t.id, slug: t.slug, version: t.version, name: t.name, description: t.description, activity: t.activity,
    counts: { total: a.length, groups: a.filter((x: any) => x.is_group).length, postable: a.filter((x: any) => !x.is_group).length },
    has_variable_presentation: a.some((x: any) => x.presentation?.type === 'by_balance'),
    modules: [...new Set(a.map((x: any) => x.module).filter(Boolean))],
    accounts: a };
}

// §8.3 apply to an empty company: all or nothing, once.
export async function applyTemplate(tx: Tx, c: Ctx, templateId: number, startDate: string, acceptPolicy: boolean, modules: string[] = []) {
  if (typeof acceptPolicy !== 'boolean') fail('إقرار سياسة العرض يجب أن يكون قيمة منطقية صريحة');
  const { rows: [co] } = await tx.query('select * from companies where id = $1 for update', [c.companyId]);
  if (c.role !== 'platform' && c.role !== 'manager') fail('اختيار القالب من صلاحية مدير المنشأة', 403);
  const enabled = new Set(Array.isArray(modules) ? modules : []);
  if (co.chart_state === 'from_template' && co.template_id === templateId) return { already: true };
  if (co.chart_state !== 'pending_template') fail('لا يُطبق قالب على شركة لها دليل قائم — لا يتم استبدال أو دمج الحسابات');
  const { rows: existing } = await tx.query('select 1 from accounts where company_id = $1 limit 1', [c.companyId]);
  if (existing.length) fail('للشركة حسابات قائمة — لا يُطبق القالب عليها');
  if (!isDate(startDate)) fail('حدد تاريخ بدء استخدام الحسابات');
  const { rows: [t] } = await tx.query(`select * from chart_templates where id = $1 and status = 'published'`, [templateId]);
  if (!t) fail('القالب غير منشور', 404);
  const content = t.content;
  if (content.accounts.some((a: any) => a.presentation?.type === 'by_balance') && !acceptPolicy)
    fail('القالب يحتوي حسابات متغيرة العرض — أكد سياسة العرض بحسب رصيد كل حساب ومنع المقاصة');
  const ids = new Map<string, number>();
  let created = 0;
  for (const a of content.accounts) {
    if (a.module && !enabled.has(a.module)) continue;
    if (a.parent && !ids.has(a.parent)) fail(`الأب ${a.parent} غير موجود للحساب ${a.code}`);
    const row = await createAccount(tx, c, {
      parent_id: a.parent ? ids.get(a.parent)! : null, code: a.code, name: a.name, classification: a.classification, is_group: a.is_group,
      nature: a.nature ?? undefined, closing: a.closing ?? undefined, start_date: startDate, presentation: a.presentation,
      ref_function: a.ref_function, template_origin: `${t.slug}@${t.version}:${a.code}`,
    }, { skipStateCheck: true, skipAudit: true });
    ids.set(a.code, row.id);
    created++;
  }
  const ref = (f: string) => { const a = content.accounts.find((x: any) => x.ref_function === f && ids.has(x.code)); return a ? ids.get(a.code) : undefined; };
  const pack = {
    sales: ref('sales'), sales_returns: ref('sales_returns') ?? ids.get('420101'), cogs: ref('cogs'), inventory: ref('inventory'),
    input_vat: ref('input_vat'), output_vat: ref('output_vat'), customers: ref('trade_receivables'), suppliers: ref('trade_payables'),
    // Foreign customers stay optional: the account is created, the link waits until the company turns it on.
    suppliers_foreign: ref('trade_payables_foreign'),
    cash: ref('cash_main'), bank: ref('bank_main'), capital: ref('capital'),
    cash_group: ids.get('1111') ?? ids.get('1101'), bank_group: ids.get('1112') ?? ids.get('1101'),
  };
  await tx.query(`update companies set chart_state = 'from_template', template_id = $2, template_applied_at = now(), template_applied_by = $3,
    chart_start_date = $4, result_account_id = $5, pack_accounts = $6 where id = $1`,
    [c.companyId, t.id, c.userId, startDate, ref('retained_earnings'), JSON.stringify(pack)]);
  // the main branch's cash box is the template's main cash account
  await tx.query('update branches set cash_account_id = $2 where company_id = $1 and cash_account_id is null', [c.companyId, pack.cash]);
  await bumpBook(tx, c.companyId);
  await audit(tx, c, 'template.apply', 'company', c.companyId, { after: { template: `${t.slug}@${t.version}`, accounts: created, modules: [...enabled], start: startDate } });
  return { applied: true, accounts: created };
}

const MODULES = ['rent', 'fx', 'benefits', 'deferred_tax'] as const;
const LINK_KEYS = ['sales', 'sales_returns', 'allowances', 'cogs', 'inventory', 'input_vat', 'output_vat', 'customers', 'suppliers',
  'customers_foreign', 'suppliers_foreign', 'cash', 'bank'] as const;
const FOREIGN_OF: Record<string, string> = { customers_foreign: 'customers', suppliers_foreign: 'suppliers' };
const RENT_EXPENSE = '54001';
const RENT_EXPENSE_PARENT = '54';

// Item identity is the template slug and the item code. The version in the origin changes; the item does not.
export function originItem(origin: string | null): { slug: string; code: string } | null {
  if (!origin) return null;
  const at = origin.indexOf('@'), colon = origin.lastIndexOf(':');
  if (at < 1 || colon <= at) return null;
  return { slug: origin.slice(0, at), code: origin.slice(colon + 1) };
}

// Turns on optional template accounts that were left out when the chart was applied.
export async function enableModules(tx: Tx, c: Ctx, modules: string[]) {
  requireOp(c, 'chart');
  const want = new Set((Array.isArray(modules) ? modules : []).filter((m) => (MODULES as readonly string[]).includes(m)));
  if (!want.size) fail('اختر وحدة لإضافتها');
  const { rows: [co] } = await tx.query('select template_id, chart_start_date, chart_state from companies where id = $1 for update', [c.companyId]);
  if (co.chart_state === 'pending_template' || !co.template_id) fail('أسس الدليل من القالب أولًا');
  const { rows: [t] } = await tx.query('select content, slug, version from chart_templates where id = $1', [co.template_id]);
  const { rows: have } = await tx.query(
    `select d.code, a.id, a.template_origin from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and a.deleted_at is null`, [c.companyId]);
  const ids = new Map(have.map((r) => [r.code, r.id]));
  const linked = new Set(have.map((r) => originItem(r.template_origin)).filter((x) => x?.slug === t.slug).map((x) => x!.code));
  let added = 0;
  for (const a of t.content.accounts) {
    if (!a.module || !want.has(a.module) || ids.has(a.code) || linked.has(a.code)) continue;
    if (a.parent && !ids.has(a.parent)) fail(`الأب ${a.parent} غير موجود للحساب ${a.code}`);
    const row = await createAccount(tx, c, {
      parent_id: a.parent ? ids.get(a.parent)! : null, code: a.code, name: a.name, classification: a.classification, is_group: a.is_group,
      nature: a.nature ?? undefined, closing: a.closing ?? undefined, start_date: co.chart_start_date, presentation: a.presentation,
      ref_function: a.ref_function, template_origin: `${t.slug}@${t.version}:${a.code}`,
    });
    ids.set(a.code, row.id);
    added++;
  }
  await audit(tx, c, 'template.modules', 'company', c.companyId, { after: { modules: [...want], added } });
  return { added };
}

// Adds base item 54001 to a company whose approved chart was applied while that item was still gated by the rent module.
// Matching is by template item identity. A second run does not create another account, a balance, or a journal entry.
export async function repairRentExpense(tx: Tx, c: Ctx, input: { link_account_id?: number | null; parent_id?: number | null } = {}) {
  requireOp(c, 'chart');
  if (input.link_account_id && input.parent_id) fail('اختر ربط حساب موجود أو أبًا للإضافة، لا الاثنين');
  const { rows: [co] } = await tx.query('select chart_state, chart_start_date, template_id from companies where id = $1 for update', [c.companyId]);
  const { rows: [applied] } = co.template_id
    ? await tx.query('select slug, version from chart_templates where id = $1', [co.template_id])
    : { rows: [null] };
  Object.assign(co, { slug: applied?.slug ?? null, version: applied?.version ?? null });
  if (co.chart_state !== 'from_template' || co.slug !== 'fabric-trading' || !String(co.version ?? '').startsWith('2.'))
    return { company_id: c.companyId, item: RENT_EXPENSE, status: 'skipped' };
  const { rows: [latest] } = await tx.query(
    `select content, slug, version from chart_templates
     where slug = 'fabric-trading' and status = 'published' and split_part(version, '.', 1) = '2'
     order by published_at desc limit 1`);
  const item = latest?.content?.accounts?.find((a: any) => a.code === RENT_EXPENSE);
  if (!item || item.module) fail('بند الإيجار المصروف غير موجود في أساس القالب المعتمد');
  const { rows: accs } = await tx.query(
    `select a.id, a.parent_id, a.is_group, a.template_origin, d.code, d.name
     from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null
     where a.company_id = $1 and a.deleted_at is null`, [c.companyId]);
  const isItem = (origin: string | null, code: string) => {
    const it = originItem(origin);
    return it?.slug === 'fabric-trading' && it.code === code;
  };
  const linked = accs.find((a) => isItem(a.template_origin, RENT_EXPENSE));
  if (linked) return { company_id: c.companyId, item: RENT_EXPENSE, status: 'present', account_id: linked.id, code: linked.code, name: linked.name };
  const origin = `${latest.slug}@${latest.version}:${item.code}`;
  const record = async (result: Record<string, unknown>) => {
    const { rows } = await tx.query(
      `select after from audit_log where company_id = $1 and action = 'template.repair' order by id desc limit 1`, [c.companyId]);
    const prev = rows[0]?.after;
    if (!prev || prev.status !== result.status || prev.account_id !== result.account_id || prev.reason !== result.reason)
      await audit(tx, c, 'template.repair', 'company', c.companyId, { after: result });
    return result;
  };
  if (input.link_account_id) {
    const row = accs.find((a) => a.id === Number(input.link_account_id));
    if (!row) fail('الحساب ليس من هذه المنشأة');
    await tx.query('update accounts set template_origin = $2 where id = $1 and company_id = $3', [row.id, origin, c.companyId]);
    return record({ company_id: c.companyId, item: RENT_EXPENSE, status: 'linked', account_id: row.id, code: row.code, name: row.name });
  }
  let parent = accs.find((a) => isItem(a.template_origin, RENT_EXPENSE_PARENT) && a.is_group);
  if (input.parent_id) {
    parent = accs.find((a) => a.id === Number(input.parent_id) && a.is_group);
    if (!parent) fail('الأب المختار ليس حسابًا تجميعيًا في هذه المنشأة');
  }
  if (!parent) return record({ company_id: c.companyId, item: RENT_EXPENSE, status: 'conflict', reason: 'تعذر تحديد الأب المرتبط ببند 54' });
  const { rows: [taken] } = await tx.query(
    `select a.id, d.code, d.name from account_codes k
     join accounts a on a.id = k.account_id and a.deleted_at is null
     join account_definitions d on d.account_id = a.id and d.valid_to is null
     where k.company_id = $1 and k.code = $2`, [c.companyId, item.code]);
  if (taken) return record({
    company_id: c.companyId, item: RENT_EXPENSE, status: 'conflict', account_id: taken.id, code: taken.code, name: taken.name,
    reason: `الرمز ${item.code} مستخدم للحساب ${taken.code} — ${taken.name}`,
  });
  const row = await createAccount(tx, c, {
    parent_id: parent.id, code: item.code, name: item.name, classification: item.classification, is_group: false,
    nature: item.nature, closing: item.closing, start_date: co.chart_start_date, presentation: item.presentation,
    template_origin: origin,
  });
  return record({ company_id: c.companyId, item: RENT_EXPENSE, status: 'added', account_id: row.id, code: item.code, name: item.name });
}

// Points each operation at a posting account. A missing link stays missing; nothing is guessed.
export async function setPostingLinks(tx: Tx, c: Ctx, links: Record<string, unknown>) {
  requireOp(c, 'chart');
  const { rows: [co] } = await tx.query('select pack_accounts from companies where id = $1 for update', [c.companyId]);
  const pack = { ...(co.pack_accounts ?? {}) };
  for (const key of LINK_KEYS) {
    if (!(key in links)) continue;
    const id = links[key];
    if (id === null || id === '') { delete pack[key]; continue; }
    const n = Number(id);
    if (!Number.isSafeInteger(n) || n <= 0) fail('معرف الحساب غير صالح');
    const { rows: [a] } = await tx.query('select is_group from accounts where id = $1 and company_id = $2 and deleted_at is null', [n, c.companyId]);
    if (!a) fail('الحساب ليس من هذه المنشأة');
    if (a.is_group) fail('ربط العمليات يكون على حساب حركة، لا على حساب تجميعي');
    pack[key] = n;
  }
  for (const [foreign, local] of Object.entries(FOREIGN_OF))
    if (pack[foreign] && pack[foreign] === pack[local]) fail('حساب الخارجيين يختلف عن حساب المحليين — لا يُدمج التصنيفان في حساب واحد');
  await tx.query('update companies set pack_accounts = $2 where id = $1', [c.companyId, JSON.stringify(pack)]);
  await audit(tx, c, 'company.posting_links', 'company', c.companyId, { after: pack });
  return pack;
}

export async function setManualChart(tx: Tx, c: Ctx) {
  requireOp(c, 'chart');
  const { rows: [co] } = await tx.query('select chart_state from companies where id = $1 for update', [c.companyId]);
  if (co.chart_state !== 'pending_template') fail('الدليل مؤسس مسبقًا');
  await tx.query(`update companies set chart_state = 'manual' where id = $1`, [c.companyId]);
  await audit(tx, c, 'chart.manual', 'company', c.companyId);
}

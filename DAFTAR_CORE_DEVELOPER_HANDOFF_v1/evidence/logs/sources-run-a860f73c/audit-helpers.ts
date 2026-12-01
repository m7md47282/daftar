import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const ROOT = process.env.DAFTAR_SOURCE_ROOT!;
if (!ROOT) throw new Error('DAFTAR_SOURCE_ROOT must be supplied by isolated acceptance runner');
const OUT = process.env.DAFTAR_EVIDENCE_ROOT!;
if (!OUT) throw new Error('DAFTAR_EVIDENCE_ROOT must be supplied by isolated acceptance runner');
if (process.env.AUDIT_ISOLATED_CLUSTER !== 'daftar-core-developer-handoff-v1' ||
    !process.env.PG_HOST?.startsWith(OUT + '/runtime/') ||
    !process.env.AUDIT_RUN_ID || !process.env.AUDIT_FIXTURE_PASSWORD) {
  throw new Error('Audit safety guard: dedicated cluster environment required before importing the product');
}
const suite = basename(process.argv[1] ?? 'audit').replace(/[^a-z0-9]/gi, '_').slice(0, 35);
process.env.PG_DATABASE = `audit_s3a_${suite}_${process.env.AUDIT_RUN_ID}`;
process.env.STORAGE_DIR = join(OUT, 'runtime', process.env.AUDIT_RUN_ID, 'storage', suite);

export const { tx, pool, platformTx, adminPool } = await import(ROOT + '/server/src/db/pools.ts');
export const CO = await import(ROOT + '/server/src/core/companies.ts');
export const TP = await import(ROOT + '/server/src/core/templates.ts');
export const A = await import(ROOT + '/server/src/core/accounts.ts');
export const J = await import(ROOT + '/server/src/core/journal.ts');
export const F = await import(ROOT + '/server/src/core/fiscal.ts');
export const RV = await import(ROOT + '/server/src/core/review.ts');
export const CL = await import(ROOT + '/server/src/core/closing.ts');
export const B = await import(ROOT + '/server/src/core/books.ts');
export const S = await import(ROOT + '/server/src/core/statements.ts');
export const SN = await import(ROOT + '/server/src/core/snapshots.ts');
export const AT = await import(ROOT + '/server/src/core/attachments.ts');
export const M = await import(ROOT + '/server/src/trader/masters.ts');
export const INV = await import(ROOT + '/server/src/trader/invoices.ts');
export const VCH = await import(ROOT + '/server/src/trader/vouchers.ts');
export const AI = await import(ROOT + '/server/src/ai/layer.ts');
export const TOOLS = await import(ROOT + '/server/src/ai/tools.ts');
export const P = await import(ROOT + '/server/src/platform.ts');
export const MONEY = await import(ROOT + '/server/src/core/money.ts');
export const REAUTH = await import(ROOT + '/server/src/core/reauth.ts');
export const TYPES = await import(ROOT + '/server/src/core/types.ts');
export const domains = { CO, TP, A, J, F, RV, CL, B, S, SN, AT, M, INV, VCH, AI, TOOLS, P, MONEY, REAUTH, TYPES };
export const { buildApp } = await import(ROOT + '/server/src/http/app.ts');
const { ensureDatabase } = await import(ROOT + '/server/src/db/bootstrap.ts');
const { fabricTemplateContent } = await import(ROOT + '/server/src/core/template-fabric.ts');

type Actor = { userId: number; userName: string; companyId: number; role: 'manager'|'employee'|'platform'; branchId: number|null; via: 'web'|'ai'|'system'|'seed'; username: string; [key: string]: any };
export type Ctx = Actor;
const password = process.env.AUDIT_FIXTURE_PASSWORD!;
const observations: any[] = [];
let adminId = 0, templateId = 0, initialized = false;
const observerPool = adminPool(process.env.PG_DATABASE);
const encode = (v: any) => JSON.stringify(v, (_k, value) => typeof value === 'bigint' ? value.toString() : value);
function flush() {
  mkdirSync(join(OUT, 'results'), { recursive: true });
  writeFileSync(join(OUT, 'results', `${suite}-${process.env.AUDIT_RUN_ID}.json`),
    encode({ suite, database: process.env.PG_DATABASE, audit_role: process.env.PG_APP_USER,
      independent_read_observer: 'read-only administrator connection, not evidence of user access', observations }) + '\n');
}
export function record(id: string, label: string, data: any) {
  observations.push({ id, label, recorded_utc: new Date().toISOString(), ...data });
  flush();
}
export function check(id: string, label: string, expected: any, actual: any) {
  let matches = true;
  try { assert.deepEqual(actual, expected); } catch { matches = false; }
  record(id, label, { kind: 'assertion', expected, actual, matches });
  assert.deepEqual(actual, expected, `${id}: ${label}`);
}
export async function capture(fn: () => Promise<any>) {
  try { return { rejected: false, value: await fn() }; }
  catch (e: any) { return { rejected: true, code: e.code ?? null, status: e.status ?? null, message: String(e.message).replaceAll(password, '[REDACTED]') }; }
}
export async function setup(_label?: string) {
  if (initialized) return;
  await ensureDatabase(process.env.PG_DATABASE, { fresh: false });
  const { rows: [u] } = await pool.query(`insert into users(username,password_hash,full_name,is_platform_admin)
    values($1,$2,'مدير بيئة التدقيق الوهمية',true) returning id`, [`audit-root-${suite}`, CO.hashPassword(password)]);
  adminId = u.id;
  const template = await platformTx((t: any) => TP.publishTemplate(t, adminId, fabricTemplateContent()));
  templateId = template.id;
  const role = await pool.query('select current_user as role, session_user as session_role');
  const { rows: [r] } = await observerPool.query('select rolsuper,rolbypassrls from pg_roles where rolname=$1', [process.env.PG_APP_USER]);
  assert.equal(r.rolsuper, false); assert.equal(r.rolbypassrls, false);
  record('SETUP', 'Actual product database role and safe isolated fixture', {
    kind: 'environment', role: role.rows[0], superuser: r.rolsuper, bypass_rls: r.rolbypassrls,
    host_kind: 'Unix socket, isolated network-disabled audit container', template: 'product built-in fixture, not copied fabric source' });
  initialized = true;
}
export async function teardown() {
  flush();
  await observerPool.end();
  await pool.end();
}
export const T = <X>(c: Actor, fn: (t: any) => Promise<X>, opts: {rollback?: boolean; serializable?: boolean} = {}) =>
  tx({ companyId: c.companyId, branchScope: TYPES.branchScope(c), userId: c.userId }, fn, opts);
export async function inspect<X>(fn: (client: any) => Promise<X>): Promise<X> {
  const c = await observerPool.connect();
  try { await c.query('begin read only'); const result = await fn(c); await c.query('commit'); return result; }
  catch (e) { await c.query('rollback'); throw e; }
  finally { c.release(); }
}
export async function newCompany(input: { code: string; template?: boolean; year?: boolean }): Promise<Actor> {
  const code = input.code + '_' + randomBytes(3).toString('hex');
  const username = `audit-${code.toLowerCase()}-manager`;
  const result = await platformTx((t: any) => CO.createCompany(t, adminId, {
    code, name: `شركة اختبار وهمية ${input.code}`, manager_email: `${code.toLowerCase()}@audit.invalid`,
    manager_name: `مدير وهمي ${input.code}`, seat_limit: 20 }));
  const { user_id } = await platformTx((t: any) => CO.acceptInvitation(t, result.manager_invite_token, { username, password }));
  const c: Actor = { userId: user_id, userName: `مدير وهمي ${input.code}`, companyId: result.company.id,
    role: 'manager', branchId: null, via: 'web', username };
  if (input.template !== false) await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, templateId, '2026-01-01', true));
  if (input.year !== false) await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  return c;
}
export async function employee(c: Actor, branchId: number|null): Promise<Actor> {
  const key = randomBytes(5).toString('hex'), username = `audit-employee-${key}`;
  const invite = await T(c, (t) => CO.inviteMember(t, c, { role: 'employee', email: `${key}@audit.invalid`, display_name: 'موظف تدقيق وهمي', branch_id: branchId }));
  const { user_id } = await platformTx((t: any) => CO.acceptInvitation(t, invite.token, { username, password }));
  return { userId: user_id, userName: 'موظف تدقيق وهمي', companyId: c.companyId, role: 'employee', branchId, via: 'web', username };
}
export async function reauth(c: Actor, action: string): Promise<string> {
  return (await T(c, (t) => REAUTH.issueReauth(t, c.userId, c.companyId, action, password)))!;
}
export async function lookup(c: Actor, code: string): Promise<number> {
  const { rows } = await T(c, (t) => t.query('select account_id from account_definitions where company_id=$1 and code=$2 order by valid_from desc limit 1', [c.companyId, code]));
  if (!rows.length) throw new Error(`Audit fixture account code not found: ${code}`);
  return rows[0].account_id;
}
export const post = (c: Actor, input: any) => T(c, (t) => J.postEntry(t, c, input));
export async function login(app: any, c: Actor): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: c.username, password } });
  assert.equal(res.statusCode, 200, 'Synthetic actor login must succeed');
  return String(res.headers['set-cookie']).split(';')[0];
}
export async function http(app: any, c: Actor, method: string, url: string, payload?: any) {
  const cookie = await login(app, c);
  return app.inject({ method, url, payload, headers: { cookie, 'x-company-id': String(c.companyId) } });
}

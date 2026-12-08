// Training instance (Tadreeb / مركز التدريب). A separate Daftar deployment, with its own database, that the training
// platform signs trainees into. Tadreeb hands the browser a short-lived signed pass (HS256 JWT); this file turns it into
// an ordinary Daftar session inside the trainee's own practice company, created on first use and filled with the same
// fictional fabric trader the demos use.
//
// Off unless TRAINING_LINK_SECRET is set, and refused on any database that holds real customer companies, so turning
// it on by mistake on the live instance cannot open anything.
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { pool, platformTx, tx } from './db/pools.ts';
import { createCompany, hashPassword } from './core/companies.ts';
import { fail } from './core/errors.ts';
import { seedDemo } from './demo.ts';
import { newToken, sha256 } from './platform.ts';
import { readInvoice as readSalesInvoice, readNote, readReceipt } from './trader/sales-finance.ts';
import { readiness } from './trader/sales-common.ts';

export const TRAINING_USER_PREFIX = 'tadreeb-';
export const TRAINING_CODE_PREFIX = 'TR-';
const ISSUER = 'tadreeb';
const AUDIENCE = 'daftar-training';
export const RECORDS_AUDIENCE = 'daftar-training-records'; // server-to-server reads by Tadreeb's checker
const MAX_LIFETIME_S = 300; // a pass is for one click, not for keeping
const SESSION_HOURS = 12;

export type AiPolicy = 'off' | 'read' | 'full';
export type LaunchClaims = {
  sub: string; // Tadreeb user id
  name: string; // shown in Daftar
  role: string; // Tadreeb role (Trainee, Tutor, …) — kept for the access log
  ws: string; // workspace key: one practice company per key (per trainee now; per exam later)
  ai: AiPolicy;
  jti: string;
  iat: number;
  exp: number;
};

export function trainingEnabled() {
  return (process.env.TRAINING_LINK_SECRET ?? '').length >= 32;
}

// ------------------------------------------------------------------ the signed pass
const b64url = (buf: Buffer) => buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// Passes are single-use. They live at most five minutes, so remembering used ids for that long is enough
// (one API process per training instance).
const used = new Map<string, number>();
function markUsed(jti: string, exp: number) {
  const now = Date.now() / 1000;
  for (const [k, e] of used) if (e < now) used.delete(k);
  if (used.has(jti)) fail('رابط الدخول استُخدم من قبل — ارجع إلى منصة التدريب واضغط «دفتر» مرة أخرى', 401);
  used.set(jti, exp);
}

export function verifyPass(token: string, secret = process.env.TRAINING_LINK_SECRET ?? '', audience = AUDIENCE): LaunchClaims {
  const bad = () => fail('رابط الدخول غير صالح — ارجع إلى منصة التدريب', 401);
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3) bad();
  const [h, p, s] = parts;
  let header: any, claims: any;
  try { header = JSON.parse(fromB64url(h).toString('utf8')); claims = JSON.parse(fromB64url(p).toString('utf8')); } catch { bad(); }
  if (header?.alg !== 'HS256') bad();
  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest();
  const given = fromB64url(s);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) bad();

  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== ISSUER || !aud.includes(audience)) bad();
  if (typeof claims.exp !== 'number' || claims.exp < now - 5) fail('انتهت صلاحية رابط الدخول — ارجع إلى منصة التدريب واضغط «دفتر» مرة أخرى', 401);
  if (typeof claims.iat !== 'number' || claims.iat > now + 30 || claims.exp - claims.iat > MAX_LIFETIME_S) bad();
  if (typeof claims.nbf === 'number' && claims.nbf > now + 30) bad();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(String(claims.sub ?? ''))) bad();
  if (!/^[A-Za-z0-9_:-]{1,80}$/.test(String(claims.ws ?? ''))) bad();
  if (!/^[A-Za-z0-9-]{8,80}$/.test(String(claims.jti ?? ''))) bad();
  const ai: AiPolicy = ['off', 'read', 'full'].includes(claims.ai) ? claims.ai : 'off';
  const name = String(claims.name ?? '').trim().slice(0, 100) || 'متدرب';
  markUsed(claims.jti, claims.exp);
  return { sub: claims.sub, name, role: String(claims.role ?? '').slice(0, 40), ws: claims.ws, ai, jti: claims.jti, iat: claims.iat, exp: claims.exp };
}

// Used by tests and local tooling; Tadreeb signs its own passes.
export function signPass(claims: Omit<LaunchClaims, 'iat' | 'exp' | 'jti'> & Partial<Pick<LaunchClaims, 'iat' | 'exp' | 'jti'>>, secret = process.env.TRAINING_LINK_SECRET ?? '') {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: ISSUER, aud: (claims as any).aud ?? AUDIENCE, iat: now, exp: now + 120, jti: randomBytes(12).toString('hex'), ...claims };
  const h = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const p = b64url(Buffer.from(JSON.stringify(body)));
  return `${h}.${p}.${b64url(createHmac('sha256', secret).update(`${h}.${p}`).digest())}`;
}

// ------------------------------------------------------------------ the instance guard
// A training instance holds only practice companies (TR-…), demos, and the expert accountant's own TRAIN company.
async function assertTrainingInstance() {
  // TRAINING_SHARED_WITH_LIVE=1: the live Daftar also hosts the practice companies. Safe because every training call
  // only ever reaches a TR- company derived from the trainee's id (codeFor), never a customer's company.
  if (process.env.TRAINING_SHARED_WITH_LIVE === '1') return;
  const { rows: [r] } = await platformTx((t) => t.query(
    `select count(*)::int as n from companies where not is_demo and code not like $1 and code <> 'TRAIN'`, [`${TRAINING_CODE_PREFIX}%`]));
  if (r.n > 0) fail('هذه النسخة من دفتر ليست نسخة التدريب — لا يمكن الدخول من منصة التدريب هنا', 403);
}

// ------------------------------------------------------------------ person + practice company
const codeFor = (ws: string) => TRAINING_CODE_PREFIX + createHash('sha256').update(ws).digest('hex').slice(0, 12).toUpperCase();

async function ensureUser(c: LaunchClaims): Promise<number> {
  const username = TRAINING_USER_PREFIX + c.sub.toLowerCase();
  // the password is random and never shown: this person enters only through a pass from Tadreeb
  const { rows: [u] } = await pool.query(
    `insert into users(username, password_hash, full_name) values ($1,$2,$3)
     on conflict (username) do update set full_name = excluded.full_name returning id, active`,
    [username, hashPassword(randomBytes(24).toString('hex')), c.name]);
  if (!u.active) fail('حسابك موقوف في دفتر التدريب — راجع المدرب', 403);
  return u.id;
}

// Filling a company with practice data takes about a minute, too long for a click. So a few filled companies wait
// ready (TR-P-…), built one at a time by a pool account; a trainee's first visit claims one and renames it. Only when
// none is ready does a trainee wait for a build of their own. A build is marked ready (TR-B- → TR-P-) only once complete.
const POOL_SIZE = Math.max(0, Number(process.env.TRAINING_POOL ?? 3));
const POOL_USERNAME = TRAINING_USER_PREFIX + 'pool';
const BUILDING = TRAINING_CODE_PREFIX + 'B-', READY = TRAINING_CODE_PREFIX + 'P-';

async function poolUser(): Promise<number> {
  const { rows: [u] } = await pool.query(
    `insert into users(username, password_hash, full_name) values ($1,$2,'منصة التدريب')
     on conflict (username) do update set full_name = excluded.full_name returning id`,
    [POOL_USERNAME, hashPassword(randomBytes(24).toString('hex'))]);
  return u.id;
}

// one company, filled; returns its id (code TR-B-… while building, TR-P-… once ready unless `code` is given)
async function buildFilled(managerId: number, managerName: string, opts: { code?: string; name?: string } = {}): Promise<number> {
  const suffix = randomBytes(5).toString('hex').toUpperCase();
  const code = opts.code ?? BUILDING + suffix;
  const { company } = await platformTx((t) => createCompany(t, null as any, {
    code, name: opts.name ?? 'منشأة تدريب (جاهزة)', manager_email: '', manager_name: '', seat_limit: 3,
  }, { training: true }));
  await platformTx((t) => t.query(`insert into memberships(company_id, user_id, role, ai_access) values ($1,$2,'manager',true)`, [company.id, managerId]));
  await seedDemo({ userId: managerId, userName: managerName, companyId: company.id, role: 'manager', branchId: null, via: 'seed' });
  await completePracticeBilling(company.id);
  await trainingPolicies(company.id);
  if (!opts.code) await platformTx((t) => t.query('update companies set code = $2 where id = $1', [company.id, READY + suffix]));
  return company.id;
}

// The practice customers come without a billing profile, and Daftar's sales screen (rightly) refuses a tax invoice
// for a customer whose card is incomplete. A training company's practice customers get a complete card — the same
// fields Daftar's customer import fills: registered businesses (with a VAT number) and walk-in consumers.
// Only empty fields are filled; anything a trainee entered stays.
// Practice companies may sell beyond stock (a trainee repeating an exercise must not hit «الحر في المستودع … فقط»):
// the legacy invoice switch and the sales screen's policy are both turned on. Daftar still asks for a reason.
async function trainingPolicies(companyId: number) {
  await tx({ companyId, branchScope: 'all' }, async (t) => {
    await t.query('update companies set allow_negative_stock = true where id = $1 and not allow_negative_stock', [companyId]);
    await t.query(
      `insert into sales_settings(company_id, allow_negative) values ($1, true)
       on conflict (company_id) do update set allow_negative = true where not sales_settings.allow_negative`, [companyId]);
  });
}

async function completePracticeBilling(companyId: number, traineeId?: number) {
  await tx({ companyId, branchScope: 'all' }, async (t) => {
    // practice customers only: those that existed before the company became the trainee's
    const { rows } = await t.query(
      `select id, name, vat_number, billing from parties where company_id = $1 and kind = 'customer'
         and ($2::int is null or created_at < (select created_at from memberships where company_id = $1 and user_id = $2))`, [companyId, traineeId ?? null]);
    let n = 0;
    for (const p of rows) {
      const b = p.billing ?? {};
      const business = b.entityType ? b.entityType !== 'individual' : !!p.vat_number;
      const filled = {
        legalName: b.legalName || p.name, entityType: b.entityType || (business ? 'company' : 'individual'),
        dealing: b.dealing || (business ? 'business' : 'consumer'), country: b.country || 'SA',
        // a business without a VAT number is entered as unregistered with its commercial registration
        vatStatus: b.vatStatus || (business ? (p.vat_number ? 'registered' : 'unregistered') : ''), taxNumber: b.taxNumber || (p.vat_number ?? ''),
        identifierType: b.identifierType || (business && !p.vat_number ? 'CRN' : ''), identifierNumber: b.identifierNumber || (business && !p.vat_number ? String(1010000000 + p.id) : ''),
        city: b.city || 'الرياض', district: b.district || 'العليا', street: b.street || 'طريق الملك فهد',
        buildingNumber: b.buildingNumber || String(1000 + (p.id % 9000)), postalCode: b.postalCode || '12211',
      };
      if (Object.entries(filled).every(([k, v]) => b[k] === v)) continue;
      await t.query(`update parties set billing = coalesce(billing, '{}'::jsonb) || $2::jsonb where id = $1`, [p.id, JSON.stringify(filled)]);
      n++;
    }
    return n;
  });
}

let refilling: Promise<void> | null = null;
export function refillPool() {
  if (!trainingEnabled() || POOL_SIZE === 0) return Promise.resolve();
  refilling ??= (async () => {
    try {
      await assertTrainingInstance();
      const pu = await poolUser();
      for (;;) {
        const { rows: [r] } = await platformTx((t) => t.query('select count(*)::int as n from companies where code like $1', [READY + '%']));
        if (r.n >= POOL_SIZE) return;
        await buildFilled(pu, 'منصة التدريب');
      }
    } catch (e) { console.error('training pool refill failed', e); }
  })().finally(() => { refilling = null; });
  return refilling;
}

// take a ready company for this workspace: rename it, hand it from the pool account to the trainee
async function claimReady(code: string, c: LaunchClaims, userId: number): Promise<number | null> {
  return platformTx(async (t) => {
    const { rows: [co] } = await t.query(
      `update companies set code = $2, name = $3
       where id = (select id from companies where code like $1 order by id limit 1 for update skip locked) returning id`,
      [READY + '%', code, `منشأة تدريب — ${c.name}`]);
    if (!co) return null;
    await t.query(`select set_config('app.company_id', $1, true)`, [String(co.id)]);
    await t.query(`update memberships set status = 'inactive', ended_at = now() where company_id = $1 and user_id <> $2 and status = 'active'`, [co.id, userId]);
    await t.query(
      `insert into memberships(company_id, user_id, role, ai_access) values ($1,$2,'manager',true)
       on conflict (company_id, user_id) do update set role = 'manager', status = 'active', ended_at = null, ai_access = true`, [co.id, userId]);
    return co.id as number;
  });
}

const building = new Map<string, Promise<number>>();
function ensureCompany(c: LaunchClaims, userId: number): Promise<number> {
  const code = codeFor(c.ws);
  let p = building.get(code);
  if (!p) {
    p = findOrMake(code, c, userId).finally(() => building.delete(code));
    building.set(code, p);
  }
  return p;
}

async function findOrMake(code: string, c: LaunchClaims, userId: number): Promise<number> {
  const co = (await platformTx((t) => t.query('select id, chart_state from companies where code = $1', [code]))).rows[0];
  if (co) {
    await platformTx((t) => t.query(
      `insert into memberships(company_id, user_id, role, ai_access) values ($1,$2,'manager',true)
       on conflict (company_id, user_id) do update set role = 'manager', status = 'active', ended_at = null, ai_access = true`, [co.id, userId]));
    // a build that stopped half-way: fill it now
    if (co.chart_state === 'pending_template')
      await seedDemo({ userId, userName: c.name, companyId: co.id, role: 'manager', branchId: null, via: 'seed' });
    await completePracticeBilling(co.id, userId); // companies made before this was added
    await trainingPolicies(co.id);
    return co.id;
  }
  const claimed = await claimReady(code, c, userId);
  setTimeout(() => void refillPool(), 50);
  if (claimed) return claimed;
  // none ready: this trainee waits for a build of their own. Their work starts once it is filled, so the membership
  // date (what the checker reads as "since") moves past the practice data.
  const id = await buildFilled(userId, c.name, { code, name: `منشأة تدريب — ${c.name}` });
  await platformTx(async (t) => {
    await t.query(`select set_config('app.company_id', $1, true)`, [String(id)]);
    await t.query('update memberships set created_at = now() where company_id = $1 and user_id = $2', [id, userId]);
  });
  return id;
}

// ------------------------------------------------------------------ launch
export async function launch(passToken: string, ip?: string) {
  if (!trainingEnabled()) fail('الدخول من منصة التدريب غير مفعّل في هذه النسخة', 404);
  const claims = verifyPass(passToken);
  await assertTrainingInstance();
  const userId = await ensureUser(claims);
  const companyId = await ensureCompany(claims, userId);
  await trainingPolicies(companyId);

  // the AI accountant follows the task's policy (read-only enforcement arrives with the AI-policy step)
  await tx({ companyId }, (t) => t.query(
    `update companies set ai_enabled = $2,
       ai_monthly_credits_milli = case when ai_monthly_credits_milli = 0 then 2000000 else ai_monthly_credits_milli end
     where id = $1`, [companyId, claims.ai !== 'off']));

  const token = newToken();
  await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(hours => $3))`,
    [sha256(token), userId, SESSION_HOURS]);
  await tx({ companyId }, (t) => t.query(
    'insert into access_log(company_id, user_id, user_name, role, via, action, ip) values ($1,$2,$3,$4,$5,$6,$7)',
    [companyId, userId, claims.name, 'manager', 'web', `دخول من منصة التدريب (${claims.role || 'متدرب'})`, ip ?? null]));
  return { token, companyId, ai: claims.ai };
}

// ------------------------------------------------------------------ records (Tadreeb's checker)
// Tadreeb's server asks for one workspace's records with its own short-lived signed request (audience
// daftar-training-records). By default only what the trainee made: practice data (via 'seed') and anything dated before
// the company became theirs are left out. Money is in riyals (2 decimals), quantities in units.
const sar = (h: any) => (Number(h ?? 0) / 100).toFixed(2);
const qty = (m: any) => Number(m ?? 0) / 1000;

export async function records(bearer: string, opts: { scope?: string } = {}) {
  if (!trainingEnabled()) fail('غير مفعّل', 404);
  const claims = verifyPass(bearer, undefined, RECORDS_AUDIENCE);
  await assertTrainingInstance();
  const code = codeFor(claims.ws);
  const co = (await platformTx((t) => t.query('select id, code, name from companies where code = $1', [code]))).rows[0];
  if (!co) return { workspace: claims.ws, company: null, since: null, customers: [], suppliers: [], products: [], invoices: [], vouchers: [], entries: [] };
  const all = opts.scope === 'all';

  return tx({ companyId: co.id, branchScope: 'all' }, async (t) => {
    const { rows: [m] } = await t.query(
      `select m.user_id, m.created_at from memberships m join users u on u.id = m.user_id
       where m.company_id = $1 and u.username like $2 and u.username <> $3 and m.role = 'manager' order by m.status = 'active' desc, m.id desc limit 1`,
      [co.id, TRAINING_USER_PREFIX + '%', POOL_USERNAME]);
    const since: Date | null = all ? null : (m?.created_at ?? null);
    const after = (col: string) => (since ? `and ${col} >= $2` : '');
    const args = since ? [co.id, since] : [co.id];
    const notSeed = all ? '' : `and via <> 'seed'`;

    const parties = (await t.query(
      `select id, kind, name, trade_name, vat_number, phone, email, address, credit_limit, credit_days, terms_days, billing, reference, created_at
       from parties where company_id = $1 ${after('created_at')} order by id`, args)).rows;
    const party = (p: any) => {
      const b = p.billing ?? {};
      const nat = [b.city, b.district, b.street, b.buildingNumber && `مبنى ${b.buildingNumber}`, b.postalCode && `الرمز البريدي ${b.postalCode}`,
        b.additionalNumber && `الرقم الإضافي ${b.additionalNumber}`].filter(Boolean).join('، ');
      const ready = p.kind === 'customer' ? readiness(p, 'standard') : null;
      return {
        id: p.id, key: `party:${p.id}`, reference: p.reference, name: p.name, trade_name: p.trade_name,
        // one tax number: the billing profile's (what invoices use), else the card's older field
        vat_number: b.taxNumber || p.vat_number || null, phone: p.phone, email: p.email,
        address: nat || p.address, credit_limit: p.credit_limit == null ? null : sar(p.credit_limit), credit_days: p.terms_days ?? p.credit_days,
        legal_name: b.legalName ?? null, entity_type: b.entityType ?? null, dealing: b.dealing ?? null, vat_status: b.vatStatus ?? null,
        identifier_type: b.identifierType ?? null, identifier_number: b.identifierNumber ?? null, country: b.country ?? null,
        city: b.city ?? null, district: b.district ?? null, street: b.street ?? null, building_number: b.buildingNumber ?? null,
        postal_code: b.postalCode ?? null, additional_number: b.additionalNumber ?? null,
        ready_standard: ready ? ready.ready : null, gaps: ready ? ready.gaps.map((g: any) => g.name) : [], created_at: p.created_at,
      };
    };
    // every party card of the company (practice ones too), for the tax number on documents
    const allParties = new Map<number, any>((await t.query(
      'select id, name, vat_number, billing from parties where company_id = $1', [co.id])).rows.map((p) => [p.id, p]));
    const vatOf = (id: number | null | undefined) => {
      const p = id ? allParties.get(id) : null;
      return p ? (p.billing?.taxNumber || p.vat_number || null) : null;
    };

    const items = (await t.query(
      `select code, name_ar, name_en, kind, base_unit, vat_rate_bp, created_at from items where company_id = $1 ${after('created_at')} order by id`, args)).rows;

    const inv = (await t.query(
      `select id, kind, number, date, party_name, party_vat, payment_method, paid, ref, notes, subtotal, discount, vat, total, via, created_by_name, created_at
       from invoices where company_id = $1 ${notSeed} ${after('created_at')} order by id`, args)).rows;
    const invLines = inv.length ? (await t.query(
      `select invoice_id, line_no, item_code, item_name, unit_name, qty_milli, price, discount, net, vat_rate_bp, vat, total
       from invoice_lines where company_id = $1 and invoice_id = any($2) order by invoice_id, line_no`, [co.id, inv.map((r) => r.id)])).rows : [];

    const vch = (await t.query(
      `select id, kind, number, date, counterparty, method, about, notes, total, status, via, created_by_name, created_at
       from vouchers where company_id = $1 ${notSeed} ${after('created_at')} order by id`, args)).rows;
    const vchLines = vch.length ? (await t.query(
      `select l.voucher_id, d.code as account_code, d.name as account_name, p.name as party_name, l.description, l.amount
       from voucher_lines l left join parties p on p.id = l.party_id
       left join lateral (select code, name from account_definitions ad where ad.account_id = l.account_id order by valid_from desc limit 1) d on true
       where l.company_id = $1 and l.voucher_id = any($2) order by l.voucher_id, l.id`, [co.id, vch.map((r) => r.id)])).rows : [];

    const ctx = { userId: m?.user_id ?? 0, userName: '', companyId: co.id, role: 'manager' as const, branchId: null, via: 'system' as const };
    const daysBetween = (a: any, b: any) => (a && b ? String(Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000)) : null);

    // the sales screen («فاتورة مبيعات جديدة» and its notes), kept in sal_documents; the seed made none of them
    const salDocs = m ? (await t.query(
      `select id, kind from sal_documents where company_id = $1 and kind in ('invoice','credit_note','collection') ${since ? 'and created_at >= $2' : ''}
       order by id desc limit 150`, args)).rows.reverse() : [];
    const salesInvoices: any[] = [];
    const salesVouchers: any[] = [];
    for (const { id, kind } of salDocs) {
      try {
        if (kind === 'invoice') {
          const r: any = await readSalesInvoice(t, ctx as any, id);
          if (r.invoice.cancelled) continue;
          const ls = r.lines ?? [];
          const tot = r.totals ?? {};
          const sum = (k: string) => ls.reduce((a: number, l: any) => a + Number(l[k] ?? 0), 0);
          const net = sum('net'), vat = sum('vat');
          // «نقد» when it was collected in full when issued (a receipt on the invoice's date), otherwise «آجل»
          const cash = Number(r.invoice.remaining ?? 0) === 0 && (r.allocations ?? []).some((a: any) => a.date === r.invoice.date);
          const orderRefs = (await t.query(
            `select distinct o.reference from sales_order_lines ol join sales_orders o on o.id = ol.order_id
             where ol.id = any($1::int[])`, [ls.map((l: any) => l.order_line_id).filter(Boolean)])).rows.map((x: any) => x.reference);
          salesInvoices.push({
            key: `sales:${id}`, id, source: 'sales', kind: 'sale', status: 'posted', number: r.invoice.number, date: r.invoice.date,
            party_name: r.invoice.party_name, party_vat: r.invoice.billing?.taxNumber || vatOf(r.invoice.party_id),
            payment_method: cash ? 'cash' : 'credit', payment_terms: daysBetween(r.invoice.date, r.invoice.due_date),
            linked_ref: [...orderRefs, ...(r.invoice.quote?.reference ? [r.invoice.quote.reference] : [])].join('، ') || null,
            branch: r.invoice.branch_name, invoice_type: r.invoice.invoice_type,
            subtotal: net.toFixed(2), discount: (Number(tot.line_discounts ?? sum('discount')) + Number(tot.header_discount ?? 0)).toFixed(2),
            vat: vat.toFixed(2), total: (net + vat).toFixed(2), paid: (net + vat - Number(r.invoice.remaining ?? 0)).toFixed(2),
            ref: r.invoice.ref, notes: r.invoice.notes, path: r.invoice.path, via: 'web', created_by: null, created_at: null,
            lines: ls.map((l: any) => ({ item_code: l.item_code, item_name: l.item_name, unit: l.unit_name, qty: Number(l.qty), price: l.price,
              discount: l.discount, net: l.net, vat_rate: l.tax_snapshot?.rate != null ? Number(l.tax_snapshot.rate) : null, vat: l.vat, total: l.total })),
          });
        } else if (kind === 'credit_note') {
          const r: any = await readNote(t, ctx as any, id);
          const ls = r.lines ?? [];
          const net = ls.reduce((a: number, l: any) => a + Number(l.net ?? 0), 0), vat = ls.reduce((a: number, l: any) => a + Number(l.vat ?? 0), 0);
          salesInvoices.push({
            key: `salnote:${id}`, id, source: 'sales', kind: 'sale_return', status: 'posted', number: r.note.number, date: r.note.date,
            party_name: r.note.party_name, party_vat: vatOf(r.note.party_id), payment_method: null, payment_terms: null,
            linked_ref: r.note.invoice_number ? `فاتورة مبيعات ${r.note.invoice_number}` : null, branch: null,
            subtotal: net.toFixed(2), discount: '0.00', vat: vat.toFixed(2), total: (net + vat).toFixed(2), paid: null, ref: r.note.reason, notes: null,
            lines: ls.map((l: any) => ({ item_code: l.item_snapshot?.code ?? null, item_name: l.item_name, unit: l.item_snapshot?.unit ?? null,
              qty: l.qty == null ? null : Number(l.qty), price: l.price ?? null, discount: '0.00', net: l.net, vat: l.vat,
              total: (Number(l.net ?? 0) + Number(l.vat ?? 0)).toFixed(2) })),
          });
        } else {
          const r: any = await readReceipt(t, ctx as any, id);
          if (r.receipt.voided) continue;
          const part = (r.parts ?? []).find((x: any) => x.status === 'confirmed') ?? r.parts?.[0] ?? {};
          salesVouchers.push({
            key: `receipt:${id}`, id, kind: 'receipt', number: r.receipt.number, date: r.receipt.date, counterparty: r.receipt.party_name,
            method: part.method ?? null, about: null, notes: null, total: r.receipt.total, status: 'posted', branch: r.receipt.branch_name,
            account_code: part.account_code ?? null, account_name: part.account_name ?? null,
            allocations: (r.allocations ?? []).map((a: any) => ({ document: `فاتورة مبيعات ${a.number}`, number: a.number, amount: a.amount, remaining: a.remaining })),
            lines: (r.parts ?? []).map((x: any) => ({ account_code: x.account_code, account_name: x.account_name, party_name: r.receipt.party_name, description: x.ref, amount: x.amount })),
          });
        }
      } catch { /* a document that can't be read is left out */ }
    }

    // purchasing: supplier invoices, returns / supplier notes and supplier payments (pur_documents). Amounts are halalas,
    // metres are tenths of a millimetre (10000 per metre).
    const pur = m ? (await t.query(
      `select d.id, d.kind, d.number, d.date, d.due_date, d.state, d.external_ref, d.party_id, d.supplier_snapshot, d.payload, d.created_at,
         p.name as party_name, o.reference as order_ref, b.name as branch_name, src.number as source_number,
         (select remaining_original::text from supplier_open so where so.document_id = d.id order by so.id limit 1) as remaining
       from pur_documents d left join parties p on p.id = d.party_id left join purchase_orders o on o.id = d.order_id
       left join branches b on b.id = d.branch_id left join pur_documents src on src.id = d.source_document_id
       where d.company_id = $1 and d.kind in ('invoice','supplier_return','supplier_credit_note','payment') and d.reversed_by is null
         ${since ? 'and d.created_at >= $2' : ''} order by d.id`, args)).rows : [];
    const purLines = pur.length ? (await t.query(
      `select l.document_id, l.line_no, l.kind, l.description, l.metres::text, l.original_net::text, l.original_discount::text, l.original_tax::text,
         l.tax_snapshot, l.unit_snapshot, i.code as item_code, i.name_ar as item_name, ol_o.reference as order_ref
       from purchasing_document_lines l left join items i on i.id = l.item_id
       left join purchase_orders ol_o on ol_o.id = l.order_id
       where l.company_id = $1 and l.document_id = any($2::int[]) order by l.document_id, l.line_no`, [co.id, pur.map((r) => r.id)])).rows : [];
    const purchaseInvoices: any[] = [];
    const purchaseVouchers: any[] = [];
    for (const d of pur) {
      if (d.kind === 'payment') {
        let fp: any = {};
        try { fp = JSON.parse(d.payload?.fingerprint ?? '{}'); } catch { /* none */ }
        // `pay` is the supplier open item (supplier_open) the payment settled; its document is the invoice
        const lot = fp.pay ? (await t.query(
          `select so.document_id, so.remaining_original::text as remaining, d.number from supplier_open so
           left join pur_documents d on d.id = so.document_id where so.id = $1 and so.company_id = $2`, [Number(fp.pay), co.id])).rows[0] : null;
        const target = lot?.document_id ? { number: lot.number, remaining: lot.remaining } : null;
        const acct = fp.cash ? (await t.query(
          'select code, name from account_definitions where account_id = $1 order by valid_from desc limit 1', [Number(fp.cash)])).rows[0] : null;
        purchaseVouchers.push({
          key: `purpay:${d.id}`, id: d.id, kind: 'payment', number: d.number, date: d.date, counterparty: d.party_name, method: null,
          about: 'سداد مورد', notes: null, total: fp.amount ?? null, status: d.state === 'posted' ? 'posted' : d.state, branch: d.branch_name,
          account_code: acct?.code ?? null, account_name: acct?.name ?? null,
          allocations: target ? [{ document: `فاتورة مشتريات ${target.number}`, number: target.number, amount: fp.amount ?? null,
            remaining: target.remaining == null ? null : sar(target.remaining) }] : [],
          lines: acct ? [{ account_code: acct.code, account_name: acct.name, party_name: d.party_name, description: 'سداد مورد', amount: fp.amount ?? null }] : [],
        });
        continue;
      }
      const ls = purLines.filter((l) => l.document_id === d.id);
      const h = (k: string) => ls.reduce((a, l) => a + Number(l[k] ?? 0), 0);
      const net = h('original_net'), disc = h('original_discount'), vat = h('original_tax');
      const orderRefs = [...new Set([d.order_ref, ...ls.map((l) => l.order_ref)].filter(Boolean))];
      purchaseInvoices.push({
        key: `pur:${d.id}`, id: d.id, source: 'purchase', kind: d.kind === 'invoice' ? 'purchase' : 'purchase_return',
        status: d.state === 'posted' ? 'posted' : d.state === 'draft' ? 'draft' : d.state, number: d.number, date: d.date,
        party_name: d.party_name, party_vat: d.supplier_snapshot?.vat_number || vatOf(d.party_id),
        payment_method: d.kind === 'invoice' ? (d.remaining != null && Number(d.remaining) === 0 ? 'cash' : 'credit') : null,
        payment_terms: daysBetween(d.date, d.due_date),
        linked_ref: (d.kind === 'invoice' ? orderRefs : [d.source_number ? `فاتورة مشتريات ${d.source_number}` : null].filter(Boolean)).join('، ') || null,
        branch: d.branch_name, subtotal: sar(net), discount: sar(disc), vat: sar(vat), total: sar(net + vat), paid: null,
        ref: d.external_ref, notes: null,
        lines: ls.map((l) => {
          const q = Number(l.metres) / 10000;
          return { item_code: l.item_code, item_name: l.item_name ?? l.description, unit: l.unit_snapshot?.name_ar ?? null, qty: q,
            price: q ? (Number(l.original_net) + Number(l.original_discount)) / 100 / q : null, discount: sar(l.original_discount),
            net: sar(l.original_net), vat_rate: l.tax_snapshot?.rate != null ? Number(l.tax_snapshot.rate) : null, vat: sar(l.original_tax),
            total: sar(Number(l.original_net) + Number(l.original_tax)) };
        }),
      });
    }

    const ent = (await t.query(
      `select id, number, date, description, purpose, origin, reference, via, created_by_name, posted_at
       from journal_entries where company_id = $1 ${notSeed} ${after('posted_at')} order by number`, args)).rows;
    const entLines = ent.length ? (await t.query(
      `select l.entry_id, l.line_no, l.account_code, l.account_name, l.description, l.debit, l.credit, p.name as party_name
       from journal_lines l left join parties p on p.id = l.party_id
       where l.company_id = $1 and l.entry_id = any($2) order by l.entry_id, l.line_no`, [co.id, ent.map((r) => r.id)])).rows : [];

    return {
      workspace: claims.ws,
      company: { id: co.id, code: co.code, name: co.name },
      since,
      customers: parties.filter((p) => p.kind === 'customer').map(party),
      suppliers: parties.filter((p) => p.kind === 'supplier').map(party),
      products: items.map((i) => ({ key: `item:${i.code}`, code: i.code, name: i.name_ar, name_en: i.name_en, kind: i.kind, unit: i.base_unit, vat_rate: i.vat_rate_bp / 100, created_at: i.created_at })),
      invoices: [...inv.map((r) => ({
        key: `legacy:${r.id}`, id: r.id, source: 'legacy', kind: r.kind, status: 'posted', number: r.number, date: r.date, party_name: r.party_name,
        party_vat: r.party_vat, payment_method: r.payment_method, payment_terms: null, linked_ref: null, branch: null,
        subtotal: sar(r.subtotal), discount: sar(r.discount), vat: sar(r.vat), total: sar(r.total), paid: sar(r.paid), ref: r.ref, notes: r.notes,
        via: r.via, created_by: r.created_by_name, created_at: r.created_at,
        lines: invLines.filter((l) => l.invoice_id === r.id).map((l) => ({
          item_code: l.item_code, item_name: l.item_name, unit: l.unit_name, qty: qty(l.qty_milli), price: sar(l.price), discount: sar(l.discount),
          net: sar(l.net), vat_rate: l.vat_rate_bp / 100, vat: sar(l.vat), total: sar(l.total) })),
      })), ...salesInvoices, ...purchaseInvoices],
      vouchers: [...vch.map((r) => ({
        key: `voucher:${r.id}`, id: r.id, kind: r.kind, number: r.number, date: r.date, counterparty: r.counterparty, method: r.method, about: r.about, notes: r.notes,
        total: sar(r.total), status: r.status, via: r.via, created_by: r.created_by_name, created_at: r.created_at, allocations: [],
        account_code: null, account_name: null,
        lines: vchLines.filter((l) => l.voucher_id === r.id).map((l) => ({
          account_code: l.account_code, account_name: l.account_name, party_name: l.party_name, description: l.description, amount: sar(l.amount) })),
      })), ...salesVouchers, ...purchaseVouchers],
      entries: ent.map((r) => ({
        key: `entry:${r.id}`, id: r.id, number: r.number, date: r.date, description: r.description, purpose: r.purpose, origin: r.origin, reference: r.reference,
        manual: r.origin === 'journal', via: r.via, created_by: r.created_by_name, posted_at: r.posted_at,
        lines: entLines.filter((l) => l.entry_id === r.id).map((l) => ({
          account_code: l.account_code, account_name: l.account_name, party_name: l.party_name, description: l.description,
          debit: Number(l.debit).toFixed(2), credit: Number(l.credit).toFixed(2) })),
      })),
    };
  });
}

// ------------------------------------------------------------------ reset (Tadreeb's «إعادة تعيين منشأتي»)
// The trainee's practice company is set aside (kept, renamed TR-X-…, no longer theirs) and the next «دفتر» click gives
// them a fresh one from the pool. Nothing is deleted.
export async function resetWorkspace(bearer: string) {
  if (!trainingEnabled()) fail('غير مفعّل', 404);
  const claims = verifyPass(bearer, undefined, RECORDS_AUDIENCE);
  await assertTrainingInstance();
  const code = codeFor(claims.ws);
  const moved = await platformTx(async (t) => {
    const { rows: [co] } = await t.query(
      `update companies set code = $2, name = name || ' (أرشيف)' where code = $1 returning id`,
      [code, `${TRAINING_CODE_PREFIX}X-${randomBytes(5).toString('hex').toUpperCase()}`]);
    if (!co) return null;
    await t.query(`select set_config('app.company_id', $1, true)`, [String(co.id)]);
    await t.query(`update memberships set status = 'inactive', ended_at = now() where company_id = $1 and status = 'active'`, [co.id]);
    return co.id as number;
  });
  setTimeout(() => void refillPool(), 50);
  return { reset: moved != null };
}

// ------------------------------------------------------------------ catalog (Tadreeb's trainee forms)
// The lists a trainee picks from inside Tadreeb (invoice builder, journal entry): their own company's customers,
// suppliers, items and postable accounts, practice data included. Opening it provisions the company if needed,
// so the lists match what the trainee will find in Daftar.
export async function catalog(bearer: string) {
  if (!trainingEnabled()) fail('غير مفعّل', 404);
  const claims = verifyPass(bearer, undefined, RECORDS_AUDIENCE);
  await assertTrainingInstance();
  const userId = await ensureUser(claims);
  const companyId = await ensureCompany(claims, userId);
  return tx({ companyId, branchScope: 'all' }, async (t) => {
    const parties = (await t.query(
      `select kind, name, vat_number from parties where company_id = $1 and active and not stopped order by name`, [companyId])).rows;
    const items = (await t.query(
      `select code, name_ar, base_unit, kind, vat_rate_bp from items where company_id = $1 and active order by name_ar`, [companyId])).rows;
    const accounts = (await t.query(
      `select a.classification, d.code, d.name from accounts a
       join lateral (select code, name from account_definitions ad where ad.account_id = a.id order by valid_from desc limit 1) d on true
       where a.company_id = $1 and not a.is_group and a.deleted_at is null and (a.stop_date is null or a.stop_date >= current_date)
       order by d.code`, [companyId])).rows;
    const branches = (await t.query('select name from branches where company_id = $1 order by id', [companyId])).rows.map((b) => b.name);
    return {
      branches,
      customers: parties.filter((p) => p.kind === 'customer').map((p) => ({ name: p.name, vat_number: p.vat_number })),
      suppliers: parties.filter((p) => p.kind === 'supplier').map((p) => ({ name: p.name, vat_number: p.vat_number })),
      items: items.map((i) => ({ code: i.code, name: i.name_ar, unit: i.base_unit, kind: i.kind, vat_rate: i.vat_rate_bp / 100 })),
      accounts: accounts.map((a) => ({ code: a.code, name: a.name, classification: a.classification })),
    };
  });
}

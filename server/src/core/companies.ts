import { randomBytes, createHash, scryptSync } from 'node:crypto';
import type { Tx } from '../db/pools.ts';
import type { Ctx } from './types.ts';
import { GRANTS, requireManager, type Grant } from './types.ts';
import { fail } from './errors.ts';
import { audit } from './audit.ts';
import { INITIAL_PIH } from './zatca.ts';
import { optionalId, assertOwnedDimension } from './command-validation.ts';
import { cap } from './paging.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 32).toString('hex')}`;
}
const INVITE_HOURS = 24;

// ---------- companies (platform) ----------
export type NewCompany = { code: string; name: string; activity?: string; seat_limit?: number; template_choice?: 'platform' | 'manager';
  vat_number?: string; cr_number?: string; manager_email: string; manager_name: string };

// Runs on the platform path. Returns the manager's one-time invitation link token.
export async function createCompany(tx: Tx, platformUserId: number, input: NewCompany, opts: { isDemo?: boolean; training?: boolean } = {}) {
  const code = input.code?.trim(), name = input.name?.trim();
  if (!code || !name) fail('رمز الشركة واسمها مطلوبان');
  const { rows: dup } = await tx.query('select 1 from companies where lower(code) = lower($1)', [code]);
  if (dup.length) fail('رمز الشركة مستخدم');
  const { rows: [co] } = await tx.query(
    `insert into companies(code, name, activity, seat_limit, template_choice, vat_number, cr_number, created_by, is_demo, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9, case when $9 then now() + interval '24 hours' end) returning *`,
    [code, name, input.activity ?? 'تجارة الأقمشة', input.seat_limit ?? 2, input.template_choice ?? 'platform', input.vat_number?.trim() || null,
      input.cr_number?.trim() || null, platformUserId, !!opts.isDemo]);
  await tx.query(`select set_config('app.company_id', $1, true)`, [String(co.id)]);
  const { rows: [b] } = await tx.query(`insert into branches(company_id, name) values ($1, 'المركز الرئيسي') returning id`, [co.id]);
  await tx.query(`insert into warehouses(company_id, branch_id, name) values ($1,$2,'المستودع الرئيسي')`, [co.id, b.id]);
  await tx.query(`insert into cost_centers(company_id, name) values ($1, 'مركز تكلفة عام')`, [co.id]);
  // the walk-in customer a new sale invoice starts with (the invoice screen picks it by this exact name)
  await tx.query(`insert into parties(company_id, kind, name) values ($1, 'customer', 'عميل عام')`, [co.id]);
  await tx.query('insert into zatca_state(company_id, icv, last_hash) values ($1, 0, $2)', [co.id, INITIAL_PIH]);
  await tx.query('insert into entry_sequences(company_id) values ($1)', [co.id]);
  let token: string | null = null;
  if (input.manager_email) token = (await createInvitation(tx, co.id, platformUserId, { role: 'manager', email: input.manager_email, display_name: input.manager_name })).token;
  await tx.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [platformUserId, co.id, 'company.create', JSON.stringify({ code, name })]);
  // a trainee's practice company (training instance) is theirs alone: the expert accountant doesn't join it
  if (!opts.isDemo && !opts.training) await joinTrainer(tx, co.id);
  return { company: co, manager_invite_token: token };
}

// The expert accountant trains the assistant on every real company's data, so it joins each one as an employee
// with every grant, all branches, and AI access (never as manager: that would block the owner's invitation).
// Joining also turns the assistant on there. An owner who removes it is not re-added. No-op before the account exists.
export const TRAINER_USERNAME = 'trainer';
export async function joinTrainer(tx: Tx, companyId: number) {
  const { rows: [u] } = await tx.query('select id from users where username = $1', [TRAINER_USERNAME]);
  if (!u) return;
  const { rowCount } = await tx.query(
    `insert into memberships(company_id, user_id, role, branch_id, operation_grants, ai_access) values ($1,$2,'employee',null,$3,true)
     on conflict (company_id, user_id) do nothing`, [companyId, u.id, [...GRANTS]]);
  if (rowCount) await tx.query(
    `update companies set ai_enabled = true,
       ai_monthly_credits_milli = case when ai_monthly_credits_milli = 0 then 5000000 else ai_monthly_credits_milli end
     where id = $1`, [companyId]);
}

export async function updateCompanyPlatform(tx: Tx, platformUserId: number, companyId: number, patch: { name?: string; code?: string; activity?: string; status?: string; template_choice?: string }) {
  const { rows: [before] } = await tx.query('select * from companies where id = $1', [companyId]);
  if (!before) fail('الشركة غير موجودة', 404);
  await tx.query(`update companies set name = coalesce($2, name), code = coalesce($3, code), activity = coalesce($4, activity),
    status = coalesce($5, status), template_choice = coalesce($6, template_choice) where id = $1`,
    [companyId, patch.name ?? null, patch.code ?? null, patch.activity ?? null, patch.status ?? null, patch.template_choice ?? null]);
  await tx.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [platformUserId, companyId, 'company.update', JSON.stringify(patch)]);
}

// ---------- seats (§6.1) ----------
export async function seatUsage(tx: Tx, companyId: number) {
  const { rows: [r] } = await tx.query(
    `select c.seat_limit,
       (select count(*) from memberships m join users u on u.id = m.user_id where m.company_id = c.id and m.role = 'employee' and m.status = 'active' and u.active and u.username <> '${TRAINER_USERNAME}')::int as active_employees,
       (select count(*) from invitations i where i.company_id = c.id and i.role = 'employee' and i.status = 'pending' and i.expires_at > now())::int as pending_invites
     from companies c where c.id = $1`, [companyId]);
  return { limit: r.seat_limit, used: r.active_employees + r.pending_invites, active_employees: r.active_employees, pending_invites: r.pending_invites };
}

// Serializes seat decisions per company so two requests can't take the last seat (§6.1, TEN-06).
async function lockSeats(tx: Tx, companyId: number) {
  await tx.query('select id from companies where id = $1 for update', [companyId]);
  const s = await seatUsage(tx, companyId);
  if (s.used >= s.limit) fail(`لا يوجد مقعد متاح (${s.used} من ${s.limit}) — زيادة الحد من إدارة المنصة`);
}

export async function setSeatLimit(tx: Tx, platformUserId: number, companyId: number, limit: number) {
  await tx.query('select id from companies where id = $1 for update', [companyId]);
  const s = await seatUsage(tx, companyId);
  if (!Number.isInteger(limit) || limit < 0) fail('حد المقاعد غير صالح');
  await tx.query('update companies set seat_limit = $2 where id = $1', [companyId, limit]);
  await tx.query('insert into platform_audit(user_id, company_id, action, detail) values ($1,$2,$3,$4)', [platformUserId, companyId, 'seats', JSON.stringify({ from: s.limit, to: limit, used: s.used, over: s.used > limit })]);
}

// ---------- invitations (§6.2) ----------
function cleanGrants(grants: string[] | null | undefined) {
  if (grants == null) return null;
  if (!Array.isArray(grants) || grants.some((g) => !GRANTS.includes(g as Grant))) fail('صلاحية العملية غير معروفة');
  return [...new Set(grants)];
}

export async function createInvitation(tx: Tx, companyId: number, byUserId: number, input: { role: 'manager' | 'employee'; email: string; display_name: string; branch_id?: number | null; grants?: string[] | null }) {
  optionalId(input.branch_id, 'الفرع');
  const email = input.email?.trim().toLowerCase();
  if (!email || !/^\S+@\S+\.\S+$/.test(email)) fail('البريد الإلكتروني غير صالح');
  if (!input.display_name?.trim()) fail('الاسم مطلوب');
  if (input.role === 'employee') await lockSeats(tx, companyId);
  if (input.branch_id) {
    const { rows } = await tx.query('select 1 from branches where id = $1 and company_id = $2', [input.branch_id, companyId]);
    if (!rows.length) fail('الفرع غير موجود');
  }
  const { rows: [pending] } = await tx.query(
    `select id from invitations where company_id = $1 and lower(email) = $2 and role = $3 and status = 'pending' and expires_at > now()`,
    [companyId, email, input.role]);
  if (pending) fail('توجد دعوة معلقة سارية لهذا البريد. ألغها أو استخدم الرابط القائم؛ لا يُحجز مقعد ثانٍ');
  const { rows: [member] } = await tx.query(
    `select m.status from memberships m join users u on u.id = m.user_id where m.company_id = $1 and lower(coalesce(u.email,'')) = $2`,
    [companyId, email]);
  if (member?.status === 'active') fail('هذا البريد لموظف فعال. أدر عضويته بدل دعوة جديدة');
  if (member?.status === 'inactive') fail('عضوية هذا البريد موقوفة. أعد تفعيلها إذا سمحت السعة، بدل دعوة جديدة');
  const grants = input.role === 'employee' ? cleanGrants(input.grants) : null;
  const token = randomBytes(24).toString('base64url');
  const { rows: [row] } = await tx.query(
    `insert into invitations(company_id, role, email, display_name, branch_id, operation_grants, token_hash, created_by, expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8, now() + interval '${INVITE_HOURS} hours') returning id`,
    [companyId, input.role, email, input.display_name.trim(), input.role === 'employee' ? input.branch_id ?? null : null, grants, sha(token), byUserId]);
  return { token, id: row.id as number, grants };
}

export async function inviteMember(tx: Tx, c: Ctx, input: { role: 'manager' | 'employee'; email: string; display_name: string; branch_id?: number | null; grants?: string[] | null }) {
  if (input.role === 'manager' && c.role !== 'platform') fail('تعيين مدير الشركة من صلاحية إدارة المنصة', 403);
  requireManager(c);
  const created = await createInvitation(tx, c.companyId, c.userId, input);
  await audit(tx, c, 'invitation.create', 'invitation', created.id, { after: { role: input.role, email: input.email.trim().toLowerCase(), branch_id: input.branch_id ?? null, grants: created.grants } });
  return { token: created.token, id: created.id, expires_in_hours: INVITE_HOURS };
}

// The live link stays. Acceptance reads the grants and branch stored now, and the audit keeps the previous values.
export async function updateInvitation(tx: Tx, c: Ctx, id: number, input: { branch_id?: number | null; grants?: string[] | null }) {
  requireManager(c);
  optionalId(input.branch_id, 'الفرع');
  const { rows: [i] } = await tx.query('select * from invitations where id = $1 and company_id = $2 for update', [id, c.companyId]);
  if (!i || i.status !== 'pending' || new Date(i.expires_at) < new Date()) fail('الدعوة ليست معلقة سارية');
  if (i.role !== 'employee') fail('نطاق دعوة المدير يحدده إنشاء الدعوة');
  if (input.branch_id) {
    const { rows } = await tx.query('select 1 from branches where id = $1 and company_id = $2', [input.branch_id, c.companyId]);
    if (!rows.length) fail('الفرع غير موجود');
  }
  const branchId = input.branch_id === undefined ? i.branch_id : input.branch_id;
  const grants = input.grants === undefined ? i.operation_grants : cleanGrants(input.grants);
  await tx.query('update invitations set branch_id = $2, operation_grants = $3 where id = $1', [id, branchId, grants]);
  await audit(tx, c, 'invitation.update', 'invitation', id, {
    before: { branch_id: i.branch_id, grants: i.operation_grants },
    after: { branch_id: branchId, grants },
  });
  return { id, branch_id: branchId, grants };
}

export async function cancelInvitation(tx: Tx, c: Ctx, id: number) {
  requireManager(c);
  const { rowCount } = await tx.query(`update invitations set status = 'cancelled' where id = $1 and company_id = $2 and status = 'pending'`, [id, c.companyId]);
  if (!rowCount) fail('الدعوة غير موجودة أو ليست معلقة');
  await audit(tx, c, 'invitation.cancel', 'invitation', id);
}

export async function invitationInfo(tx: Tx, token: string) {
  const { rows: [i] } = await tx.query(
    `select i.id, i.role, i.email, i.display_name, i.status, i.expires_at, c.name as company_name
     from invitations i join companies c on c.id = i.company_id where i.token_hash = $1`, [sha(token)]);
  if (!i || i.status !== 'pending' || new Date(i.expires_at) < new Date()) fail('الدعوة غير صالحة أو منتهية أو مستخدمة', 404);
  const { rows: [u] } = await tx.query('select 1 from users where lower(email) = lower($1)', [i.email]);
  return { role: i.role, display_name: i.display_name, company_name: i.company_name, email_hint: i.email.replace(/(.).+(@.+)/, '$1***$2'), has_account: !!u };
}

// New person: choose username + password. Existing person: must be logged in as the invited identity.
export async function acceptInvitation(tx: Tx, token: string, by: { userId?: number; username?: string; password?: string; full_name?: string }) {
  const { rows: [i] } = await tx.query('select * from invitations where token_hash = $1 for update', [sha(token)]);
  if (!i || i.status !== 'pending' || new Date(i.expires_at) < new Date()) fail('الدعوة غير صالحة أو منتهية أو مستخدمة', 404);
  if (i.branch_id !== null) {
    const { rows } = await tx.query('select id from branches where id = $1 and company_id = $2', [i.branch_id, i.company_id]);
    if (!rows.length) fail('فرع الدعوة لا يخص الشركة');
  }
  let userId = by.userId;
  if (userId) {
    const { rows: [u] } = await tx.query('select * from users where id = $1 and active', [userId]);
    if (!u || (u.email ?? '').toLowerCase() !== i.email) fail('هذه الدعوة لهوية أخرى — ادخل بالحساب المطابق للبريد المدعو', 403);
  } else {
    const { rows: [exists] } = await tx.query('select 1 from users where lower(email) = lower($1)', [i.email]);
    if (exists) fail('لهذا البريد حساب قائم — ادخل به أولًا ثم اقبل الدعوة', 409);
    if (!by.username?.trim() || (by.password ?? '').length < 8) fail('اختر اسم دخول وكلمة مرور (8 أحرف على الأقل)');
    const { rows: [dup] } = await tx.query('select 1 from users where lower(username) = lower($1)', [by.username!.trim()]);
    if (dup) fail('اسم الدخول مستخدم');
    const { rows: [u] } = await tx.query('insert into users(username, email, password_hash, full_name) values ($1,$2,$3,$4) returning id',
      [by.username!.trim(), i.email, hashPassword(by.password!), by.full_name?.trim() || i.display_name]);
    userId = u.id;
  }
  if (i.role === 'manager') {
    // keep exactly one active manager: the previous one steps down (keeps authorship of their entries)
    await tx.query(`update memberships set status = 'inactive', ended_at = now() where company_id = $1 and role = 'manager' and status = 'active' and user_id <> $2`, [i.company_id, userId]);
  }
  await tx.query(
    `insert into memberships(company_id, user_id, role, branch_id, status, operation_grants) values ($1,$2,$3,$4,'active',$5)
     on conflict (company_id, user_id) do update set role = $3, branch_id = $4, status = 'active', ended_at = null,
       operation_grants = coalesce($5, memberships.operation_grants)`,
    [i.company_id, userId, i.role, i.branch_id, i.operation_grants]);
  await tx.query(`update invitations set status = 'accepted', accepted_by = $2, accepted_at = now() where id = $1`, [i.id, userId]);
  await tx.query(`insert into audit_log(company_id, user_id, user_name, via, action, entity, entity_id) values ($1,$2,(select full_name from users where id = $2),'web','invitation.accept','invitation',$3)`, [i.company_id, userId, i.id]);
  return { user_id: userId, company_id: i.company_id };
}

// ---------- members ----------
export async function listMembers(tx: Tx, c: Ctx) {
  const { rows: members } = await tx.query(
    `select m.id, m.user_id, m.role, m.branch_id, m.status, m.operation_grants, m.created_at, m.ended_at, u.full_name, u.username, u.active as identity_active
     from memberships m join users u on u.id = m.user_id where m.company_id = $1 order by m.role, m.id`, [c.companyId]);
  const { rows: invites } = await tx.query(
    `select i.id, i.role, i.email, i.display_name, i.branch_id, i.operation_grants, b.name as branch_name, i.status, i.created_at, i.expires_at, (i.expires_at < now()) as expired
     from invitations i left join branches b on b.id = i.branch_id where i.company_id = $1 order by i.id desc limit ${cap(100)}`, [c.companyId]);
  return { members, invitations: invites.map((x) => ({ ...x, status: x.status === 'pending' && x.expired ? 'expired' : x.status })), seats: await seatUsage(tx, c.companyId) };
}

// Stopping a membership frees its seat and keeps authorship; it never touches the person's identity or other companies.
export async function setMemberStatus(tx: Tx, c: Ctx, membershipId: number, status: 'active' | 'inactive', reason?: string) {
  requireManager(c);
  const { rows: [m] } = await tx.query('select m.*, u.active as identity_active from memberships m join users u on u.id = m.user_id where m.id = $1 and m.company_id = $2', [membershipId, c.companyId]);
  if (!m) fail('العضوية غير موجودة', 404);
  if (m.role === 'manager') fail('لا يوقف مدير الشركة من هنا — تستبدله إدارة المنصة بدعوة مدير جديد');
  if (status === 'active') {
    if (!m.identity_active) fail('الهوية العامة لهذا الشخص معطلة');
    if (m.status !== 'active') await lockSeats(tx, c.companyId);
  }
  await tx.query(`update memberships set status = $2, ended_at = case when $2 = 'inactive' then now() end where id = $1`, [membershipId, status]);
  await audit(tx, c, status === 'active' ? 'member.reactivate' : 'member.stop', 'membership', membershipId, { reason, before: m.status, after: status });
}

// The company manager sets operation permissions. Branch scope stays a separate column.
// Saving a list replaces the legacy default. It does not stop the person and does not grant platform rights.
export async function setMemberGrants(tx: Tx, c: Ctx, membershipId: number, grants: string[]) {
  requireManager(c);
  const clean = cleanGrants(grants);
  if (!clean) fail('صلاحية العملية غير معروفة');
  const { rows: [prev] } = await tx.query('select operation_grants from memberships where id = $1 and company_id = $2 and role = \'employee\'', [membershipId, c.companyId]);
  const { rowCount } = await tx.query(
    `update memberships set operation_grants = $2 where id = $1 and company_id = $3 and role = 'employee'`,
    [membershipId, clean, c.companyId]);
  if (!rowCount) fail('العضوية غير موجودة', 404);
  await audit(tx, c, 'member.grants', 'membership', membershipId, { before: { grants: prev?.operation_grants ?? null }, after: { grants: clean } });
}

export async function setMemberBranch(tx: Tx, c: Ctx, membershipId: number, branchId: number | null) {
  requireManager(c);
  await assertOwnedDimension(tx, c, 'branches', branchId);
  const { rowCount } = await tx.query(`update memberships set branch_id = $2 where id = $1 and company_id = $3 and role = 'employee'`, [membershipId, branchId, c.companyId]);
  if (!rowCount) fail('العضوية غير موجودة', 404);
  await audit(tx, c, 'member.branch', 'membership', membershipId, { after: { branch_id: branchId } });
}

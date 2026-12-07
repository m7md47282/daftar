// The accountant who trains the assistant. One lasting company (not a demo: demos are deleted, and a lesson
// written there would go with them). The login screen opens this account the same way it opens a demo.
// Setup itself still creates no companies (BAS-03); this runs when the server starts.
import { pool, platformTx, tx } from './db/pools.ts';
import { hashPassword, createCompany, joinTrainer, TRAINER_USERNAME } from './core/companies.ts';
import type { Ctx } from './core/types.ts';
import { seedDemo } from './demo.ts';
import { newToken, sha256 } from './platform.ts';

const USERNAME = TRAINER_USERNAME;
const CODE = 'TRAIN';
const FULL_NAME = 'المحاسب الخبير';

let pending: Promise<{ userId: number; companyId: number }> | null = null;

export function ensureTrainer() {
  pending ??= build().catch((e) => { pending = null; throw e; });
  return pending;
}

async function build() {
  let user = (await pool.query('select id from users where username = $1', [USERNAME])).rows[0];
  if (!user) {
    user = (await pool.query(
      `insert into users(username, password_hash, full_name, ai_expert, ui_mode) values ($1,$2,$3,true,'ai') returning id`,
      [USERNAME, hashPassword(process.env.TRAINER_PASSWORD ?? 'trainer1234'), FULL_NAME])).rows[0];
  }
  // Expert, and the assistant is this person's home screen once the platform key is set.
  await pool.query(`update users set ai_expert = true, ui_mode = 'ai' where id = $1`, [user.id]);

  let company = (await platformTx((t) => t.query('select id, chart_state from companies where code = $1', [CODE]))).rows[0];
  if (!company) {
    const created = await platformTx((t) => createCompany(t, user.id, {
      code: CODE, name: 'منشأة التدريب', manager_email: '', manager_name: '', seat_limit: 2,
    }));
    company = { id: created.company.id, chart_state: created.company.chart_state };
  }
  await platformTx((t) => t.query(
    `insert into memberships(company_id, user_id, role, ai_access) values ($1,$2,'manager',true)
     on conflict (company_id, user_id) do update set role = 'manager', status = 'active', ended_at = null, ai_access = true`,
    [company.id, user.id]));

  if (company.chart_state === 'pending_template') {
    const ctx: Ctx = { userId: user.id, userName: FULL_NAME, companyId: company.id, role: 'manager', branchId: null, via: 'seed' };
    await seedDemo(ctx);
  }
  await tx({ companyId: company.id }, (t) => t.query(
    `update companies set ai_enabled = true,
       ai_monthly_credits_milli = case when ai_monthly_credits_milli = 0 then 5000000 else ai_monthly_credits_milli end
     where id = $1`, [company.id]));
  // every other real company (companies created later join in createCompany)
  const { rows: others } = await platformTx((t) => t.query(`select id from companies where not is_demo and id <> $1 and code not like 'TR-%'`, [company.id]));
  for (const o of others) await platformTx(async (t) => {
    await t.query(`select set_config('app.company_id', $1, true)`, [String(o.id)]);
    await joinTrainer(t, o.id);
  });
  return { userId: user.id as number, companyId: company.id as number };
}

export async function openTrainerSession() {
  const { userId, companyId } = await ensureTrainer();
  const token = newToken();
  await pool.query(`insert into sessions(token_hash, user_id, expires_at) values ($1, $2, now() + interval '12 hours')`, [sha256(token), userId]);
  return { token, companyId };
}

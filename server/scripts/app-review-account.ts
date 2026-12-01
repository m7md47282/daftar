// The App Store / Google Play reviewer login (docs/workflows/app-store-submission.md §4): user `appreview`, manager of a
// permanent sample company «مؤسسة النسيج الذهبي للأقمشة» (code REVIEW) filled by the demo seeder, AI on, never connected to
// ZATCA. Run inside the API container:  REVIEW_PASSWORD=… node server/scripts/app-review-account.ts
// Running it again only resets the password.
import { pool, platformTx, tx } from '../src/db/pools.ts';
import { createCompany, acceptInvitation, hashPassword } from '../src/core/companies.ts';
import { seedDemo } from '../src/demo.ts';
import type { Ctx } from '../src/core/types.ts';

const USERNAME = 'appreview', CODE = 'REVIEW', NAME = 'مؤسسة النسيج الذهبي للأقمشة';
const password = process.env.REVIEW_PASSWORD;
if (!password || password.length < 10) throw new Error('set REVIEW_PASSWORD (10+ characters)');

const admin = (await pool.query('select id from users where is_platform_admin order by id limit 1')).rows[0];
if (!admin) throw new Error('no platform admin');

let user = (await pool.query('select id from users where username = $1', [USERNAME])).rows[0];
let company = (await platformTx((t) => t.query('select id from companies where code = $1', [CODE]))).rows[0];

if (!company) {
  const created = await platformTx((t) => createCompany(t, admin.id, { code: CODE, name: NAME, manager_email: 'appreview@trenaza.com', manager_name: 'مراجع المتجر', seat_limit: 3 }));
  company = { id: created.company.id };
  if (!user) {
    const { user_id } = await platformTx((t) => acceptInvitation(t, created.manager_invite_token!, { username: USERNAME, password, full_name: 'مراجع المتجر' }));
    user = { id: user_id };
  }
}
if (!user) throw new Error('company exists but the reviewer user does not; fix by hand');
await pool.query('update users set password_hash = $2, active = true where id = $1', [user.id, hashPassword(password)]);

const { rows: [co] } = await platformTx((t) => t.query('select chart_state from companies where id = $1', [company.id]));
if (co.chart_state === 'pending_template') {
  const ctx: Ctx = { userId: user.id, userName: 'مراجع المتجر', companyId: company.id, role: 'manager', branchId: null, via: 'seed' };
  await seedDemo(ctx);
}
await tx({ companyId: company.id }, (t) => t.query(
  `update companies set ai_enabled = true,
     ai_monthly_credits_milli = case when ai_monthly_credits_milli = 0 then 5000000 else ai_monthly_credits_milli end
   where id = $1`, [company.id]));
await platformTx((t) => t.query(`update memberships set ai_access = true where company_id = $1 and user_id = $2`, [company.id, user.id]));
console.log(JSON.stringify({ user_id: user.id, company_id: company.id, code: CODE }));
await pool.end();

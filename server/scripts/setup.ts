// Explicit platform set-up (run by the operator, never on start-up):
//  - creates the database and app role if missing (existing data is never dropped)
//  - publishes the fabric chart template v1.0.0 (idempotent; a published version is immutable)
//  - creates the platform admin login if missing
// It never creates companies, accounts or demo data (BAS-03).
// Usage: node server/scripts/setup.ts            (or --fresh to wipe a local dev database)
import { ensureDatabase } from '../src/db/bootstrap.ts';
import { pool, platformTx, tx } from '../src/db/pools.ts';
import { publishTemplate, repairRentExpense } from '../src/core/templates.ts';
import { fabricTemplateContent } from '../src/core/template-fabric.ts';
import { approvedFabricTemplate } from '../src/core/fabric-approved.ts';
import { defaultFabricTemplate } from '../src/core/fabric-default.ts';
import { hashPassword } from '../src/core/companies.ts';

const fresh = process.argv.includes('--fresh');
const r = await ensureDatabase(undefined, { fresh });
console.log(r.created ? 'database created and migrations verified' : 'database exists — numbered migrations verified');
const username = process.env.SUPERADMIN_USERNAME ?? 'superadmin';
const { rows: [admin] } = await pool.query(
  `insert into users(username, password_hash, full_name, is_platform_admin) values ($1, $2, 'مدير المنصة', true)
   on conflict (username) do update set is_platform_admin = true returning id`, [username, hashPassword(process.env.SUPERADMIN_PASSWORD ?? 'change-me-now')]);
const t = await platformTx((x) => publishTemplate(x, admin.id, fabricTemplateContent()));
const approved = await platformTx((x) => publishTemplate(x, admin.id, approvedFabricTemplate()));
console.log(`template ${t.slug}@${t.version} published (${t.content.accounts.length} accounts)`);
console.log(`template ${approved.slug}@${approved.version} published (${approved.content.accounts.length} accounts)`);
// The default for new companies. Published templates are never changed; companies on 1.x and 2.x keep their charts.
const current = await platformTx((x) => publishTemplate(x, admin.id, defaultFabricTemplate()));
console.log(`template ${current.slug}@${current.version} published (${current.content.accounts.length} accounts)`);
const { rows: companies } = await platformTx((x) => x.query(
  `select c.id from companies c join chart_templates tpl on tpl.id = c.template_id
   where c.chart_state = 'from_template' and tpl.slug = 'fabric-trading' and split_part(tpl.version, '.', 1) = '2'`));
for (const co of companies) {
  const result = await tx({ companyId: co.id, userId: admin.id, platform: true }, (x) => repairRentExpense(x, {
    userId: admin.id, userName: 'مدير المنصة', companyId: co.id, role: 'platform', branchId: null, via: 'system',
  }));
  console.log(`chart repair company ${co.id}: ${JSON.stringify(result)}`);
}
// An older setup made the platform owner the manager of the acceptance fixture.
// That account stays the platform owner: companies and their admins are added from the console.
await pool.query(
  `delete from memberships where user_id = $1 and company_id in (select id from companies where code = 'ACCEPT')`,
  [admin.id]);
await pool.end();

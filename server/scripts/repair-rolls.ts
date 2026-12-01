// The roll repair of the fix ledger 2026-10-22 (A06): exits posted before rolls followed every exit (migration 0032)
// left the rolls longer than the stock. For every company, item and warehouse whose rolls exceed the stock, this books
// the excess on the oldest untracked exits through reconcileRolls (the same service a manager runs from the screen),
// taking available, unreserved rolls in order. It moves no stock, value or entry. Each place has a fixed request key,
// so running it again answers what it already did. Without --apply it reports the before/after and rolls back.
// Usage: node server/scripts/repair-rolls.ts [--apply] [--company <id>]
import { platformTx, pool, tx } from '../src/db/pools.ts';
import * as PUR from '../src/trader/purchasing.ts';
import type { Ctx } from '../src/core/types.ts';

const apply = process.argv.includes('--apply');
const only = process.argv.includes('--company') ? Number(process.argv[process.argv.indexOf('--company') + 1]) : null;
const REASON = 'مصالحة تاريخية: صرف سابق لتتبع اللفات (الهجرة 0032) — سجل الإصلاح A06';

// companies and memberships are read in the platform context; row security hides them from a plain connection
const { rows: companies } = await platformTx((t) => t.query(
  `select c.id, c.code, (select m.user_id from memberships m where m.company_id = c.id and m.role = 'manager' and m.status = 'active' order by m.id limit 1) as manager
   from companies c where ($1::int is null or c.id = $1) order by c.id`, [only]));
let places = 0, metres = 0;
for (const co of companies) {
  if (!co.manager) { console.log(`company ${co.id} (${co.code}): no active manager, skipped`); continue; }
  const c: Ctx = { userId: co.manager, userName: 'roll repair', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await tx({ companyId: co.id, branchScope: 'all', userId: co.manager }, async (t) => {
    const gaps = (await PUR.rollGaps(t, c)).filter((g: any) => g.out_of_step && g.exits.length);
    for (const g of gaps) {
      const r: any = await PUR.reconcileRolls(t, c, { item_id: g.item_id, warehouse_id: g.warehouse_id, reason: REASON, request_id: `roll-repair-a06:${g.item_id}:${g.warehouse_id}` });
      places++; metres += Number(r.reconciled);
      console.log(`company ${co.id} item ${g.code} warehouse ${g.warehouse_id}: rolls ${r.before?.rolls ?? '—'} → ${r.after?.rolls ?? '—'}, stock ${r.before?.stock ?? '—'}, reconciled ${r.reconciled}${r.replayed ? ' (already done)' : ''}`);
    }
    const left = (await PUR.rollGaps(t, c)).filter((g: any) => g.out_of_step);
    for (const g of left) console.log(`company ${co.id} item ${g.code} warehouse ${g.warehouse_id}: still ${g.excess} m over the stock (no untracked exit to book it on — check transfers)`);
  }, { rollback: !apply });
}
console.log(`${apply ? 'applied' : 'dry run (rolled back)'}: ${places} places, ${metres.toFixed(4)} m`);
await pool.end();

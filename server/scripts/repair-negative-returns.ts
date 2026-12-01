// Repair of 2026-11-19: a sound customer return received while its item was short (negative stock) was costed as a plain
// receipt — the short value went to the rounding account and the pending estimate stayed open (demo return 136). The
// engine now lets those metres cover the shortage. For every item with such a return, this replays the item under the
// corrected rule and posts the difference today as its own «تصحيح تكلفة» entry, linked to the return's stock event.
// Items whose books already match post nothing. Each item has a fixed request key, so a second run does nothing.
// Without --apply it prints the lines it would post and rolls back.
// Usage: node server/scripts/repair-negative-returns.ts [--apply] [--company <id>] [--date YYYY-MM-DD]
import { platformTx, pool, tx } from '../src/db/pools.ts';
import * as PUR from '../src/trader/purchasing.ts';
import type { Ctx } from '../src/core/types.ts';

const apply = process.argv.includes('--apply');
const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null);
const only = arg('--company') ? Number(arg('--company')) : null;
const date = arg('--date') ?? new Date().toISOString().slice(0, 10);

const { rows: companies } = await platformTx((t) => t.query(
  `select c.id, c.code, (select m.user_id from memberships m where m.company_id = c.id and m.role = 'manager' and m.status = 'active' order by m.id limit 1) as manager
   from companies c where ($1::int is null or c.id = $1) order by c.id`, [only]));
let posted = 0;
for (const co of companies) {
  if (!co.manager) continue;
  const c: Ctx = { userId: co.manager, userName: 'cost repair', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  await tx({ companyId: co.id, branchScope: 'all', userId: co.manager }, async (t) => {
    // the latest sound return per item whose actual metres came back while the item stood short before it
    const { rows } = await t.query(
      `select distinct on (r.item_id) r.item_id, r.id as event_id, i.code
         from stock_events r join items i on i.id = r.item_id
        where r.company_id = $1 and r.kind = 'customer_return' and r.qty > coalesce(r.pending_qty, 0)
          and (select coalesce(sum(case when e.kind in ('issue','damage','supplier_return') then -abs(e.qty) else e.qty end), 0)
                 from stock_events e where e.company_id = r.company_id and e.item_id = r.item_id and e.seq < r.seq) < 0
        order by r.item_id, r.seq desc`, [co.id]);
    for (const r of rows) {
      const out: any = await PUR.recostItem(t, c, { item_id: r.item_id, date, event_id: r.event_id, request_id: `recost-negative-return:${r.item_id}`,
        reason: 'مرتجع سليم استلم والمخزون سالب: يغطي العجز ويسوي التكلفة المعلقة' });
      if (out.replayed) { console.log(`company ${co.id} item ${r.code}: already corrected (document ${out.document_id})`); continue; }
      if (!out.lines.length) { console.log(`company ${co.id} item ${r.code}: books already match`); continue; }
      posted++;
      console.log(`company ${co.id} item ${r.code}: entry ${out.entry_number ?? '—'}`);
      for (const l of out.lines) console.log(`   account ${l.account_id}  ${l.debit ? 'Dr ' + l.debit : 'Cr ' + l.credit}`);
    }
  }, { rollback: !apply });
}
console.log(`${apply ? 'applied' : 'dry run (rolled back)'}: ${posted} item(s) corrected`);
await pool.end();

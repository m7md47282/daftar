// The 253-account default chart and the local/foreign split of customers and suppliers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_coa_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-coa-${randomBytes(3).toString('hex')}`;
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { tx, pool, platformTx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const { approvedFabricTemplate } = await import('../src/core/fabric-approved.ts');
const CO = await import('../src/core/companies.ts');
const F = await import('../src/core/fiscal.ts');
const J = await import('../src/core/journal.ts');
const M = await import('../src/trader/masters.ts');
const INV = await import('../src/trader/invoices.ts');
const VCH = await import('../src/trader/vouchers.ts');
const PUR = await import('../src/trader/purchasing.ts');
type Ctx = import('../src/core/types.ts').Ctx;

let adminId = 0, tplId = 0;
const pw = randomBytes(24).toString('base64url');
const T = <X>(c: Ctx, fn: (t: any) => Promise<X>) => tx({ companyId: c.companyId, branchScope: 'all', userId: c.userId }, fn);

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`, [CO.hashPassword(pw)])).rows[0].id;
  tplId = (await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()))).id;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

async function company(code: string) {
  const { company: co, manager_invite_token } = await platformTx((t) => CO.createCompany(t, adminId, { code, name: `شركة ${code}`, manager_email: `${code.toLowerCase()}@m.test`, manager_name: 'مدير' }));
  const { user_id } = await platformTx((t) => CO.acceptInvitation(t, manager_invite_token!, { username: `${code.toLowerCase()}-mgr`, password: pw }));
  const c: Ctx = { userId: user_id, userName: 'مدير', companyId: co.id, role: 'manager', branchId: null, via: 'web' };
  const applied = await T(c, (t) => TP.applyTemplate(t, { ...c, userId: adminId, role: 'platform' }, tplId, '2026-01-01', true));
  await T(c, (t) => F.createYear(t, c, { start_date: '2026-01-01', end_date: '2026-12-31' }));
  const id = async (accountCode: string) => (await T(c, (t) => t.query(
    `select a.id from accounts a join account_definitions d on d.account_id = a.id and d.valid_to is null where a.company_id = $1 and d.code = $2`,
    [c.companyId, accountCode]))).rows[0]?.id as number;
  const moved = async (accountCode: string) => {
    const accountId = await id(accountCode);
    return (await T(c, (t) => t.query(
      'select coalesce(sum(debit - credit), 0)::numeric(20,2)::text as n, count(*)::int as lines from journal_lines where company_id = $1 and account_id = $2',
      [c.companyId, accountId]))).rows[0] as { n: string; lines: number };
  };
  const branch = (await T(c, (t) => M.structure(t, c))).branches[0];
  const item = await T(c, (t) => M.saveItem(t, c, { code: `IT-${code}`, name_ar: 'قماش', base_unit: 'متر', vat_rate_pct: 15,
    units: [{ name: 'متر', factor: 1, price: 100, is_default: true }] }));
  const doc = (input: any) => T(c, (t) => INV.createInvoice(t, c, { branch_id: branch.id, date: '2026-03-01', ...input }));
  const line = (qty: number, price?: string) => [{ item_id: item.id, unit_name: 'متر', qty, ...(price ? { price } : {}) }];
  return { c, applied, id, moved, doc, line, branch };
}

test('the default template carries 253 accounts: 61 groups, 192 posting, and validates', () => {
  const t = defaultFabricTemplate();
  assert.deepEqual(TP.validateTemplate(t), []);
  assert.equal(t.accounts.length, 253);
  assert.equal(t.accounts.filter((a) => a.is_group).length, 61);
  assert.equal(new Set(t.accounts.map((a) => a.code)).size, 253);
  const by = new Map(t.accounts.map((a) => [a.code, a]));
  for (const a of t.accounts) {
    if (a.parent) assert.ok(by.get(a.parent)?.is_group, `${a.code} sits under a group`);
    assert.equal(a.module, null, `${a.code} is created with the chart`);
  }
  for (const code of ['11201', '21101']) assert.equal(by.get(code)!.is_group, true);
  const split = [['1120101', '11201', 'debit'], ['1120102', '11201', 'debit'], ['2110101', '21101', 'credit'], ['2110102', '21101', 'credit']];
  for (const [code, parent, nature] of split) {
    const a = by.get(code)!;
    assert.equal(a.parent, parent); assert.equal(a.is_group, false); assert.equal(a.nature, nature); assert.equal(a.level, 5);
  }
  // Nature is per account, not inferred from the root: contra accounts keep their own side.
  assert.equal(by.get('11209')!.nature, 'credit');
  assert.equal(by.get('42001')!.nature, 'debit');
  // The 234 rows the v2 chart already carried stay identical in identity, place, type and nature.
  const v2 = approvedFabricTemplate().accounts.filter((a) => !['11201', '21101'].includes(a.code));
  assert.equal(v2.length, 234);
  for (const a of v2) {
    const b = by.get(a.code)!;
    assert.deepEqual([b.name, b.parent, b.is_group, b.nature, b.classification], [a.name, a.parent, a.is_group, a.nature, a.classification], a.code);
  }
});

test('applying it creates all 253 accounts and links local parties; foreign customers wait for activation', async () => {
  const { c, applied, id } = await company('COA1');
  assert.equal(applied.accounts, 253);
  const { rows: [co] } = await T(c, (t) => t.query('select pack_accounts from companies where id = $1', [c.companyId]));
  assert.equal(co.pack_accounts.customers, await id('1120101'));
  assert.equal(co.pack_accounts.suppliers, await id('2110101'));
  assert.equal(co.pack_accounts.suppliers_foreign, await id('2110102'));
  assert.equal(co.pack_accounts.customers_foreign, undefined);
  assert.ok(await id('1120102'), 'the optional account exists in the chart');
  const { rows: starts } = await T(c, (t) => t.query('select distinct start_date::text as d from accounts where company_id = $1', [c.companyId]));
  assert.deepEqual(starts.map((r: any) => r.d), ['2026-01-01']);
  // Setting up the chart posts nothing.
  const { rows: [n] } = await T(c, (t) => t.query('select count(*)::int as n from journal_lines where company_id = $1', [c.companyId]));
  assert.equal(n.n, 0);
});

test('the customer and supplier groups refuse posting', async () => {
  const { c, id } = await company('COA2');
  const [customers, suppliers, cash] = [await id('11201'), await id('21101'), await id('111101')];
  await assert.rejects(T(c, (t) => J.postEntry(t, c, { date: '2026-02-01', description: 'على الأب', purpose: 'normal',
    lines: [{ account_id: customers, debit: '10.00' }, { account_id: cash, credit: '10.00' }] })));
  await assert.rejects(T(c, (t) => J.postEntry(t, c, { date: '2026-02-01', description: 'على الأب', purpose: 'normal',
    lines: [{ account_id: cash, debit: '10.00' }, { account_id: suppliers, credit: '10.00' }] })));
  const group = await id('11201');
  await assert.rejects(T(c, (t) => TP.setPostingLinks(t, c, { customers: group })), /حساب حركة/);
});

test('local and foreign parties post to their own control accounts; a foreign customer needs the account turned on', async () => {
  const { c, id, moved, doc, line } = await company('COA3');
  const local = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد محلي' }));
  const abroad = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', scope: 'foreign', name: 'مورد خارجي' }));
  await doc({ kind: 'purchase', party_id: local.id, payment_method: 'credit', lines: line(10, '40') });
  await doc({ kind: 'purchase', party_id: abroad.id, payment_method: 'credit', lines: line(10, '50') });
  assert.equal((await moved('2110101')).n, '-460.00');
  assert.equal((await moved('2110102')).n, '-575.00');
  assert.equal((await moved('21101')).lines, 0, 'the group carries no lines of its own');

  const buyer = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل محلي' }));
  const exporter = await T(c, (t) => M.createParty(t, c, { kind: 'customer', scope: 'foreign', name: 'عميل خارجي' }));
  await doc({ kind: 'sale', party_id: buyer.id, payment_method: 'credit', lines: line(2) });
  assert.equal((await moved('1120101')).n, '230.00');
  // Not turned on: refused with a setup message, never posted silently to local customers.
  await assert.rejects(doc({ kind: 'sale', party_id: exporter.id, payment_method: 'credit', lines: line(1) }), /العملاء الخارجيين/);
  assert.equal((await moved('1120101')).n, '230.00');
  const localId = await id('1120101');
  await assert.rejects(T(c, (t) => TP.setPostingLinks(t, c, { customers_foreign: localId })), /لا يُدمج/);
  await T(c, async (t) => TP.setPostingLinks(t, c, { customers_foreign: await id('1120102') }));
  await doc({ kind: 'sale', party_id: exporter.id, payment_method: 'credit', lines: line(1) });
  assert.equal((await moved('1120102')).n, '115.00');
  assert.equal((await moved('11201')).lines, 0);

  // A receipt for the foreign customer settles the foreign account.
  await T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', date: '2026-03-02', lines: [{ party_id: exporter.id, amount: '115.00' }] }));
  assert.equal((await moved('1120102')).n, '0.00');
});

test('a classification does not move a balance, and a later return follows its original invoice', async () => {
  const { c, moved, doc, line } = await company('COA4');
  await T(c, async (t) => TP.setPostingLinks(t, c, { customers_foreign: (await t.query(
    `select account_id from account_definitions where company_id = $1 and code = '1120102'`, [c.companyId])).rows[0].account_id }));
  const supplier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', name: 'مورد' }));
  await doc({ kind: 'purchase', party_id: supplier.id, payment_method: 'cash', lines: line(10, '40') });
  const buyer = await T(c, (t) => M.createParty(t, c, { kind: 'customer', name: 'عميل' }));
  const sale = await doc({ kind: 'sale', party_id: buyer.id, payment_method: 'credit', lines: line(2) });
  await assert.rejects(T(c, (t) => M.updateParty(t, c, buyer.id, { scope: 'foreign' })), /رصيد قائم/);

  await T(c, (t) => VCH.createVoucher(t, c, { kind: 'receipt', date: '2026-03-02', lines: [{ party_id: buyer.id, amount: '230.00' }] }));
  await T(c, (t) => M.updateParty(t, c, buyer.id, { scope: 'foreign' }));
  await doc({ kind: 'sale_return', party_id: buyer.id, payment_method: 'credit', original_invoice_number: sale.number, date: '2026-03-03', lines: line(1) });
  assert.equal((await moved('1120101')).n, '-115.00', 'the return credits the account its invoice used');
  assert.equal((await moved('1120102')).lines, 0);
});

test('purchasing readiness reads the supplier links and the chart\'s own result accounts', async () => {
  const { c } = await company('COA5');
  const r = await T(c, (t) => PUR.roleReadiness(t, c, '2026-03-01'));
  const role = (k: string) => r.roles.find((x: any) => x.role_key === k)!;
  assert.equal(role('payables').code, '2110101');
  assert.equal(role('payables_foreign').code, '2110102');
  assert.equal(role('rounding').code, '51005');
  assert.equal(role('pending_cogs').code, '51004');
  assert.equal(role('return_variance').code, '51006');
  assert.ok(!r.missing.includes('payables'));
});

test('the purchasing engine posts a foreign supplier to 2110102, pays from its lot, and keeps the value exact (no rounding posting)', async () => {
  const { c, moved } = await company('COA6');
  const branch = await T(c, (t) => M.createBranch(t, c, { name: 'جدة' }));
  const warehouse = (await T(c, (t) => t.query('select id from warehouses where company_id = $1 and branch_id = $2 order by id limit 1', [c.companyId, branch.id]))).rows[0].id;
  const cash = (await T(c, (t) => t.query('select cash_account_id from branches where id = $1', [branch.id]))).rows[0].cash_account_id;
  const a = await T(c, (t) => M.saveItem(t, c, { code: 'A1', name_ar: 'قماش أ', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const b = await T(c, (t) => M.saveItem(t, c, { code: 'B1', name_ar: 'قماش ب', units: [{ name: 'متر', factor: 1, is_default: true }] }));
  const supplier = await T(c, (t) => M.createParty(t, c, { kind: 'supplier', scope: 'foreign', name: 'مورد مستورد' }));
  const ship = await T(c, (t) => PUR.openShipment(t, c, { name: 'استيراد', party_id: supplier.id, branch_id: branch.id, ownership: 'in_transit' }));
  const inv = await T(c, (t) => PUR.postInvoice(t, c, {
    date: '2026-06-01', branch_id: branch.id, party_id: supplier.id, shipment_id: ship.id,
    lines: [
      { kind: 'goods', item_id: a.id, amount: '1500.00', metres: '500.00' },
      { kind: 'goods', item_id: b.id, amount: '375.00', metres: '150.00' },
      { kind: 'shared', amount: '500.00' },
    ],
  }));
  await T(c, (t) => PUR.approveAllocation(t, c, { shipment_id: ship.id, method: 'financial' }));
  await T(c, (t) => PUR.postReceipt(t, c, { date: '2026-06-02', warehouse_id: warehouse, shipment_id: ship.id,
    lines: [{ item_id: a.id, metres: '500.00' }, { item_id: b.id, metres: '150.00' }] }));
  assert.equal((await moved('2110102')).n, '-2375.00');
  assert.equal((await moved('2110101')).lines, 0);
  assert.equal((await moved('51005')).lines, 0, 'an exact receipt posts nothing to rounding (BLOCK-03)');
  assert.equal((await moved('11301')).n, '2375.00');
  const { rows: made } = await T(c, (t) => t.query(`select 1 from account_definitions where company_id = $1 and code like '5109%'`, [c.companyId]));
  assert.equal(made.length, 0, 'no second rounding account is created');

  const lot = (await T(c, (t) => t.query('select id, account_id from supplier_open where document_id = $1', [inv.id]))).rows[0];
  assert.ok(lot.account_id, 'the payable remembers its control account');
  await T(c, (t) => PUR.postPayment(t, c, { date: '2026-06-03', branch_id: branch.id, party_id: supplier.id, payable_id: lot.id, amount: '2375.00', cash_account_id: cash }));
  assert.equal((await moved('2110102')).n, '0.00');
});

test('the account card shows its reference, actual links and path; a stale save is refused', async () => {
  const { c, id } = await company('COA7');
  const A = await import('../src/core/accounts.ts');
  const card = await T(c, async (t) => A.getAccount(t, c, await id('1120101')));
  assert.equal(card.source, 'template');
  assert.equal(card.level, 5);
  assert.deepEqual(card.path.map((p: any) => p.code), ['1', '11', '112', '11201', '1120101']);
  assert.equal(card.reference?.condition, 'أساسي');
  assert.ok(card.links.some((l: any) => l.label === 'العملاء المحليون'));
  assert.equal(card.active, true);
  const foreign = await T(c, async (t) => A.getAccount(t, c, await id('1120102')));
  assert.equal(foreign.links.length, 0, 'the optional account is not linked until turned on');
  const stale = card.version;
  await T(c, (t) => A.addDefinition(t, c, card.id, { name: 'العملاء المحليون — الجملة', valid_from: '2026-02-01', version: stale }));
  await assert.rejects(T(c, (t) => A.addDefinition(t, c, card.id, { name: 'اسم آخر', valid_from: '2026-03-01', version: stale })),
    (e: any) => e.status === 409 || /تغيّرت/.test(e.message));
});

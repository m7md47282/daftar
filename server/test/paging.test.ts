// Lists a page at a time (2026-11-20): ?page=&page_size= gives { rows, total, page, page_size }; the pages together are
// exactly the whole list, in the same order; without ?page= the older whole-list answer is unchanged.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_pg_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-pg-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off';
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { pool, platformTx, tx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const PG = await import('../src/core/paging.ts');

const app = buildApp();
let companyId = 0, token = '';
const get = async (url: string) => {
  const r = await app.inject({ method: 'GET', url, headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) } });
  assert.equal(r.statusCode, 200, `${url}: ${r.body.slice(0, 200)}`);
  return r.json();
};

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  const adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`,
    [CO.hashPassword(randomBytes(24).toString('base64url'))])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
  const demo = await P.createDemoSession('manager', seedDemo);
  companyId = demo.companyId; token = demo.token;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

describe('paging helpers', () => {
  test('pageOf reads page and size, bounded', () => {
    assert.equal(PG.pageOf({}), null);
    assert.deepEqual(PG.pageOf({ page: '3', page_size: '50' }), { page: 3, size: 50, offset: 100 });
    assert.deepEqual(PG.pageOf({ page: '0', page_size: '9999' }), { page: 1, size: 200, offset: 0 });
    assert.deepEqual(PG.pageOf({ page: 'x' }), { page: 1, size: 25, offset: 0 });
  });
  test('pageRows cuts and clamps past the end', () => {
    const all = Array.from({ length: 53 }, (_, i) => i);
    assert.deepEqual(PG.pageRows(all, { page: 3, page_size: 25 }), { rows: [50, 51, 52], total: 53, page: 3, page_size: 25 });
    assert.equal(PG.pageRows(all, { page: 9, page_size: 25 }).page, 3);
    assert.deepEqual(PG.pageRows([], { page: 2 }), { rows: [], total: 0, page: 1, page_size: 25 });
  });
  test('pageAnswer leaves whole-list requests and already-paged answers alone', () => {
    assert.deepEqual(PG.pageAnswer([1, 2], {}), [1, 2]);
    const done = { rows: [1], total: 9, page: 2, page_size: 1 };
    assert.equal(PG.pageAnswer(done, { page: 1 }), done);
    assert.deepEqual(PG.pageAnswer({ rows: [1, 2, 3], totals: 6 }, { page: 2, page_size: 2 }), { rows: [3], totals: 6, total: 3, page: 2, page_size: 2 });
  });
});

// every page of size 7 joined back equals the whole list, in order, and the total matches
async function walk(url: string, key = 'id') {
  const sep = url.includes('?') ? '&' : '?';
  const whole = await get(url);
  const all: any[] = Array.isArray(whole) ? whole : whole.rows;
  const first = await get(`${url}${sep}page=1&page_size=7`);
  assert.equal(first.page, 1); assert.equal(first.page_size, 7);
  assert.ok(first.total >= all.length, `${url}: total ${first.total} < whole ${all.length}`);
  const got: any[] = [];
  for (let p = 1; p <= Math.ceil(first.total / 7); p++) {
    const r = await get(`${url}${sep}page=${p}&page_size=7`);
    assert.ok(r.rows.length <= 7);
    got.push(...r.rows);
  }
  assert.equal(got.length, first.total, `${url}: pages hold ${got.length}, total says ${first.total}`);
  // the whole list may be capped; the pages are not, and start the same way
  assert.deepEqual(got.slice(0, all.length).map((r) => r[key]), all.map((r) => r[key]), `${url}: order differs`);
  return first.total as number;
}

describe('paged endpoints', () => {
  test('journal entries are paged in the database', async () => { assert.ok(await walk('/api/entries') > 7); });
  test('vouchers are paged in the database', async () => { await walk('/api/vouchers'); });
  test('lists cut by the shared answer hook', async () => {
    for (const u of ['/api/sales/invoices', '/api/sales/customers', '/api/items', '/api/audit-log', '/api/period-events']) await walk(u);
  });
  test('a capped whole list is not capped when paged', async () => {
    // more entries than the whole-list limit asked for: the paged total is the true count
    const whole = await get('/api/entries?limit=5');
    assert.equal(whole.length, 5);
    const paged = await get('/api/entries?page=1&page_size=5&limit=5');
    assert.ok(paged.total > 5);
    const n = (await tx({ companyId, branchScope: 'all', userId: 0 }, (t) => t.query('select count(*)::int as n from journal_entries where company_id = $1', [companyId]))).rows[0].n;
    assert.equal(paged.total, n);
  });
});

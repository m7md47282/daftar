// Ledger reports at Qoyod parity (2026-11-22): the ledger summary tree, statement filters on the line ledger, the
// monthly account summary and the detailed journal report. Every new figure is checked against the audited ledger
// and trial balance it is built from.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

process.env.PG_DATABASE = `daftar_lr_${randomBytes(4).toString('hex')}`;
process.env.STORAGE_DIR = `/tmp/daftar-lr-${randomBytes(3).toString('hex')}`;
process.env.AI_LEARN = 'off';
const { ensureDatabase, dropDatabase } = await import('../src/db/bootstrap.ts');
const { pool, platformTx, tx } = await import('../src/db/pools.ts');
const TP = await import('../src/core/templates.ts');
const CO = await import('../src/core/companies.ts');
const { defaultFabricTemplate } = await import('../src/core/fabric-default.ts');
const P = await import('../src/platform.ts');
const { seedDemo } = await import('../src/demo.ts');
const { buildApp } = await import('../src/http/app.ts');
const { today } = await import('../src/core/audit.ts');

const app = buildApp();
let companyId = 0, token = '';
const get = async (url: string, status = 200) => {
  const r = await app.inject({ method: 'GET', url, headers: { cookie: `daftar_session=${token}`, 'x-company-id': String(companyId) } });
  assert.equal(r.statusCode, status, `${url}: ${r.body.slice(0, 300)}`);
  return r.json();
};
const Y = today().slice(0, 4), FROM = `${Y}-01-01`, TO = `${Y}-12-31`;
const h = (v: string) => Math.round(Number(v) * 100); // halalas, exact for 2-decimal strings
const signed = (v: string, side: string) => (side === 'دائن' ? -h(v) : h(v));

before(async () => {
  await ensureDatabase(process.env.PG_DATABASE, { fresh: true });
  const adminId = (await pool.query(`insert into users(username, password_hash, full_name, is_platform_admin) values ('root', $1, 'مدير المنصة', true) returning id`,
    [CO.hashPassword(randomBytes(24).toString('base64url'))])).rows[0].id;
  await platformTx((t) => TP.publishTemplate(t, adminId, defaultFabricTemplate()));
  const demo = await P.createDemoSession('manager', seedDemo);
  companyId = demo.companyId; token = demo.token;
});
after(async () => { await pool.end(); await dropDatabase(process.env.PG_DATABASE!); });

// the busiest posting account in the year, for the line-level checks
async function busyAccount() {
  const tb = await get(`/api/books/trial-balance?from=${FROM}&to=${TO}&mode=after_adjustments&view=leaves`);
  const r = [...tb.rows].sort((a: any, b: any) => (h(b.debit) + h(b.credit)) - (h(a.debit) + h(a.credit)))[0];
  assert.ok(r && h(r.debit) > 0 && h(r.credit) > 0, 'demo has an account moving both ways');
  return { tb, id: r.account_id as number };
}

describe('ملخص دفتر الأستاذ', () => {
  test('leaf movement equals the trial balance; every group total is its children; grand total balances', async () => {
    const { tb } = await busyAccount();
    const s = await get(`/api/books/ledger-summary?from=${FROM}&to=${TO}&mode=after_adjustments`);
    assert.ok(s.rows.length > 0);
    assert.equal(s.totals.debit, tb.totals.debit); assert.equal(s.totals.credit, tb.totals.credit);
    assert.equal(s.balanced, true); assert.equal(s.totals.net, '0.00');
    // with no depth cut, the account rows are exactly the trial balance's moving leaves
    const moving = tb.rows.filter((r: any) => h(r.debit) || h(r.credit));
    const leaves = s.rows.filter((r: any) => r.kind === 'account');
    assert.ok(leaves.every((r: any) => !r.rolled));
    assert.deepEqual(leaves.map((r: any) => [r.account_id, r.debit, r.credit]).sort(), moving.map((r: any) => [r.account_id, r.debit, r.credit]).sort());
    // each total row = the sum of the rows directly inside its header (accounts and nested totals)
    const stack: { id: number; d: number; c: number }[] = [];
    for (const r of s.rows) {
      if (r.kind === 'head') { stack.push({ id: r.account_id, d: 0, c: 0 }); continue; }
      if (r.kind === 'total') {
        const g = stack.pop()!;
        assert.equal(g.id, r.account_id, 'header and total pair up');
        assert.equal(h(r.debit), g.d, `${r.code} debit`); assert.equal(h(r.credit), g.c, `${r.code} credit`);
        const net = h(r.debit) - h(r.credit);
        assert.equal(signed(r.net, r.net_side), net, `${r.code} net keeps its side`);
      }
      const top = stack[stack.length - 1];
      if (top) { top.d += h(r.debit); top.c += h(r.credit); }
    }
    assert.equal(stack.length, 0);
  });

  test('depth 1 shows only the account types, rolled up, summing to the grand total', async () => {
    const s = await get(`/api/books/ledger-summary?from=${FROM}&to=${TO}&mode=after_adjustments&depth=1`);
    assert.ok(s.rows.length > 0 && s.rows.every((r: any) => r.kind === 'account' && r.level === 1));
    assert.equal(s.rows.reduce((a: number, r: any) => a + h(r.debit), 0), h(s.totals.debit));
    assert.equal(s.rows.reduce((a: number, r: any) => a + h(r.credit), 0), h(s.totals.credit));
    const d2 = await get(`/api/books/ledger-summary?from=${FROM}&to=${TO}&mode=after_adjustments&depth=2`);
    assert.ok(d2.rows.every((r: any) => r.level <= 2));
    assert.equal(d2.totals.debit, s.totals.debit);
  });

  test('ytd runs from the fiscal year start up to the end date', async () => {
    const mid = `${Y}-${today().slice(5, 7)}-01`;
    const s = await get(`/api/books/ledger-summary?from=${mid}&to=${TO}&mode=after_adjustments&ytd=1`);
    assert.equal(s.from, FROM); assert.equal(s.requested_from, mid); assert.equal(s.ytd, true);
    const whole = await get(`/api/books/ledger-summary?from=${FROM}&to=${TO}&mode=after_adjustments`);
    assert.equal(s.totals.debit, whole.totals.debit);
  });
});

describe('كشف الحساب — statement filters', () => {
  test('side, amount and party filters keep true running balances; totals follow the shown lines', async () => {
    const { id } = await busyAccount();
    const base = `/api/books/ledger?account_id=${id}&from=${FROM}&to=${TO}&mode=after_adjustments`;
    const all = await get(base);
    assert.equal(all.filter, undefined, 'no filter → unchanged answer');
    assert.ok(all.lines.every((l: any) => typeof l.kind_label === 'string' && 'reference' in l));
    const bal = new Map(all.lines.map((l: any) => [l.line_id, `${l.balance}|${l.balance_side}`]));
    for (const side of ['debit', 'credit'] as const) {
      const f = await get(`${base}&side=${side}`);
      assert.deepEqual(f.filter, { side, min: null, max: null, party_id: null });
      assert.ok(f.lines.length > 0 && f.lines.length < all.lines.length);
      assert.ok(f.lines.every((l: any) => h(side === 'debit' ? l.debit : l.credit) > 0));
      for (const l of f.lines) assert.equal(`${l.balance}|${l.balance_side}`, bal.get(l.line_id), 'a shown line keeps its real balance');
      assert.equal(f.opening, all.opening); assert.equal(f.closing, all.closing); assert.equal(f.closing_side, all.closing_side);
      assert.equal(h(f.total_debit), f.lines.reduce((a: number, l: any) => a + h(l.debit), 0));
      assert.equal(h(f.total_credit), f.lines.reduce((a: number, l: any) => a + h(l.credit), 0));
    }
    const amounts = all.lines.map((l: any) => Math.max(h(l.debit), h(l.credit))).sort((a: number, b: number) => a - b);
    const lo = amounts[Math.floor(amounts.length / 3)], hi = amounts[Math.floor((2 * amounts.length) / 3)];
    const r = await get(`${base}&min=${(lo / 100).toFixed(2)}&max=${(hi / 100).toFixed(2)}`);
    assert.equal(r.lines.length, amounts.filter((v: number) => v >= lo && v <= hi).length);
    await get(`${base}&min=5&max=1`, 400);
    await get(`${base}&min=abc`, 400);
    // the paged answer carries the same filter
    const pg = await get(`${base}&side=debit&page=1&page_size=2`);
    assert.equal(pg.total, (await get(`${base}&side=debit`)).lines.length);
  });

  test('party filter shows only that party\'s lines', async () => {
    const q = (sql: string, args: unknown[]) => tx({ companyId }, (t) => t.query(sql, args));
    const { rows: [p] } = await q(`select jl.account_id, jl.party_id from journal_lines jl where jl.company_id = $1 and jl.party_id is not null and jl.date between $2 and $3
      group by 1, 2 order by count(*) desc limit 1`, [companyId, FROM, TO]);
    assert.ok(p, 'demo has party lines');
    const f = await get(`/api/books/ledger?account_id=${p.account_id}&from=${FROM}&to=${TO}&party_id=${p.party_id}`);
    const { rows: [{ n }] } = await q(`select count(*)::int as n from journal_lines where company_id = $1 and account_id = $2 and party_id = $3 and date between $4 and $5`,
      [companyId, p.account_id, p.party_id, FROM, TO]);
    assert.equal(f.lines.length, n);
  });
});

describe('ملخص الحساب', () => {
  test('months chain opening to closing and agree with the line ledger', async () => {
    const { id } = await busyAccount();
    const s = await get(`/api/books/account-summary?account_id=${id}&from=${Y}-01&to=${Y}-12&mode=after_adjustments`);
    const led = await get(`/api/books/ledger?account_id=${id}&from=${FROM}&to=${TO}&mode=after_adjustments`);
    assert.equal(s.rows.length, 12);
    assert.equal(s.rows[0].label, `يناير ${Y}`);
    assert.equal(signed(s.rows[0].opening, s.rows[0].opening_side), signed(led.opening, led.opening_side));
    assert.equal(signed(s.rows[11].closing, s.rows[11].closing_side), signed(led.closing, led.closing_side));
    assert.equal(s.closing, led.closing); assert.equal(s.total_debit, led.total_debit); assert.equal(s.total_credit, led.total_credit);
    assert.equal(s.lines, undefined, 'the summary does not ship the lines');
    for (let i = 0; i < 12; i++) {
      const r = s.rows[i];
      assert.equal(signed(r.closing, r.closing_side), signed(r.opening, r.opening_side) + h(r.debit) - h(r.credit), `${r.month} closes`);
      assert.equal(signed(r.net, r.net_side), h(r.debit) - h(r.credit));
      if (i) assert.equal(`${r.opening}|${r.opening_side}`, `${s.rows[i - 1].closing}|${s.rows[i - 1].closing_side}`);
    }
    assert.equal(s.rows.reduce((a: number, r: any) => a + h(r.debit), 0), h(led.total_debit));
    await get(`/api/books/account-summary?account_id=${id}&from=${Y}-05&to=${Y}-02`, 400);
    await get(`/api/books/account-summary?account_id=${id}&from=${Y}-13&to=${Y}-12`, 400);
  });
});

describe('دفتر القيود', () => {
  test('lines attach to each entry and balance; origin filter and number sort', async () => {
    const pg = await get(`/api/entries?from=${FROM}&to=${TO}&lines=1&page=1&page_size=10`);
    assert.ok(pg.rows.length > 0);
    for (const e of pg.rows) {
      assert.ok(e.lines.length >= 2, `entry ${e.number} has lines`);
      assert.equal(e.lines.reduce((a: number, l: any) => a + h(l.debit), 0), h(e.total));
      assert.equal(h(e.total_credit), h(e.total), `entry ${e.number} balances`);
    }
    const plain = await get(`/api/entries?from=${FROM}&to=${TO}&page=1&page_size=10`);
    assert.equal(plain.rows[0].lines, undefined, 'without lines=1 the list is unchanged');
    const byNo = await get(`/api/entries?from=${FROM}&to=${TO}&sort=number`);
    for (let i = 1; i < byNo.length; i++) assert.ok(byNo[i - 1].number > byNo[i].number);
    const origins = [...new Set(byNo.map((e: any) => e.origin))] as string[];
    for (const o of origins) {
      const f = await get(`/api/entries?from=${FROM}&to=${TO}&origin=${o}`);
      assert.ok(f.length > 0 && f.every((e: any) => e.origin === o));
    }
  });
});

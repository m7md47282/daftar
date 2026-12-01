// Bounded journey through the existing Angular screens; no new screen and no external AI.
// run-acceptance.py --script browser-compat.ts, after the web build.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { setup, teardown, newCompany, T, inspect, lookup, B, S, buildApp, record } from '../tests/audit-helpers.ts';

const root = process.env.DAFTAR_SOURCE_ROOT!, out = process.env.DAFTAR_EVIDENCE_ROOT!, runId = process.env.AUDIT_RUN_ID!;
const require = createRequire(join(root, 'server/package.json'));
const puppeteer = require('puppeteer-core');
const webRoot = join(root, 'web/dist/web/browser');
if (!existsSync(join(webRoot, 'index.html'))) throw new Error('Build the delivered web source before the declared browser journey');
const observations: any[] = [], responses: any[] = [], pageErrors: string[] = [], externalBlocked = new Set<string>();
let phase = 'initialization';
let app: any, server: http.Server | undefined, browser: any;
const financialPath = /\/api\/(books\/(ledger|trial-balance)|statements\/(income_statement|balance_sheet|equity_changes))$/;
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const save = () => {
  mkdirSync(join(out, 'results'), { recursive: true });
  writeFileSync(join(out, 'results', `browser-compatibility-${runId}.json`), JSON.stringify({ run_id: runId,
    chromium: browser?.version ? 'see environment observation' : null, observations, financial_api_responses: responses,
    page_errors: pageErrors, external_hosts_blocked: [...externalBlocked],
    scope: 'existing login/chart/draft/same-draft posting/ledger/TB/income/position/equity screens, bounded values; no cash-flow screen exists',
    credentials: 'ephemeral, only memory; no cookies, passwords, tokens or login DOM persisted' }, null, 2) + '\n');
};
const check = (id: string, expected: any, actual: any) => {
  let matches = true; try { assert.deepEqual(actual, expected); } catch { matches = false; }
  const observation = { id, expected, actual, matches }; observations.push(observation); record(id, 'actual browser and same-scope API compatibility', observation); save(); assert.deepEqual(actual, expected, id);
};
try {
  await setup('existing browser compatibility journey');
  const c = await newCompany({ code: 'BROWSER' });
  const cash = await lookup(c, '110101'), sales = await lookup(c, '410101');
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const apiAddress = app.server.address();
  const apiOrigin = `http://127.0.0.1:${apiAddress.port}`;
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) if (value && !['host', 'connection', 'content-length'].includes(key)) headers[key] = Array.isArray(value) ? value.join(',') : value;
        const body = Buffer.concat(chunks);
        const response = await fetch(apiOrigin + url.pathname + url.search, { method: req.method, headers,
          ...(body.length ? { body } : {}), redirect: 'manual' });
        res.statusCode = response.status;
        for (const [key, value] of response.headers) if (!['transfer-encoding', 'content-encoding', 'content-length', 'set-cookie'].includes(key)) res.setHeader(key, value);
        const cookies = response.headers.getSetCookie(); if (cookies.length) res.setHeader('set-cookie', cookies);
        res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      const target = resolve(webRoot, '.' + decodeURIComponent(url.pathname));
      if (target !== webRoot && !target.startsWith(webRoot + '/')) { res.writeHead(403); res.end(); return; }
      const file = existsSync(target) && extname(target) ? target : join(webRoot, 'index.html');
      res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream'); res.end(readFileSync(file));
    } catch { res.writeHead(500); res.end('Local test proxy error'); }
  });
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const webAddress = server.address() as any;
  const webOrigin = `http://127.0.0.1:${webAddress.port}`;
  const noSandbox = process.env.DAFTAR_BROWSER_NO_SANDBOX === '1';
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/chromium', headless: true,
    args: ['--disable-dev-shm-usage', ...(noSandbox ? ['--no-sandbox'] : [])] });
  observations.push({ id: 'UI-ENV', actual: { chromium: await browser.version(), web_origin: webOrigin,
    api_origin: apiOrigin, browser_sandbox_disabled_for_cloud: noSandbox, database_role: process.env.PG_APP_USER },
    limits: 'loopback-only synthetic account; requests to every external host aborted, including fonts; no product security guard changed' });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 960 });
  page.setDefaultTimeout(10000);
  await page.setRequestInterception(true);
  page.on('request', (request: any) => {
    const url = new URL(request.url());
    if (url.origin === webOrigin || url.origin === apiOrigin || url.protocol === 'data:') request.continue();
    else { externalBlocked.add(url.hostname); request.abort(); }
  });
  page.on('pageerror', (error: Error) => { pageErrors.push(error.message); });
  page.on('response', async (response: any) => {
    const url = new URL(response.url());
    if (financialPath.test(url.pathname) && response.status() === 200) {
      try { responses.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), payload: await response.json() }); } catch {}
    }
  });
  const button = async (selector: string, text: string) => {
    await page.waitForFunction((selector: string, text: string) => {
      const node = [...document.querySelectorAll<HTMLElement>(selector)].find(x => x.offsetParent !== null && x.textContent?.trim().startsWith(text));
      return !!node && !node.hasAttribute('disabled');
    }, {}, selector, text);
    const clicked = await page.evaluate((selector: string, text: string) => {
      const node = [...document.querySelectorAll<HTMLElement>(selector)].find(x => x.offsetParent !== null && x.textContent?.trim().startsWith(text));
      if (!node) return false; node.click(); return true;
    }, selector, text); assert.equal(clicked, true, `Visible button: ${text}`);
  };
  const open = async (menu: string, item: string, tag: string) => {
    await button('.mb > button', menu); await button('.dd .it', item); await page.waitForSelector('.pane.on ' + tag);
  };
  const fill = async (selector: string, value: string, index = 0, event = 'input') => {
    await page.evaluate((selector: string, value: string, index: number, event: string) => {
      const node = [...document.querySelectorAll<HTMLInputElement>(selector)].filter(x => x.offsetParent !== null)[index];
      if (!node) throw new Error('Missing field: ' + selector); node.value = value; node.dispatchEvent(new Event(event, { bubbles: true }));
    }, selector, value, index, event);
  };
  const pick = async (selector: string, code: string, index = 0) => {
    const inputs = await page.$$(selector); const input = inputs[index]; assert.ok(input);
    await input.click(); await input.type(code);
    await page.waitForFunction((selector: string, code: string, index: number) => {
      const input = document.querySelectorAll(selector)[index]; return input?.closest('.picker')?.querySelector('.list')?.textContent?.includes(code);
    }, {}, selector, code, index);
    await input.press('Enter');
    await page.waitForFunction((selector: string, code: string, index: number) => (document.querySelectorAll<HTMLInputElement>(selector)[index]?.value ?? '').startsWith(code + ' - '), {}, selector, code, index);
  };
  const domText = async (tag: string) => page.$eval('.pane.on ' + tag, (el: HTMLElement) => el.innerText);
  const responseFor = (path: string) => [...responses].reverse().find(x => x.path === path)?.payload;
  phase = 'login'; await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('app-login form input[type=password]');
  await fill('app-login form input', c.username);
  await fill('app-login form input[type=password]', process.env.AUDIT_FIXTURE_PASSWORD!);
  await button('app-login button[type=submit]', 'دخول');
  await page.waitForSelector('.mb > button');
  check('UI-01', true, await page.evaluate(() => !document.querySelector('app-login') && document.body.innerText.includes('شركة اختبار وهمية BROWSER')));

  phase = 'chart'; await open('الملفات', 'دليل الحسابات', 'accounts-view');
  await page.waitForFunction(() => document.querySelector('accounts-view')?.textContent?.includes('110101'));
  check('UI-02', { cash: true, sales: true }, { cash: (await domText('accounts-view')).includes('110101'), sales: (await domText('accounts-view')).includes('410101') });

  phase = 'draft'; await open('السندات', 'سند قيد', 'journal-form');
  await page.waitForSelector('journal-form account-picker input');
  await fill('journal-form .head .col:first-child .f:nth-child(2) input', 'رحلة توافق متصفح وهمية');
  await fill('journal-form input[type=date]', '2026-06-01');
  await pick('journal-form account-picker input', '110101', 0);
  await pick('journal-form account-picker input', '410101', 1);
  await fill('journal-form tbody tr:nth-child(1) td.amt:nth-child(3) input', '25.00');
  await fill('journal-form tbody tr:nth-child(2) td.amt:nth-child(4) input', '25.00');
  const draftResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/drafts' && r.request().method() === 'POST');
  await button('journal-form button', 'حفظ مسودة');
  const draftRes = await draftResponse; assert.equal(draftRes.status(), 200); const draft = await draftRes.json();
  const zero = await inspect(async t => (await t.query('select count(*)::int as n from journal_lines where company_id=$1', [c.companyId])).rows[0].n);
  check('UI-03', { draft_status: 'draft', financial_lines: 0 }, { draft_status: draft.status, financial_lines: zero });
  phase = 'post_same_draft';
  await page.waitForFunction((id: number) => document.querySelector<HTMLInputElement>('.pane.on journal-form .head input')?.value === 'مسودة ' + id, {}, draft.id);
  const postResponse = page.waitForResponse((r: any) => new URL(r.url()).pathname === `/api/drafts/${draft.id}/post` && r.request().method() === 'POST');
  await button('journal-form button', 'ترحيل');
  await page.waitForFunction(() => [...document.querySelectorAll('.overlay .dialog button')].some(x => x.textContent?.trim() === 'ترحيل'));
  await button('.overlay .dialog button', 'ترحيل');
  const postRes = await postResponse; assert.equal(postRes.status(), 200); const entry = await postRes.json();
  await page.waitForFunction(() => document.querySelector('journal-form .chip.ok')?.textContent?.includes('مرحّل'));
  const relation = await inspect(async t => (await t.query(`select d.entry_id as posted_entry_id, e.draft_id,
    (select count(*)::int from journal_entries where company_id=$2) as entries,
    (select count(*)::int from journal_lines where company_id=$2) as lines
    from drafts d join journal_entries e on e.id=d.entry_id where d.id=$1`, [draft.id, c.companyId])).rows[0]);
  check('UI-04', { posted_entry_id: entry.id, draft_id: draft.id, entries: 1, lines: 2 }, relation);
  check('UI-04-DOM', true, (await domText('journal-form')).includes('مرحّل'));

  phase = 'ledger'; await open('تقارير المحاسبة', 'دفتر الأستاذ العام', 'ledger-view');
  await pick('ledger-view account-picker input', '110101');
  await page.waitForFunction(() => document.querySelector('ledger-view .kpis')?.textContent?.includes('25.00'));
  const ledgerAPI = responseFor('/api/books/ledger');
  assert.ok(ledgerAPI);
  check('UI-05', { closing: '25.00', line_id: entry.lines[0].id, line_no: 1, entry_id: entry.id },
    { closing: ledgerAPI.closing, line_id: ledgerAPI.lines[0].line_id, line_no: ledgerAPI.lines[0].line_no, entry_id: ledgerAPI.lines[0].entry_id });
  check('UI-05-DOM', { amount: true, number: true }, { amount: (await domText('ledger-view')).includes('25.00'), number: (await domText('ledger-view')).includes(String(entry.number)) });
  phase = 'trial_balance'; await open('تقارير المحاسبة', 'ميزان مراجعة', 'tb-view');
  await page.waitForFunction(() => document.querySelector('tb-view tfoot')?.textContent?.includes('25.00'));
  const tbAPI = responseFor('/api/books/trial-balance'); assert.ok(tbAPI);
  check('UI-06', { debit: '25.00', credit: '25.00', cash: '25.00', sales: '25.00' },
    { debit: tbAPI.totals.debit, credit: tbAPI.totals.credit,
      cash: tbAPI.rows.find((x: any) => x.account_id === cash).closing_debit,
      sales: tbAPI.rows.find((x: any) => x.account_id === sales).closing_credit });
  for (const [menu, type, expected, totalKey] of [
    ['حساب المتاجرة والأرباح والخسائر', 'income_statement', '25.00', 'net_result'],
    ['الميزانية العمومية', 'balance_sheet', '25.00', 'assets'],
    ['قائمة التغيرات في حقوق الملكية', 'equity_changes', '25.00', 'closing'],
  ]) {
    phase = type;
    await open('تقارير المحاسبة', menu, 'statement-view');
    await page.waitForFunction(() => document.querySelector('.pane.on statement-view .statement')?.textContent?.includes('25.00'));
    const payload = responseFor('/api/statements/' + type); assert.ok(payload);
    check(`UI-07-${type}`, expected, payload.current.totals[totalKey]);
    check(`UI-07-${type}-DOM`, true, (await domText('statement-view')).includes(expected));
    const oracle = await T(c, t => type === 'income_statement' ? S.incomeStatement(t, c, { from: payload.current.from, to: payload.current.to }) : type === 'balance_sheet' ? S.balanceSheet(t, c, { to: payload.current.to }) : S.equityChanges(t, c, { from: payload.current.from, to: payload.current.to }));
    check(`UI-07-${type}-API`, oracle.totals, payload.current.totals);
  }
  check('UI-08', [], pageErrors);
  console.log(JSON.stringify({ journey: 'complete', run_id: runId, existing_screens: 9, no_external_calls: true }));
} catch (error: any) {
  observations.push({ id: 'UI-HARNESS-ERROR', phase, error: String(error.message).replaceAll(process.env.AUDIT_FIXTURE_PASSWORD!, '[REDACTED]') }); save(); throw error;
} finally {
  save(); await browser?.close().catch(() => {});
  if (server) await new Promise<void>(r => server!.close(() => r()));
  await app?.close().catch(() => {}); await teardown();
}

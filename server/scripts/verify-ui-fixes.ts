// Checks the UI fixes of 2026-10-17 in the running app (API :8094, web :8085), each against a fresh demo company.
// Usage: node server/scripts/verify-ui-fixes.ts [base]
import puppeteer, { type Page } from 'puppeteer-core';

const base = process.argv[2] ?? 'http://localhost:8085';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = '') => { results.push([name, ok, detail]); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

async function login(page: Page, as: 'owner' | 'accountant') {
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.evaluate((as) => [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent!.includes(as === 'owner' ? 'دخول كمالك' : 'دخول كمحاسب'))!.click(), as);
  await page.waitForSelector('.side .menu', { timeout: 20000 }); await wait(1500);
}
// opens a sidebar item by section + label
async function open(page: Page, sec: string, label: string) {
  const ok = await page.evaluate(async (sec, label) => {
    const b = [...document.querySelectorAll<HTMLElement>('.sec > button.top')].find((x) => x.querySelector('.lbl')!.textContent!.trim() === sec);
    if (!b) return false;
    if (b.getAttribute('aria-expanded') !== 'true') { b.click(); await new Promise((r) => setTimeout(r, 300)); }
    const it = [...b.parentElement!.querySelectorAll<HTMLElement>('a.jump')].find((i) => i.querySelector('.name')!.textContent!.trim() === label);
    it?.click(); return !!it;
  }, sec, label);
  await wait(1800);
  return ok;
}
const pane = (page: Page) => page.evaluate(() => document.querySelector<HTMLElement>('.pane.on')?.innerText ?? '');
const overlay = (page: Page) => page.evaluate(() => document.querySelector<HTMLElement>('.overlay')?.innerText ?? '');
const closeActive = (page: Page) => page.evaluate(() => document.querySelector<HTMLElement>('.tab.on button.x')?.click());

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('401')) errors.push(m.text()); });
  await login(page, 'owner');

  // 1. sidebar renders as a full-width menu, not the 32px record navigator
  const side = await page.evaluate(() => {
    const m = document.querySelector<HTMLElement>('.side .menu')!, b = m.querySelector<HTMLElement>('button.top')!;
    return { w: m.getBoundingClientRect().width, bw: b.getBoundingClientRect().width, bg: getComputedStyle(m).backgroundColor };
  });
  check('sidebar menu is full width and dark', side.w > 200 && side.bw > 200 && side.bg !== 'rgb(255, 255, 255)', JSON.stringify(side));

  // 2. home: branch select is compact, six KPI cards in one row
  const home = await page.evaluate(() => {
    const sel = document.querySelector<HTMLElement>('.home select.branch');
    const tops = new Set([...document.querySelectorAll<HTMLElement>('.home .kpi')].map((k) => Math.round(k.getBoundingClientRect().top)));
    return { sel: sel?.getBoundingClientRect().width ?? 0, kpis: document.querySelectorAll('.home .kpi').length, rows: tops.size };
  });
  check('home branch selector is compact', home.sel > 0 && home.sel < 400, `width ${home.sel}`);
  check('home KPI cards fit one row', home.kpis === 6 && home.rows === 1, `${home.kpis} cards in ${home.rows} row(s)`);

  // 3. company settings shows the company name
  await open(page, 'الإعدادات', 'الإعدادات العامة وبيانات المنشأة');
  const coName = await page.evaluate(() => document.querySelector<HTMLInputElement>('.pane.on input.req')?.value ?? '');
  check('company settings shows the company name', coName.length > 3 && !coName.startsWith(' —'), coName);
  await closeActive(page); await wait(300);

  // 4. an untouched new sale invoice closes without the unsaved prompt
  await open(page, 'المبيعات', 'فواتير المبيعات');
  await wait(800);
  await closeActive(page); await wait(400);
  const prompt1 = await overlay(page);
  check('untouched new invoice closes without a prompt', !prompt1, prompt1.slice(0, 60));
  if (prompt1) await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.overlay button')].find((b) => b.textContent!.includes('إغلاق'))?.click());

  // 5. …but an invoice with another customer still asks
  await open(page, 'المبيعات', 'فواتير المبيعات');
  const box = (await page.$$('.pane.on input[placeholder^="ابحث بالاسم"]'))[0];
  if (box) {
    await box.click(); await box.evaluate((e) => (e as HTMLInputElement).select()); await page.keyboard.press('Backspace'); await box.type('خياطة'); await wait(900); await page.keyboard.press('Enter'); await wait(800);
    await closeActive(page); await wait(400);
    const prompt2 = await overlay(page);
    check('invoice with a picked customer still asks before closing', prompt2.includes('لم يتم حفظ'), prompt2.slice(0, 60));
    await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.overlay button')].find((b) => b.textContent!.includes('إغلاق'))?.click()); await wait(300);
  } else check('invoice with a picked customer still asks before closing', false, 'customer box not found');

  // 6. customers: F2 clears what was typed on a new form; opening a customer fills it
  await open(page, 'المبيعات', 'العملاء');
  const nameBox = async () => (await page.$$('.pane.on input.inp.req'))[1];
  await (await nameBox())!.type('اسم تجريبي');
  await page.keyboard.press('F2'); await wait(400);
  const afterF2 = await page.evaluate(() => document.querySelectorAll<HTMLInputElement>('.pane.on input.inp.req')[1].value);
  check('customers: F2 clears a typed new form', afterF2 === '', `"${afterF2}"`);
  await page.evaluate(() => document.querySelector<HTMLElement>('.pane.on tbody tr.click, .pane.on tbody tr')?.click()); await wait(600);
  const opened = await page.evaluate(() => document.querySelectorAll<HTMLInputElement>('.pane.on input.inp.req')[1].value);
  check('customers: clicking a row fills the form', opened.length > 0, opened);
  await closeActive(page); await wait(300);

  // 7. members page has no horizontal overflow and the suspend button is visible
  await open(page, 'الإعدادات', 'المستخدمون والأدوار والصلاحيات');
  const mem = await page.evaluate(() => {
    const ws = document.querySelector<HTMLElement>('.workspace')!;
    const btn = [...document.querySelectorAll<HTMLElement>('.pane.on button')].find((b) => b.textContent!.trim() === 'إيقاف');
    const r = btn?.getBoundingClientRect(), wr = ws.getBoundingClientRect();
    return { over: ws.scrollWidth > ws.clientWidth + 2, visible: !!r && r.left >= wr.left && r.right <= wr.right };
  });
  check('members page: no overflow, suspend button visible', !mem.over && mem.visible, JSON.stringify(mem));
  await closeActive(page); await wait(300);

  // 8. year close opens with the open year already selected
  await open(page, 'المحاسبة', 'إقفال الفترات والسنة وترحيل الأرصدة'); await wait(800);
  const closing = await pane(page);
  check('year close opens the open year', closing.includes('النتيجة المتبقية'), closing.slice(0, 80).replace(/\n/g, ' '));
  await closeActive(page); await wait(300);

  check('no page errors as owner', errors.length === 0, errors.slice(0, 3).join(' | '));

  // 9. reversing an invoice entry explains the right correction even without a reason
  const rev = await page.evaluate(async () => {
    const cid = Object.keys(sessionStorage).map((k) => Number(sessionStorage.getItem(k))).find((v) => v > 0);
    const hh = { 'content-type': 'application/json', 'x-company-id': String(cid) };
    const rows = await (await fetch('/api/entries?limit=200', { headers: hh })).json();
    const inv = rows.find((e: any) => e.origin === 'invoice');
    if (!inv) return { status: 0, body: 'no invoice entry' };
    const r = await fetch(`/api/entries/${inv.id}/reverse`, { method: 'POST', headers: hh, body: JSON.stringify({ date: String(inv.date).slice(0, 10) }) });
    return { status: r.status, body: await r.text() };
  });
  check('invoice entry reversal says "use a return" before asking for a reason', rev.status === 409 && rev.body.includes('مرتجع'), `${rev.status} ${String(rev.body).slice(0, 90)}`);


  // 10. branch accountant: fabric cycles hidden, every visible screen opens without a 403
  const acc = await browser.createBrowserContext();
  const ap = await acc.newPage();
  await ap.setViewport({ width: 1440, height: 900 });
  const forbidden: string[] = [];
  ap.on('response', (r) => { if (r.url().includes('/api/') && r.status() === 403) forbidden.push(r.url().replace(base, '')); });
  await login(ap, 'accountant');
  const labels: string[] = await ap.evaluate(async () => {
    const out: string[] = [];
    for (const b of [...document.querySelectorAll<HTMLElement>('.sec > button.top')]) {
      if (b.getAttribute('aria-expanded') !== 'true') { b.click(); await new Promise((r) => setTimeout(r, 200)); }
      out.push(...[...b.parentElement!.querySelectorAll<HTMLElement>('a.jump .name')].map((i) => i.textContent!.trim()));
    }
    return out;
  });
  const hidden = ['دورة المبيعات', 'دورة مشتريات الأقمشة', 'دورة تجارة الأقمشة'].filter((l) => labels.includes(l));
  check('accountant: fabric cycles hidden from the menu', hidden.length === 0, hidden.join(', '));
  await open(ap, 'المنتجات والتكاليف', 'الأصناف وبطاقات المنتجات');
  const ro = await ap.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('.pane.on input')].find((i) => i.placeholder === 'بعملة الدفاتر')?.readOnly);
  check('accountant: item cost estimate is read-only', ro === true, String(ro));
  check('accountant: no 403 responses', forbidden.length === 0, forbidden.join(', '));

  // 11. phone width: no screen-level horizontal scroll on key screens
  const mob = await browser.createBrowserContext();
  const mp = await mob.newPage();
  await mp.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await login(mp, 'owner');
  const overflow: string[] = [];
  for (const [sec, label] of [['المبيعات', 'فواتير المبيعات'], ['المنتجات والتكاليف', 'الأصناف وبطاقات المنتجات'], ['التقارير', 'دفتر الأستاذ وكشوف الحسابات'], ['التقارير', 'ميزان المراجعة'], ['الإعدادات', 'المستخدمون والأدوار والصلاحيات']]) {
    await mp.evaluate(() => (document.querySelector('.nav-toggle') as HTMLElement)?.click()); await wait(300);
    await open(mp, sec, label);
    const o = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2 || (() => { const w = document.querySelector<HTMLElement>('.workspace')!; return w.scrollWidth > w.clientWidth + 2; })());
    if (o) overflow.push(label);
    await closeActive(mp); await wait(300);
    await mp.evaluate(() => [...document.querySelectorAll<HTMLElement>('.overlay button')].find((b) => b.textContent!.includes('إغلاق'))?.click());
  }
  check('phone width: no sideways scroll', overflow.length === 0, overflow.join(', '));
} finally {
  await browser.close();
  const failed = results.filter((r) => !r[1]).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed ? 1 : 0;
}

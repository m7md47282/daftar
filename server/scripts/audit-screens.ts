// Opens every sidebar screen as a demo user, screenshots it and reports console errors and failed API calls.
// Usage: API and web running locally, then: node server/scripts/audit-screens.ts <outDir> [owner|accountant] [width] [base]
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const out = process.argv[2] ?? 'audit';
const as = process.argv[3] ?? 'owner';
const width = Number(process.argv[4] ?? 1440);
const base = process.argv[5] ?? 'http://localhost:8085';
mkdirSync(out, { recursive: true });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const report: any[] = [];
let current = 'login';
const issues: Record<string, string[]> = {};
const note = (s: string) => (issues[current] ??= []).push(s);
try {
  const page = await browser.newPage();
  await page.setViewport({ width, height: 900 });
  page.on('console', (m) => { if (m.type() === 'error') note('console: ' + m.text().slice(0, 300)); });
  page.on('pageerror', (e) => note('pageerror: ' + String(e).slice(0, 300)));
  page.on('response', async (r) => { if (r.url().includes('/api/') && r.status() >= 400) note(`http ${r.status()} ${r.request().method()} ${r.url().replace(base, '')} ${(await r.text().catch(() => '')).slice(0, 200)}`); });
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.screenshot({ path: `${out}/00-login.png` });
  await page.evaluate((as) => [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent!.includes(as === 'owner' ? 'دخول كمالك' : 'دخول كمحاسب'))!.click(), as);
  // the demo may be built on the spot when the pool is empty (about 40 s with the purchasing engine)
  await wait(45000);
  current = 'home';
  await page.screenshot({ path: `${out}/01-home.png` });
  const sections: string[] = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.sec > button.top .lbl')].map((b) => b.textContent!.trim()));
  let n = 2;
  for (const sec of sections) {
    const items: { label: string; soon: boolean }[] = await page.evaluate(async (sec) => {
      if (window.innerWidth <= 860) { (document.querySelector('.nav-toggle') as HTMLElement)?.click(); await new Promise((r) => setTimeout(r, 300)); }
      const b = [...document.querySelectorAll<HTMLElement>('.sec > button.top')].find((x) => x.querySelector('.lbl')!.textContent!.trim() === sec)!;
      if (b.getAttribute('aria-expanded') !== 'true') b.click();
      await new Promise((r) => setTimeout(r, 300));
      return [...b.parentElement!.querySelectorAll<HTMLElement>('.item a.jump')].map((i) => ({ label: i.querySelector('span.name')!.textContent!.trim(), soon: !!i.parentElement!.querySelector('small') && i.parentElement!.querySelector('small')!.textContent!.includes('قريب') }));
    }, sec);
    for (const it of items) {
      if (it.soon) { report.push({ sec, item: it.label, soon: true }); continue; }
      current = `${sec} › ${it.label}`;
      await page.evaluate(async (sec, label) => {
        for (const x of [...document.querySelectorAll<HTMLElement>('.tab .tx')]) {
          x.click(); await new Promise((r) => setTimeout(r, 150));
          const ok = [...document.querySelectorAll<HTMLElement>('.overlay button')].find((b) => b.textContent!.includes('إغلاق'));
          if (ok) { (window as any).__dirty = ((window as any).__dirty ?? 0) + 1; ok.click(); await new Promise((r) => setTimeout(r, 150)); }
        }
        if (window.innerWidth <= 860) { (document.querySelector('.nav-toggle') as HTMLElement)?.click(); await new Promise((r) => setTimeout(r, 300)); }
        const b = [...document.querySelectorAll<HTMLElement>('.sec > button.top')].find((x) => x.querySelector('.lbl')!.textContent!.trim() === sec)!;
        if (b.getAttribute('aria-expanded') !== 'true') { b.click(); await new Promise((r) => setTimeout(r, 300)); }
        [...b.parentElement!.querySelectorAll<HTMLElement>('.item a.jump')].find((i) => i.querySelector('span.name')!.textContent!.trim() === label)!.click();
      }, sec, it.label);
      await wait(2200);
      const info = await page.evaluate(() => {
        const pane = document.querySelector<HTMLElement>('.pane.on') ?? document.querySelector<HTMLElement>('.workspace');
        const ws = document.querySelector<HTMLElement>('.workspace')!;
        return {
          text: (pane?.innerText ?? '').length,
          banners: [...(pane?.querySelectorAll<HTMLElement>('.banner.bad, .banner.warn') ?? [])].map((b) => b.innerText.slice(0, 160)),
          dirtyPrompts: (window as any).__dirty ?? 0,
          hscroll: ws.scrollWidth > ws.clientWidth + 2 || document.documentElement.scrollWidth > window.innerWidth + 2,
          toasts: [...document.querySelectorAll<HTMLElement>('.toast.bad')].map((t) => t.innerText),
        };
      });
      const file = `${String(n++).padStart(2, '0')}-${it.label.replace(/[\s/]+/g, '_')}.png`;
      await page.screenshot({ path: `${out}/${file}` });
      // Every screen has its own address: a refresh must land on the same screen, not on the home page.
      const tabTitle = () => page.evaluate(() => document.querySelector<HTMLElement>('.tab.on')?.innerText.trim() ?? '');
      const url = page.url(); const before = await tabTitle();
      await page.reload({ waitUntil: 'load' }); await wait(2500);
      const after = await tabTitle();
      const refresh = page.url() === url && after === before ? 'ok' : `lost: ${url} "${before}" → ${page.url()} "${after}"`;
      if (refresh !== 'ok') note('refresh ' + refresh);
      report.push({ sec, item: it.label, file, url: url.replace(base, ''), refresh, ...info, issues: issues[current] ?? [] });
    }
  }
} finally {
  await browser.close();
  writeFileSync(`${out}/report.json`, JSON.stringify({ report, issues }, null, 1));
  for (const r of report) if (!r.soon && (r.issues.length || r.banners.length || r.toasts.length || r.hscroll || r.text < 40)) console.log(JSON.stringify(r));
  for (const k of ['login', 'home']) if (issues[k]) console.log(k, issues[k]);
  console.log('soon:', report.filter((r) => r.soon).map((r) => r.item).join(' | '));
}

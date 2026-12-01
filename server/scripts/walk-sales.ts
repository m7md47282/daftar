// Opens the sales detail and new-document screens as the demo owner and reports console errors, failed API calls and
// whether each address survives a reload. Usage: node server/scripts/walk-sales.ts <outDir> [base]
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';
const out = process.argv[2] ?? 'walk';
const base = process.argv[3] ?? 'http://localhost:8085';
mkdirSync(out, { recursive: true });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const issues: Record<string, string[]> = {};
let current = 'login';
const note = (s: string) => (issues[current] ??= []).push(s);
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('console', (m) => { if (m.type() === 'error') note('console: ' + m.text().slice(0, 300)); });
  page.on('pageerror', (e) => note('pageerror: ' + String(e).slice(0, 300)));
  page.on('response', async (r) => { if (r.url().includes('/api/') && r.status() >= 400) note(`http ${r.status()} ${r.request().method()} ${r.url().replace(base, '')} ${(await r.text().catch(() => '')).slice(0, 200)}`); });
  await page.goto(base, { waitUntil: 'networkidle0' });
  await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent!.includes('دخول كمالك'))!.click());
  await wait(45000);
  const urls = ['/sales/customers/new', '/sales/price-lists/new', '/sales/quotes/new', '/sales/orders/new', '/sales/reservations/new', '/sales/invoices/new',
    '/sales/returns/new', '/sales/notes/new', '/sales/receipts/new', '/sales/reps/new', '/settings-sales', '/sales/approvals', '/sales-payment-allocation?party=1'];
  const report: any[] = [];
  for (const u of urls) {
    current = u;
    await page.goto(base + u, { waitUntil: 'networkidle0' });
    await wait(1500);
    const h1 = await page.evaluate(() => document.querySelector('.win h1')?.textContent?.trim() ?? null);
    await page.screenshot({ path: `${out}/${u.replace(/[/?=]/g, '_')}.png` });
    await page.reload({ waitUntil: 'networkidle0' });
    await wait(1200);
    const again = await page.evaluate(() => document.querySelector('.win h1')?.textContent?.trim() ?? null);
    report.push({ url: u, h1, refresh: h1 && h1 === again ? 'ok' : `changed: ${again}`, issues: issues[u] ?? [] });
  }
  writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2));
  for (const r of report) console.log(JSON.stringify(r));
} finally { await browser.close(); }

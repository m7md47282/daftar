// Build the Arabic user manual PDF from docs/manual/*.md (README chapter order).
// Usage: node server/scripts/build-user-manual-pdf.ts
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const MANUAL_DIR = fileURLToPath(new URL('../../docs/manual', import.meta.url));
const OUT = join(MANUAL_DIR, 'daftar-user-manual.pdf');

const ORDER = [
  '00-map-of-screens.md',
  '01-getting-started.md',
  '02-files.md',
  '03-invoices.md',
  '04-vouchers.md',
  '05-reports.md',
  '06-settings.md',
  '07-ai-assistant.md',
  '08-accounting-rules.md',
  '09-errors.md',
  '10-coming-soon.md',
  '11-core-accounting.md',
  '12-user-journeys.md',
];

function stripFrontmatter(s: string) {
  if (!s.startsWith('---')) return s;
  const end = s.indexOf('\n---', 3);
  return end >= 0 ? s.slice(end + 4).trimStart() : s;
}

// The page is rendered from about:blank, so local screenshots are embedded as data URIs.
function inlineImages(md: string) {
  return md.replace(/\]\((screens\/[^)\s]+\.png)\)/g, (all, rel: string) => {
    const path = join(MANUAL_DIR, rel);
    return existsSync(path) ? `](data:image/png;base64,${readFileSync(path).toString('base64')})` : all;
  });
}

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const chrome =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const chapters = ORDER.map((file) => ({
  file,
  md: inlineImages(stripFrontmatter(readFileSync(join(MANUAL_DIR, file), 'utf8'))),
}));

const css = `
@import url('https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;700&display=swap');
*{box-sizing:border-box}
body{font-family:'IBM Plex Sans Arabic','Geeza Pro','Noto Naskh Arabic',Arial,sans-serif;direction:rtl;color:#1d2433;font-size:11.5px;line-height:1.65;margin:0;padding:0 0 24px}
.cover{min-height:90vh;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:48px 24px;page-break-after:always}
.cover h1{font-size:28px;margin:0 0 12px}
.cover p{color:#4a5468;font-size:13px;max-width:420px;margin:8px 0}
.cover .meta{margin-top:32px;font-size:11px;color:#6b7280}
.chapter{padding:0 4px;page-break-before:always}
.chapter:first-of-type{page-break-before:auto}
h1{font-size:20px;margin:0 0 14px;padding-bottom:8px;border-bottom:2px solid #1d2433}
h2{font-size:15px;margin:22px 0 10px;color:#1d2433}
h3{font-size:13px;margin:16px 0 8px}
p{margin:8px 0}
ul,ol{margin:8px 0;padding-right:22px}
li{margin:4px 0}
img{max-width:100%;height:auto;border:1px solid #d5dae3;border-radius:4px;margin:8px 0;page-break-inside:avoid}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:10.5px}
th{background:#1d2433;color:#fff;font-weight:500;padding:7px 6px;text-align:right}
td{padding:6px;border-bottom:1px solid #e3e6ec;vertical-align:top}
tr:nth-child(even) td{background:#f8f9fb}
code{font-family:ui-monospace,Menlo,monospace;font-size:10px;background:#f4f5f7;padding:1px 4px;border-radius:3px}
pre{background:#f4f5f7;padding:10px 12px;border-radius:4px;overflow-x:auto;font-size:10px;line-height:1.5}
pre code{background:none;padding:0}
a{color:#1d4ed8;text-decoration:none}
blockquote{margin:12px 0;padding:8px 12px;border-right:3px solid #f59e0b;background:#fffbeb;color:#4a5468}
.mermaid{margin:16px auto;max-width:100%;font-size:11px}
hr{border:0;border-top:1px solid #e3e6ec;margin:20px 0}
`;

const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<style>${css}</style>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;700&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/marked@12/marked.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js"></script>
</head>
<body>
<section class="cover">
  <h1>دليل المستخدم — دفتر</h1>
  <p>دليل غير تقني للتجار والمحاسبين: الشاشات، القوائم، رحلات العمل، وقواعد التصحيح في النظام.</p>
  <p class="meta">يُولَّد تلقائياً من ملفات docs/manual — ${new Date().toISOString().slice(0, 10)}</p>
</section>
<div id="content"></div>
<script>
const chapters = ${JSON.stringify(chapters)};
marked.setOptions({ gfm: true, breaks: false });
const root = document.getElementById('content');
for (const ch of chapters) {
  const art = document.createElement('article');
  art.className = 'chapter';
  art.dataset.file = ch.file;
  art.innerHTML = marked.parse(ch.md);
  root.appendChild(art);
}
document.querySelectorAll('pre code.language-mermaid').forEach((code) => {
  const pre = code.parentElement;
  if (!pre) return;
  const d = document.createElement('div');
  d.className = 'mermaid';
  d.textContent = code.textContent || '';
  pre.replaceWith(d);
});
mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'loose', fontFamily: "'IBM Plex Sans Arabic', sans-serif" });
</script>
</body>
</html>`;

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--font-render-hinting=none'],
});
try {
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'load', timeout: 120_000 });
  await page.evaluate(async () => {
    const m = (window as any).mermaid;
    if (m?.run) await m.run({ querySelector: '.mermaid' });
  });
  await Promise.race([
    page.evaluate(() => document.fonts.ready),
    new Promise((r) => setTimeout(r, 8_000)),
  ]);
  const pdf = await page.pdf({
    format: 'A4',
    printBackground: true,
    margin: { top: '14mm', bottom: '16mm', left: '12mm', right: '12mm' },
  });
  writeFileSync(OUT, pdf);
  console.log('wrote', OUT, `(${pdf.length} bytes)`);
} finally {
  await browser.close();
}

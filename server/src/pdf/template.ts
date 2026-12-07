import { fail } from '../core/errors.ts';

// The printed tax document is inserted where {{document}} stands. The other slots are the company's own marks.
export const DEFAULT_SHELL = `<header class="brand">
  <div class="brand-row">{{logo}}<div class="brand-copy">{{header}}</div></div>
</header>
{{document}}
<footer class="brand">
  <div class="brand-sign">{{signature}}</div>
  <div class="brand-foot">{{footer}}</div>
</footer>`;

export type InvoiceBrand = {
  html: string;
  logo?: string | null;
  signature?: string | null;
  header_html?: string | null;
  footer_html?: string | null;
};

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const DATA_IMG = /^data:image\/(png|jpe?g|webp);base64,[a-z0-9+/=]+$/i;
const MAX_IMG = 180_000;

const stripComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '');

// A slot that sits inside an unclosed tag can be hidden with that tag. Both sides of {{document}} must stand alone.
function assertBalanced(fragment: string) {
  const stack: string[] = [];
  const re = /<\/?([a-zA-Z][\w:-]*)(\s[^<>]*)?\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fragment))) {
    const name = m[1].toLowerCase();
    if (m[0].startsWith('</')) {
      if (stack.at(-1) !== name) fail('وسوم القالب غير متوازنة حول نص الفاتورة. لا تضع {{document}} داخل وسم لم يُغلق.');
      stack.pop();
    } else if (!m[0].endsWith('/>') && !VOID.has(name)) stack.push(name);
  }
  if (stack.length) fail('وسوم القالب غير متوازنة حول نص الفاتورة. لا تضع {{document}} داخل وسم لم يُغلق.');
}

export function sanitizeFragment(html: string): string {
  let s = stripComments(String(html ?? ''));
  s = s.replace(/<\s*(script|iframe|object|embed|link|meta|base|form|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  s = s.replace(/<\s*(script|iframe|object|embed|link|meta|base|form|style)\b[^>]*\/?>/gi, '');
  s = s.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(href|src)\s*=\s*(['"])\s*javascript:[^'"]*\2/gi, '$1=$2$2');
  s = s.replace(/\sstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (_m, q, body) => {
    const cleaned = String(body)
      .replace(/url\s*\([^)]*\)/gi, '')
      .replace(/display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0|font-size\s*:\s*0/gi, '');
    return cleaned.trim() ? ` style=${q}${cleaned}${q}` : '';
  });
  s = s.replace(/<img\b[^>]*>/gi, (tag) => (/src\s*=\s*['"]data:image\/(png|jpe?g|webp);base64,/i.test(tag) ? tag : ''));
  return s;
}

export function checkedShell(raw: string): string {
  const html = stripComments(String(raw ?? '')).trim();
  if (!html.includes('{{document}}')) fail('القالب يجب أن يحتوي على {{document}}، وهو نص الفاتورة الذي يكتبه النظام.');
  if (html.split('{{document}}').length !== 2) fail('ضع {{document}} مرة واحدة فقط.');
  const clean = sanitizeFragment(html);
  if (clean.split('{{document}}').length !== 2) fail('تعذّر الإبقاء على {{document}} بعد تنظيف القالب.');
  const [before, after] = clean.split('{{document}}');
  assertBalanced(before);
  assertBalanced(after);
  return clean;
}

export function cleanImage(data: unknown, label: string): string | null {
  if (data == null || data === '') return null;
  const s = String(data).replace(/\s/g, '');
  if (s.length > MAX_IMG) fail(`${label} أكبر من الحد المسموح (حوالي 120 كيلوبايت).`);
  if (!DATA_IMG.test(s)) fail(`${label} يجب أن تكون صورة PNG أو JPEG أو WebP.`);
  return s;
}

export function readBrand(input: Partial<InvoiceBrand> | null | undefined): InvoiceBrand {
  const header = String(input?.header_html ?? '');
  const footer = String(input?.footer_html ?? '');
  if (header.length > 12_000 || footer.length > 12_000) fail('الترويسة أو التذييل أطول من الحد.');
  const html = String(input?.html ?? '').trim();
  if (html.length > 40_000) fail('قالب HTML أطول من الحد.');
  return {
    html: checkedShell(html || DEFAULT_SHELL),
    header_html: sanitizeFragment(header),
    footer_html: sanitizeFragment(footer),
    logo: cleanImage(input?.logo, 'الشعار'),
    signature: cleanImage(input?.signature, 'التوقيع'),
  };
}

function imageTag(data: string | null | undefined, alt: string, cls: string) {
  if (!data) return '';
  return `<img class="${cls}" alt="${alt}" src="${data}">`;
}

// The locked document is a sibling of the template's markup, never a child of an unclosed tag.
export function applyBrand(template: InvoiceBrand, document: string, footerFallback: string) {
  const shell = checkedShell(template.html);
  const [before, after] = shell.split('{{document}}');
  const footer = String(template.footer_html ?? '').trim() ? sanitizeFragment(template.footer_html!) : footerFallback;
  return `${before}<div class="zatca-lock">${document}</div>${after}`
    .replaceAll('{{logo}}', imageTag(template.logo, 'شعار المنشأة', 'logo'))
    .replaceAll('{{header}}', sanitizeFragment(template.header_html ?? ''))
    .replaceAll('{{footer}}', footer)
    .replaceAll('{{signature}}', imageTag(template.signature, 'التوقيع', 'sign-img'));
}

import { fail } from './errors.ts';

// ---------------------------------------------------------------- accounting core: exact money
// The core never uses floating point. Amounts are BigInt halalas internally and decimal strings
// ("1234.56") on the wire and in Postgres numeric(20,2).

export const LINE_MAX = 999999999999999999n; // 9,999,999,999,999,999.99 SAR in halalas (§15.1)
const SAFE_HALALAS = BigInt(Number.MAX_SAFE_INTEGER);
// At 2^46 SAR the Number spacing reaches 0.015625, larger than one halala.
// Stay below that boundary so distinct two-decimal amounts cannot collapse to one Number.
export const NUMBER_AMOUNT_MAX = (1n << 46n) * 100n - 1n;

const AR = '٠١٢٣٤٥٦٧٨٩', FA = '۰۱۲۳۴۵۶۷۸۹';

// Parses what a person types. Accepts "1234.56", "1,234.56", "١٬٢٣٤٫٥٦", "1234.5".
// Rejects: more than 2 decimals (no silent rounding), negatives, non-numbers, and ambiguous
// separators such as "1,234" (could be 1.234) or "1.234,56". Returns halalas, or null for blank.
export function parseAmount(input: unknown, field = 'المبلغ'): bigint | null {
  if (input === null || input === undefined) return null;
  // Internal bigint values are already halalas; they obey the same nonnegative line domain.
  if (typeof input === 'bigint') {
    if (input < 0n || input > LINE_MAX) fail(`${field}: خارج مجال المبلغ المقبول`);
    return input;
  }
  const numericInput = typeof input === 'number';
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) fail(`${field}: قيمة غير صالحة`);
    input = String(input);
    if (/e/i.test(input as string)) fail(`${field}: قيمة غير صالحة`);
  }
  if (typeof input !== 'string') return fail(`${field}: قيمة غير صالحة`);
  let s = input.trim().replace(/[‎‏ \s]/g, '');
  if (s === '') return null;
  s = s.replace(/[٠-٩]/g, (d) => String(AR.indexOf(d))).replace(/[۰-۹]/g, (d) => String(FA.indexOf(d)));
  if (s.startsWith('-')) fail(`${field}: لا تُقبل المبالغ السالبة`);
  // Arabic separators are unambiguous: ٬ thousands, ٫ decimal
  if (/[٬٫]/.test(s)) {
    if (/[.,]/.test(s)) fail(`${field}: صيغة ملتبسة تجمع فواصل عربية ولاتينية`);
    if (!/^\d{1,3}(٬\d{3})*(٫\d+)?$|^\d+(٫\d+)?$/.test(s)) fail(`${field}: صيغة غير واضحة`);
    s = s.replace(/٬/g, '').replace('٫', '.');
  } else if (s.includes(',')) {
    // a Latin comma is only accepted as a thousands separator when a decimal point makes it unambiguous
    if (!/^\d{1,3}(,\d{3})+\.\d+$/.test(s)) fail(`${field}: الفاصلة ملتبسة — اكتب الرقم بدون فواصل (مثل 1234.56)`);
    s = s.replace(/,/g, '');
  }
  if (!/^\d+(\.\d+)?$/.test(s)) fail(`${field}: قيمة غير رقمية`);
  const [int, frac = ''] = s.split('.');
  if (frac.length > 2) fail(`${field}: الحد الأقصى منزلتان عشريتان (لا يتم التقريب تلقائيًا)`);
  const h = BigInt(int) * 100n + BigInt((frac + '00').slice(0, 2));
  if (h > LINE_MAX) fail(`${field}: يتجاوز الحد الأقصى للسطر 9,999,999,999,999,999.99`);
  // Large decimal text remains exact. A Number cannot carry every halala beyond this boundary.
  if (numericInput && h > NUMBER_AMOUNT_MAX) fail(`${field}: اكتب المبلغ الكبير كنص عشري لحفظ كل هللة`);
  return h;
}

// Postgres numeric text ("123.40", "-5.00") → halalas
export function fromDb(v: string | number | null | undefined): bigint {
  if (v === null || v === undefined || v === '') return 0n;
  const s = String(v);
  const neg = s.startsWith('-');
  const [int, frac = ''] = (neg ? s.slice(1) : s).split('.');
  const h = BigInt(int || '0') * 100n + BigInt((frac + '00').slice(0, 2));
  return neg ? -h : h;
}

// halalas → "1234.56" (no grouping; the UI formats)
export function toStr(h: bigint): string {
  const neg = h < 0n;
  const a = neg ? -h : h;
  const s = `${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
  return neg ? '-' + s : s;
}
export const absB = (h: bigint) => (h < 0n ? -h : h);
export const sumB = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);

// ---------------------------------------------------------------- trader pack: integer halalas/milli
// Invoices and vouchers store integer halalas in bigint columns (well below 2^53).
export const toHalala = (sar: number) => Math.round(Number(sar) * 100);
export const toMilli = (q: number) => Math.round(Number(q) * 1000);
export const sar = (h: number) => Math.round(h) / 100;
export const qty = (m: number) => m / 1000;
// Quantity precision is part of a submitted financial intent. Parse its decimal
// text before any multiplication/epsilon rounding can erase an extra digit.
export function strictMilli(value: unknown, field = 'الكمية'): number {
  if (typeof value !== 'string' && typeof value !== 'number') fail(`${field}: كمية غير صالحة`);
  // what a person types: Arabic/Persian digits and the Arabic decimal mark are the same number
  const source = String(value).trim().replace(/[٠-٩]/g, (d) => String(AR.indexOf(d))).replace(/[۰-۹]/g, (d) => String(FA.indexOf(d))).replace('٫', '.');
  if (!/^\d+(?:\.\d{1,3})?$/.test(source)) fail(`${field}: كمية غير سالبة حتى ثلاث منازل عشرية`);
  const [whole, fraction = ''] = source.split('.');
  const milli = BigInt(whole) * 1000n + BigInt((fraction + '000').slice(0, 3));
  if (milli >= (1n << 42n) * 1000n) fail(`${field}: الكمية خارج مجال حفظ كل جزء من ألف`);
  return Number(milli);
}
// Opening stock may be short. A leading minus is the only extra the nonnegative parser refuses.
// Two decimal places: the shared cost engine stores hundredths, and thousandths would not match.
export function signedMilli(value: unknown, field = 'الكمية'): number {
  if (typeof value !== 'string' && typeof value !== 'number') fail(`${field}: كمية غير صالحة`);
  let source = String(value).trim().replace(/[٠-٩]/g, (d) => String(AR.indexOf(d))).replace(/[۰-۹]/g, (d) => String(FA.indexOf(d))).replace('٫', '.');
  const neg = source.startsWith('-') || source.startsWith('−');
  if (neg) source = source.slice(1);
  if (!/^\d+(?:\.\d{1,2})?$/.test(source)) fail(`${field}: حتى منزلتين عشريتين`);
  const [whole, fraction = ''] = source.split('.');
  const milli = BigInt(whole) * 1000n + BigInt((fraction + '000').slice(0, 3));
  if (milli >= (1n << 42n) * 1000n) fail(`${field}: الكمية خارج مجال حفظ كل جزء من ألف`);
  const n = Number(milli);
  return neg ? -n : n;
}
export const mulDiv = (a: number, b: number, d: number) => {
  if (![a, b, d].every(Number.isSafeInteger) || d <= 0) fail('معاملات الحساب خارج مجال الأعداد الصحيحة الدقيقة');
  const product = BigInt(a) * BigInt(b), divisor = BigInt(d);
  const magnitude = product < 0n ? -product : product;
  const rounded = (magnitude + divisor / 2n) / divisor;
  if (rounded > SAFE_HALALAS) fail('ناتج الحساب يتجاوز المجال العددي الدقيق لهذه الوحدة');
  return Number(product < 0n ? -rounded : rounded);
};
// trader pack amount (number SAR) → exact halalas, rejecting >2 decimals like the core
export const strictHalala = (v: unknown, field = 'المبلغ') => {
  const exact = parseAmount(v, field) ?? 0n;
  if (exact > SAFE_HALALAS) fail(`${field}: يتجاوز مجال الحساب العددي لهذه الوحدة؛ استخدم النواة ذات المبالغ النصية`);
  return Number(exact);
};

// Existing numeric document adapters must pass integer halalas directly to the exact core.
// Dividing by 100 and formatting a Number can lose a halala even for a safe integer input.
export function numberHalalasToStr(h: number, field = 'المبلغ'): string {
  if (!Number.isSafeInteger(h) || h < 0) fail(`${field}: مبلغ بالهللات خارج المجال العددي الدقيق`);
  return toStr(BigInt(h));
}

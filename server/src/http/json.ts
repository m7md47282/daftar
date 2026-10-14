import { fail } from '../core/errors.ts';
import { parseAmount, strictMilli } from '../core/money.ts';

// Preserve the lexical source of JSON journal amounts before Number conversion can hide a
// fractional digit or a lost halala. Node 24 supplies the JSON.parse reviver source context.
// Other numeric fields (ids, quantities, and settings) keep their existing contracts.
export function parseRequestJson(text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return JSON.parse(source, ((key: string, value: unknown, context?: { source?: string }) => {
    if (key === '__proto__' || (key === 'constructor' && value !== null && typeof value === 'object' && 'prototype' in value)) {
      fail('JSON يحتوي مفتاحًا محظورًا');
    }
    if (['debit', 'credit', 'price', 'paid', 'amount'].includes(key) && typeof value === 'number') {
      if (!context?.source) fail('تعذر التحقق من المصدر العددي للمبلغ؛ استخدم نصًا عشريًا');
      const lexical = parseAmount(context.source, key);
      const numeric = parseAmount(value, key);
      if (lexical !== numeric) fail('فقد المبلغ العددي دقته؛ استخدم نصًا عشريًا');
    }
    if (['qty', 'free_qty'].includes(key) && typeof value === 'number') {
      if (!context?.source || strictMilli(context.source, key) !== strictMilli(value, key)) fail('فقدت الكمية العددية دقتها؛ استخدم نصًا عشريًا');
    }
    return value;
  }) as (key: string, value: unknown) => unknown);
}

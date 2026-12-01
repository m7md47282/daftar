// The buyer identifiers the authority accepts (BR-KSA-14), in its order of preference. A customer card stores the
// code; older cards may hold a typed label or a stray value, which buyerScheme() reads leniently or rejects.
export const BUYER_ID_SCHEMES: ReadonlyArray<readonly [code: string, label: string]> = [
  ['NAT', 'الهوية الوطنية'], ['IQA', 'رقم الإقامة'], ['PAS', 'جواز السفر'], ['GCC', 'هوية مواطني الخليج'],
  ['CRN', 'السجل التجاري'], ['MOM', 'رخصة وزارة الشؤون البلدية'], ['MLS', 'رخصة وزارة الموارد البشرية'],
  ['700', 'الرقم الموحد 700'], ['SAG', 'رخصة وزارة الاستثمار'], ['OTH', 'معرّف آخر'],
];
const BY_CODE = new Map(BUYER_ID_SCHEMES.map(([c]) => [c, c]));
const BY_LABEL = new Map<string, string>([
  ...BUYER_ID_SCHEMES.map(([c, l]) => [l, c] as [string, string]),
  ['هوية وطنية', 'NAT'], ['الهوية', 'NAT'], ['هوية', 'NAT'], ['إقامة', 'IQA'], ['اقامة', 'IQA'], ['جواز', 'PAS'], ['جواز سفر', 'PAS'],
  ['سجل تجاري', 'CRN'], ['السجل', 'CRN'], ['700', '700'], ['آخر', 'OTH'], ['اخر', 'OTH'],
]);
export function buyerScheme(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  return BY_CODE.get(s.toUpperCase()) ?? BY_LABEL.get(s) ?? null;
}
// letters and digits only; spaces and dashes typed in a number are dropped
export function buyerIdNumber(v: unknown): string | null {
  const s = String(v ?? '').replace(/[\s\-_/.]/g, '');
  return s && /^[A-Za-z0-9]+$/.test(s) ? s : null;
}

// The shape each Saudi identifier has; the rest (passport, GCC id, licences, other) only need letters and digits.
const SHAPES: Record<string, [RegExp, string]> = {
  NAT: [/^1\d{9}$/, 'الهوية الوطنية 10 أرقام تبدأ بـ 1'],
  IQA: [/^2\d{9}$/, 'رقم الإقامة 10 أرقام يبدأ بـ 2'],
  CRN: [/^\d{10}$/, 'السجل التجاري 10 أرقام'],
  '700': [/^7\d{9}$/, 'الرقم الموحد 10 أرقام يبدأ بـ 7'],
};
// why a number does not fit its type, or null when it does
export function buyerIdProblem(scheme: unknown, number: unknown): string | null {
  const code = buyerScheme(scheme), n = buyerIdNumber(number);
  if (!code) return 'اختر نوع المعرّف من القائمة';
  if (!n) return 'رقم المعرّف حروف وأرقام فقط';
  const shape = SHAPES[code];
  return shape && !shape[0].test(n) ? shape[1] : null;
}

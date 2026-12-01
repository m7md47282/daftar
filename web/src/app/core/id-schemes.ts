// The buyer identifiers the authority accepts (BR-KSA-14); mirrors server/src/core/id-schemes.ts
export const BUYER_ID_SCHEMES: ReadonlyArray<readonly [string, string]> = [
  ['NAT', 'الهوية الوطنية'], ['IQA', 'رقم الإقامة'], ['PAS', 'جواز السفر'], ['GCC', 'هوية مواطني الخليج'],
  ['CRN', 'السجل التجاري'], ['MOM', 'رخصة وزارة الشؤون البلدية'], ['MLS', 'رخصة وزارة الموارد البشرية'],
  ['700', 'الرقم الموحد 700'], ['SAG', 'رخصة وزارة الاستثمار'], ['OTH', 'معرّف آخر'],
];
export const isBuyerScheme = (v: unknown) => BUYER_ID_SCHEMES.some(([c]) => c === v);
// mirrors buyerIdProblem on the server: the shape each Saudi identifier has
const SHAPES: Record<string, [RegExp, string]> = {
  NAT: [/^1\d{9}$/, 'الهوية الوطنية 10 أرقام تبدأ بـ 1'],
  IQA: [/^2\d{9}$/, 'رقم الإقامة 10 أرقام يبدأ بـ 2'],
  CRN: [/^\d{10}$/, 'السجل التجاري 10 أرقام'],
  '700': [/^7\d{9}$/, 'الرقم الموحد 10 أرقام يبدأ بـ 7'],
};
export function buyerIdHint(scheme: unknown, number: unknown): string | null {
  const n = String(number ?? '').replace(/[\s\-_/.]/g, '');
  if (!n || !isBuyerScheme(scheme)) return null;
  if (!/^[A-Za-z0-9]+$/.test(n)) return 'حروف وأرقام فقط';
  const shape = SHAPES[String(scheme)];
  return shape && !shape[0].test(n) ? shape[1] : null;
}

// Fabric purchase measurement. Money and metres are integer hundredths.
// Shares use the largest remainder, with a stable key as the tie break.
// Half-up is symmetric: a remainder of half rounds away from zero.

export type Share = { key: string; amount: bigint };

export function money(text: string): bigint {
  const neg = text.startsWith('-');
  const [int, frac = ''] = (neg ? text.slice(1) : text).split('.');
  const h = BigInt(int || '0') * 100n + BigInt((frac + '00').slice(0, 2));
  return neg ? -h : h;
}

export function text(h: bigint): string {
  const neg = h < 0n;
  const a = neg ? -h : h;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

// Fabric quantities are metre ten-thousandths (spec 2026-10-20 §9: a precision that keeps the 0.9144 yard exact).
// Every whole or half yard, and every three-place quantity of the older documents, is exact at this scale.
export const QTY = 10_000n;

export function qty(text: string): bigint {
  const s = String(text).trim();
  if (!/^-?\d+(\.\d{1,4})?$/.test(s)) throw new Error('الكمية حتى أربع منازل عشرية');
  const neg = s.startsWith('-');
  const [int, frac = ''] = (neg ? s.slice(1) : s).split('.');
  const q = BigInt(int || '0') * QTY + BigInt((frac + '0000').slice(0, 4));
  return neg ? -q : q;
}

// At least two places, up to four: 91.44, 9.144, 0.9144.
export function qtyText(m: bigint): string {
  const neg = m < 0n;
  const a = neg ? -m : m;
  let frac = String(a % QTY).padStart(4, '0');
  while (frac.length > 2 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${neg ? '-' : ''}${a / QTY}.${frac}`;
}

export function roundRatio(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('المقام يجب أن يكون موجبًا');
  const neg = numerator < 0n;
  const a = neg ? -numerator : numerator;
  const q = (a + denominator / 2n) / denominator;
  return neg ? -q : q;
}

export function allocate(total: bigint, weights: { key: string; weight: bigint }[]): Share[] {
  if (weights.some((w) => w.weight < 0n)) throw new Error('أساس التوزيع لا يكون سالبًا');
  const sum = weights.reduce((s, w) => s + w.weight, 0n);
  if (sum <= 0n) throw new Error('مجموع أساس التوزيع يجب أن يكون موجبًا');
  const rows = weights.map((w) => {
    const product = total * w.weight;
    return { key: w.key, base: product / sum, rem: product % sum };
  });
  let left = total - rows.reduce((s, r) => s + r.base, 0n);
  const order = [...rows].sort((a, b) => (a.rem === b.rem ? (a.key < b.key ? -1 : 1) : a.rem > b.rem ? -1 : 1));
  const out = new Map(rows.map((r) => [r.key, r.base]));
  for (const row of order) {
    if (left === 0n) break;
    out.set(row.key, (out.get(row.key) ?? 0n) + (left > 0n ? 1n : -1n));
    left -= left > 0n ? 1n : -1n;
  }
  return weights.map((w) => ({ key: w.key, amount: out.get(w.key) ?? 0n }));
}

const byKey = (rows: Share[]) => new Map(rows.map((r) => [r.key, r.amount]));

export function financial(direct: Record<string, bigint>, shared: bigint) {
  return byKey(allocate(shared, Object.entries(direct).map(([key, weight]) => ({ key, weight }))));
}

export function physical(measure: Record<string, bigint>, shared: bigint) {
  return byKey(allocate(shared, Object.entries(measure).map(([key, weight]) => ({ key, weight }))));
}

export function ability(revenue: Record<string, bigint>, direct: Record<string, bigint>, shared: bigint) {
  const gross = Object.fromEntries(Object.keys(revenue).map((k) => [k, revenue[k] - (direct[k] ?? 0n)]));
  if (Object.values(gross).some((g) => g <= 0n)) throw new Error('القدرة على التحمل تحتاج ربحًا موجبًا لكل مستفيد');
  return byKey(allocate(shared, Object.entries(gross).map(([key, weight]) => ({ key, weight }))));
}

export function uniformMargin(revenue: Record<string, bigint>, direct: Record<string, bigint>, shared: bigint) {
  const keys = Object.keys(revenue);
  const sumR = keys.reduce((s, k) => s + revenue[k], 0n);
  const sumD = keys.reduce((s, k) => s + (direct[k] ?? 0n), 0n);
  if (sumR <= 0n) throw new Error('المبيعات المرجعية يجب أن تكون موجبة');
  const shares = keys.map((key) => {
    const target = (revenue[key] * (sumD + shared)) / sumR;
    return { key, amount: target - (direct[key] ?? 0n), rem: (revenue[key] * (sumD + shared)) % sumR };
  });
  let left = shared - shares.reduce((s, r) => s + r.amount, 0n);
  const order = [...shares].sort((a, b) => (a.rem === b.rem ? (a.key < b.key ? -1 : 1) : a.rem > b.rem ? -1 : 1));
  const out = new Map(shares.map((r) => [r.key, r.amount]));
  for (const row of order) {
    if (left === 0n) break;
    out.set(row.key, (out.get(row.key) ?? 0n) + (left > 0n ? 1n : -1n));
    left -= left > 0n ? 1n : -1n;
  }
  if ([...out.values()].some((v) => v < 0n)) throw new Error('توحيد الهامش أنتج حصة سالبة ولا يُعتمد');
  return out;
}

export function manual(shares: Record<string, bigint>, source: bigint) {
  const rows = Object.entries(shares).map(([key, amount]) => ({ key, amount }));
  if (rows.some((r) => r.amount < 0n)) throw new Error('الحصة اليدوية لا تكون سالبة');
  const sum = rows.reduce((s, r) => s + r.amount, 0n);
  if (sum !== source) throw new Error('مجموع التوزيع اليدوي لا يساوي المصدر');
  return new Map(rows.map((r) => [r.key, r.amount]));
}

export function turnoverPlan(input: { shared: bigint; clearanceQty: bigint; buy: bigint; clearPrice: bigint; regularValue: Record<string, bigint> }) {
  const shortage = input.clearanceQty * (input.buy > input.clearPrice ? input.buy - input.clearPrice : 0n);
  const coverage = input.shared + shortage;
  return { shortage, coverage, shares: physical(input.regularValue, coverage), actual: input.shared };
}

export type Average = { quantity: bigint; value: bigint; average: bigint; rounding: bigint };

// quantity and the incoming quantity are metre ten-thousandths (QTY). Values are halalas.
// The value is kept exactly (previous value + received cost); the average is only
// the shown halalas per metre and never rebuilds the value. rounding stays for the
// signature: positive debits the rounding account, negative credits it.
export function receive(state: { quantity: bigint; value: bigint }, qty: bigint, cost: bigint): Average {
  if (qty <= 0n) throw new Error('كمية الاستلام موجبة');
  const quantity = state.quantity + qty;
  const value = state.value + cost;
  if (quantity <= 0n) return { quantity, value: 0n, average: 0n, rounding: value };
  return { quantity, value, average: averageOf(value, quantity), rounding: 0n };
}

// The shown average: halalas per metre, half up. Display only.
export function averageOf(value: bigint, quantity: bigint) {
  return quantity > 0n ? roundRatio(value * QTY, quantity) : 0n;
}

// The cost of part of a stock: its share of the kept value; the last metres take what is left.
export function shareOf(value: bigint, quantity: bigint, part: bigint) {
  if (part <= 0n || quantity <= 0n) return 0n;
  if (part >= quantity) return value;
  return roundRatio(value * part, quantity);
}

export function issue(state: Average, qty: bigint) {
  if (qty <= 0n || qty > state.quantity) throw new Error('كمية الصرف خارج الرصيد');
  const cost = shareOf(state.value, state.quantity, qty);
  const quantity = state.quantity - qty, value = state.value - cost;
  return { quantity, value, average: quantity > 0n ? averageOf(value, quantity) : 0n, rounding: 0n, cost };
}

export function splitExposure(amount: bigint, parts: { key: string; weight: bigint }[]) {
  return byKey(allocate(amount, parts));
}

// Exchange rates are integer millionths: 1_000_000n is one unit of the books currency.
export const RATE = 1_000_000n;

export function rate(input: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(input) || Number(input) === 0) throw new Error('سعر الصرف موجب وحتى ست خانات');
  const [i, f = ''] = input.split('.');
  return BigInt(i) * RATE + BigInt((f + '000000').slice(0, 6));
}

export function convert(original: bigint, fx: bigint): bigint {
  if (fx <= 0n) throw new Error('سعر الصرف موجب');
  const neg = original < 0n;
  const q = ((neg ? -original : original) * fx + RATE / 2n) / RATE;
  return neg ? -q : q;
}

// --- allocation planning -----------------------------------------------------

export type MethodName =
  | 'financial' | 'metres' | 'rolls' | 'area' | 'weight' | 'volume' | 'ability' | 'margin' | 'manual';

export const PHYSICAL_METHODS: MethodName[] = ['metres', 'rolls', 'area', 'weight', 'volume'];

export type Pool = {
  key: string;
  amount: bigint;
  method: MethodName;
  measure?: Record<string, bigint>;
  manual?: Record<string, bigint>;
};

export type PlanInput = {
  direct: Record<string, bigint>;
  revenue?: Record<string, bigint>;
  pools: Pool[];
};

// Each item's share of one pool is split back across the sources that funded it,
// so every source and every item both add up to the halala.
export function spreadMatrix(shares: Map<string, bigint>, sources: { key: string; amount: bigint }[]) {
  const left = new Map(shares);
  const out = new Map<string, Map<string, bigint>>();
  sources.forEach((source, index) => {
    const row = new Map<string, bigint>();
    if (index === sources.length - 1) {
      for (const [item, amount] of left) { row.set(item, amount); left.set(item, 0n); }
    } else {
      const weights = [...left].map(([key, weight]) => ({ key, weight }));
      for (const part of allocate(source.amount, weights)) {
        row.set(part.key, part.amount);
        left.set(part.key, (left.get(part.key) ?? 0n) - part.amount);
      }
    }
    out.set(source.key, row);
  });
  return out;
}

function poolShares(pool: Pool, direct: Record<string, bigint>, revenue: Record<string, bigint> | undefined) {
  if (pool.amount === 0n) return new Map(Object.keys(direct).map((key) => [key, 0n]));
  if (pool.method === 'financial') return financial(direct, pool.amount);
  if (PHYSICAL_METHODS.includes(pool.method)) {
    if (!pool.measure) throw new Error('القياس المادي يحتاج قيم الأساس');
    return physical(pool.measure, pool.amount);
  }
  if (pool.method === 'manual') {
    if (!pool.manual) throw new Error('التوزيع اليدوي يحتاج حصة كل مستفيد');
    return manual(pool.manual, pool.amount);
  }
  if (!revenue) throw new Error('هذه الطريقة تحتاج سعر بيع مرجعيًا لكل مستفيد');
  if (pool.method === 'ability') return ability(revenue, direct, pool.amount);
  return uniformMargin(revenue, direct, pool.amount);
}

// Margin is a single pool measured after the other methods are fixed, so its
// base is D' = D + the shares already settled. Order of entry does not change it.
export function planShares(input: PlanInput) {
  const items = Object.keys(input.direct);
  const total = new Map<string, bigint>(items.map((key) => [key, 0n]));
  const bySource = new Map<string, Map<string, bigint>>();
  const add = (shares: Map<string, bigint>) => {
    for (const key of items) total.set(key, (total.get(key) ?? 0n) + (shares.get(key) ?? 0n));
  };
  for (const pool of input.pools.filter((p) => p.method !== 'margin')) {
    const shares = poolShares(pool, input.direct, input.revenue);
    bySource.set(pool.key, shares);
    add(shares);
  }
  const margin = input.pools.filter((p) => p.method === 'margin');
  if (margin.length) {
    const base = Object.fromEntries(items.map((key) => [key, input.direct[key] + (total.get(key) ?? 0n)]));
    const pooled = margin.reduce((s, p) => s + p.amount, 0n);
    const shares = poolShares({ key: 'margin', amount: pooled, method: 'margin' }, base, input.revenue);
    for (const [source, row] of spreadMatrix(shares, margin.map((p) => ({ key: p.key, amount: p.amount })))) {
      bySource.set(source, row);
    }
    add(shares);
  }
  const landed = new Map(items.map((key) => [key, input.direct[key] + (total.get(key) ?? 0n)]));
  return { shares: total, bySource, landed };
}

// Planning only (the older purchase-based coverage kept for the cargo screens). The shortage is counted once over all
// the shared sources and never reaches inventory, expense or income.
export function turnoverCoverage(input: {
  shared: bigint;
  clearance: { qty: bigint; buy: bigint; clearPrice: bigint }[];
  regularValue: Record<string, bigint>;
}) {
  const shortage = input.clearance.reduce(
    (s, c) => s + c.qty * (c.buy > c.clearPrice ? c.buy - c.clearPrice : 0n), 0n);
  const coverage = input.shared + shortage;
  return { shortage, coverage, actual: input.shared, shares: physical(input.regularValue, coverage) };
}

// A decimal text of num/den with the given places, half up (for exact ratios shown to the person).
export function ratioText(num: bigint, den: bigint, places: number) {
  const scale = 10n ** BigInt(places);
  const q = roundRatio(num * scale, den);
  const neg = q < 0n, a = neg ? -q : q;
  const whole = a / scale, frac = String(a % scale).padStart(places, '0');
  return `${neg ? '-' : ''}${whole}${places ? '.' + frac : ''}`;
}

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

// clearPrice is per clearance roll; clearTotal, when given, is the expected price of all the row's clearance rolls together
export type ClearanceRow = { key: string; total: bigint; rolls: bigint; normal: bigint; clear: bigint; clearPrice: bigint | null; clearTotal?: bigint | null };

// Clearance planning on the full landed cost (spec 2026-10-20 §8 method 6, coverageMode fullLandedCost). total is the
// item's actual landed cost (purchase, direct and shared, halalas); rolls the source roll count; normal + clear rolls
// make it up; clearPrice is one clearance roll's price. The normal rolls' revenue target is what the whole cost needs
// after the clearance revenue, split by count (or by value) with the largest remainder in halalas. Exact ratios are
// kept until that split, so nothing is lost or created by rounding a per-roll cost. A plan only: it posts nothing,
// never changes inventory cost and never capitalises the clearance loss.
export function clearancePlan(rows: ClearanceRow[], basis: 'count' | 'value' = 'count') {
  for (const r of rows) {
    if (r.rolls <= 0n) throw new Error(`حدد عدد لفات المصدر للصنف ${r.key}`);
    if (r.normal < 0n || r.clear < 0n) throw new Error('عدد المعتاد والتصفية لا يكون سالبًا');
    if (r.normal + r.clear !== r.rolls) throw new Error(`المعتاد والتصفية للصنف ${r.key} يساويان عدد لفات المصدر ${r.rolls}`);
    if ((r.clearPrice != null && r.clearPrice < 0n) || (r.clearTotal != null && r.clearTotal < 0n)) throw new Error('سعر التصفية لا يكون سالبًا');
  }
  // the expected clearance price is optional and an estimate (final fix file §9): without it the plan is kept, its
  // results simply not calculated; an explicit zero is a price
  const revenueOf = (r: ClearanceRow) => (r.clearTotal != null ? r.clearTotal : r.clear * (r.clearPrice ?? 0n));
  const missing = rows.filter((r) => r.clear > 0n && r.clearPrice == null && r.clearTotal == null);
  const L = rows.reduce((l, r) => (l * r.rolls) / gcd(l, r.rolls), 1n);
  const totalCost = rows.reduce((s, r) => s + r.total, 0n);
  const clearRevenue = rows.reduce((s, r) => s + revenueOf(r), 0n);
  const netTarget = totalCost - clearRevenue;
  // each row's figures over the common denominator L (halalas × L)
  const per = rows.map((r) => {
    const costL = r.total * (L / r.rolls); // one roll's cost × L
    // the clearance rolls' cost against their expected revenue, both over L (a total price is never read as per roll)
    const clearCostL = r.clear * costL, revL = revenueOf(r) * L;
    return { r, costL, normalBaseL: r.normal * costL, lossL: clearCostL > revL ? clearCostL - revL : 0n, gainL: revL > clearCostL ? revL - clearCostL : 0n };
  });
  const N = per.reduce((s, p) => s + p.normalBaseL, 0n);
  const W = rows.reduce((s, r) => s + r.normal, 0n);
  const lossL = per.reduce((s, p) => s + p.lossL, 0n);
  const head = {
    total_cost: totalCost, clear_revenue: clearRevenue, net_target: netTarget,
    loss: ratioText(lossL, L * 100n, 6), normal_base: ratioText(N, L * 100n, 6), coverage: ratioText(netTarget * L - N, L * 100n, 6),
  };
  if (missing.length) return { ok: false as const, savable: true, reason: 'أدخل سعرًا تقديريًا لحساب نقص التصفية وسعر التغطية', ...head, rows: [] };
  if (W === 0n) return { ok: false as const, savable: true, reason: 'لا توجد لفات معتادة: يتعذر حساب سعر تغطية للبيع المعتاد', ...head, rows: [] };
  if (netTarget < 0n) return { ok: false as const, savable: true, reason: 'إيراد التصفية يتجاوز كامل تكلفة الوصول؛ لا هدف تعادل للمعتاد', ...head, rows: [] };
  if (basis === 'value' && N === 0n) return { ok: false as const, reason: 'أساس القيمة يحتاج تكلفة موجبة للمعتاد', ...head, rows: [] };
  const weights = per.map((p) => ({
    key: p.r.key,
    weight: basis === 'count' ? p.normalBaseL * W + (netTarget * L - N) * p.r.normal : p.normalBaseL,
  }));
  if (weights.some((w) => w.weight < 0n)) return { ok: false as const, reason: 'التغطية تجعل هدف صف سالبًا؛ راجع أسعار التصفية أو الأساس', ...head, rows: [] };
  const targets = new Map(allocate(netTarget, weights).map((s) => [s.key, s.amount]));
  let shown = 0n;
  const out = per.map((p) => {
    const target = targets.get(p.r.key)!;
    const normal = p.r.normal;
    const avg = normal > 0n ? roundRatio(target, normal) : null;
    if (avg != null) shown += avg * normal;
    // exact two-place roll prices that add up to the target: the first remainder rolls carry one halala more
    const prices = normal > 0n ? [{ count: normal - target % normal, price: target / normal }, { count: target % normal, price: target / normal + 1n }].filter((x) => x.count > 0n) : [];
    return {
      key: p.r.key, rolls: p.r.rolls, normal, clear: p.r.clear, clear_price: p.r.clearPrice, total: p.r.total,
      roll_cost: ratioText(p.costL, L * 100n, 6), loss: ratioText(p.lossL, L * 100n, 6), clear_gain: ratioText(p.gainL, L * 100n, 6),
      normal_base: ratioText(p.normalBaseL, L * 100n, 2), uplift: ratioText(target * L - p.normalBaseL, L * 100n, 2),
      target, average_price: avg, prices, no_normal: normal === 0n,
      clear_revenue: revenueOf(p.r), clear_total: p.r.clearTotal ?? null,
      // the row's plan profit: its expected revenue less its whole landed cost (zero in total at break-even)
      profit: target + revenueOf(p.r) - p.r.total,
    };
  });
  return { ok: true as const, reason: null, ...head, basis, rows: out, shown_gap: shown - netTarget };
}

// --- source measurement ------------------------------------------------------

// The divisible source is the converted net after discounts plus its own
// non-recoverable tax. Recoverable tax stays outside and is never added twice.
export function sourceAmount(input: {
  net: bigint; discount?: bigint; tax?: bigint; recoverablePercent?: bigint; fx?: bigint;
}) {
  const percent = input.recoverablePercent ?? 100n;
  if (percent < 0n || percent > 100n) throw new Error('نسبة استرداد الضريبة بين 0 و 100');
  const net = input.net - (input.discount ?? 0n);
  if (net < 0n) throw new Error('الخصم أكبر من قيمة السطر');
  const fx = input.fx ?? RATE;
  const base = convert(net, fx);
  const taxBase = convert(input.tax ?? 0n, fx);
  const recoverable = roundRatio(taxBase * percent, 100n);
  const nonRecoverable = taxBase - recoverable;
  return { base, recoverable, nonRecoverable, source: base + nonRecoverable, payable: base + taxBase };
}

// The statutory tax amount has its own rate and date. What is left over is a tax
// conversion difference, not a realized exchange gain.
export function taxConversion(input: { net: bigint; tax: bigint; fx: bigint; taxAmountBase?: bigint }) {
  const baseNet = convert(input.net, input.fx);
  const baseTax = input.taxAmountBase ?? convert(input.tax, input.fx);
  const payable = convert(input.net + input.tax, input.fx);
  return { baseNet, baseTax, payable, difference: payable - baseNet - baseTax };
}

// A roll keeps the source its own price names. A shorter measurement does not
// change that price, free metres do not, and a billable extra needs its own line.
export function rollSource(input: {
  reason: 'measured' | 'free' | 'billable';
  source: bigint; expected: bigint; actual: bigint; extraPrice?: bigint;
}) {
  if (input.actual <= 0n) throw new Error('الطول الفعلي موجب');
  if (input.reason === 'measured') return { source: input.source, quantity: input.actual, extra: 0n };
  if (input.reason === 'free') return { source: input.source, quantity: input.actual, extra: 0n };
  if (input.actual < input.expected) throw new Error('الزيادة المفوترة لا تكون أقل من المؤيد');
  const extra = roundRatio((input.actual - input.expected) * (input.extraPrice ?? 0n), QTY);
  if (extra <= 0n) throw new Error('الزيادة المفوترة تحتاج سعرًا');
  return { source: input.source + extra, quantity: input.actual, extra };
}

// --- settlement --------------------------------------------------------------

export type Lot = { original: bigint; remainingOriginal: bigint; carrying: bigint; historical: bigint };

const slicePart = (total: bigint, part: bigint, whole: bigint) =>
  part === whole ? total : roundRatio(total * part, whole);

// Paying part of a payable removes that part of its carrying value. Paying it in
// full removes all of it, so no halala is stranded.
export function settlePayable(lot: Lot, paid: bigint, settleRate: bigint, bank?: Lot) {
  if (paid <= 0n || paid > lot.remainingOriginal) throw new Error('السداد يتجاوز المتبقي');
  const removed = slicePart(lot.carrying, paid, lot.remainingOriginal);
  if (bank) {
    if (paid > bank.remainingOriginal) throw new Error('رصيد البنك الأجنبي لا يكفي');
    const cash = slicePart(bank.carrying, paid, bank.remainingOriginal);
    return { apRemoved: removed, cash, fx: removed - cash };
  }
  const cash = convert(paid, settleRate);
  return { apRemoved: removed, cash, fx: cash - removed };
}

// An advance paid before recognition fixes the acquisition base at its own rate.
// The difference corrects the cost; it is not a gain on the advance. When the
// applied original also carries tax, only the net part corrects the cost and the
// remainder is a tax conversion difference: the documentary tax does not move.
export function applyAdvanceLot(
  payable: Lot, advance: Lot, applied: bigint,
  cover?: { net: bigint; recognizedNet: bigint; rate: bigint },
) {
  if (applied <= 0n) throw new Error('المبلغ المطبق موجب');
  if (applied > payable.remainingOriginal || applied > advance.remainingOriginal) throw new Error('التطبيق يتجاوز المتبقي');
  const apRemoved = slicePart(payable.carrying, applied, payable.remainingOriginal);
  const advanceRemoved = slicePart(advance.historical, applied, advance.remainingOriginal);
  const whole = apRemoved - advanceRemoved;
  if (!cover) return { apRemoved, advanceRemoved, acquisitionAdjustment: whole, taxConversion: 0n };
  const acquisitionAdjustment = cover.recognizedNet - convert(cover.net, cover.rate);
  return { apRemoved, advanceRemoved, acquisitionAdjustment, taxConversion: whole - acquisitionAdjustment };
}

export function collectCredit(lot: Lot, collected: bigint, collectRate: bigint) {
  if (collected <= 0n || collected > lot.remainingOriginal) throw new Error('التحصيل يتجاوز الحق المتبقي');
  const creditRemoved = slicePart(lot.carrying, collected, lot.remainingOriginal);
  const cash = convert(collected, collectRate);
  return { creditRemoved, cash, fx: cash - creditRemoved };
}

// An offset closes a right against a debt of the same party and currency. No bank
// movement and no stock movement belong to it.
export function offsetCredit(payable: Lot, credit: Lot, amount: bigint) {
  if (amount <= 0n) throw new Error('مبلغ التقاص موجب');
  if (amount > payable.remainingOriginal || amount > credit.remainingOriginal) throw new Error('التقاص يتجاوز المتبقي');
  const apRemoved = slicePart(payable.carrying, amount, payable.remainingOriginal);
  const creditRemoved = slicePart(credit.carrying, amount, credit.remainingOriginal);
  return { apRemoved, creditRemoved, fx: apRemoved - creditRemoved };
}

// Two currencies settle on the documented economic amount, never on equal units.
export function crossSettle(input: { apCarrying: bigint; bankCarrying: bigint }) {
  return { apRemoved: input.apCarrying, cash: input.bankCarrying, fx: input.apCarrying - input.bankCarrying };
}

// Withholding comes from an approved dated file. There is no default rate here.
export function withholding(input: { gross: bigint; ratePpm: bigint }) {
  if (input.ratePpm <= 0n || input.ratePpm >= RATE) throw new Error('نسبة الاستقطاع بين صفر وواحد');
  const tax = roundRatio(input.gross * input.ratePpm, RATE);
  return { gross: input.gross, tax, cash: input.gross - tax };
}

export function grossUp(input: { netToSupplier: bigint; ratePpm: bigint }) {
  if (input.ratePpm <= 0n || input.ratePpm >= RATE) throw new Error('نسبة الاستقطاع بين صفر وواحد');
  const gross = roundRatio(input.netToSupplier * RATE, RATE - input.ratePpm);
  return { gross, tax: gross - input.netToSupplier, cash: input.netToSupplier };
}

// Revaluation touches the monetary balances only, at their open original.
export function revalue(lot: { remainingOriginal: bigint; carrying: bigint }, closingRate: bigint) {
  const next = convert(lot.remainingOriginal, closingRate);
  return { carrying: next, difference: next - lot.carrying };
}

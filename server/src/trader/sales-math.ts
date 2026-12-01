// Shared sales measurement. Uses the purchase hundredths and the same average.
// SAL-X01: covered metres take the live average; the uncovered part takes the
// last real average, then the item-card estimate. A missing source is refused.

import { allocate, averageOf, money, QTY, receive, roundRatio, shareOf, text } from './purchase-math.ts';

export { money, text };

export type ItemCost = {
  quantity: bigint;
  value: bigint;
  average: bigint;
  lastActual: bigint | null;
  pendingQty: bigint;
  pendingValue: bigint;
};

export const emptyCost = (): ItemCost => ({
  quantity: 0n, value: 0n, average: 0n, lastActual: null, pendingQty: 0n, pendingValue: 0n,
});

const MISSING = 'أكمل التكلفة التقديرية للمتر في بطاقة الصنف';

export function exitCost(state: ItemCost, qty: bigint, card: bigint | null) {
  if (qty <= 0n) throw new Error('كمية البيع موجبة');
  const covered = state.quantity > 0n ? (qty < state.quantity ? qty : state.quantity) : 0n;
  const uncovered = qty - covered;
  const coveredCost = covered === 0n ? 0n : shareOf(state.value, state.quantity, covered);
  let unit: bigint | null = null;
  let source: 'actual' | 'last' | 'card' = 'actual';
  if (uncovered > 0n) {
    if (state.lastActual != null && state.lastActual > 0n) { unit = state.lastActual; source = 'last'; }
    else if (card != null && card > 0n) { unit = card; source = 'card'; }
    else throw new Error(MISSING);
  }
  const uncoveredCost = unit == null ? 0n : roundRatio(uncovered * unit, QTY);
  return { covered, uncovered, coveredCost, uncoveredCost, source, unit };
}

// A posted exit keeps the cost it used. Replaying it must not pick up a later card estimate.
export function applyKnownExit(state: ItemCost, qty: bigint, coveredCost: bigint, uncoveredQty: bigint, uncoveredCost: bigint): ItemCost {
  const lastActual = state.quantity > 0n && state.average > 0n ? state.average : state.lastActual;
  const quantity = state.quantity - qty;
  const value = state.value - coveredCost - uncoveredCost;
  return {
    quantity,
    value,
    average: quantity > 0n ? averageOf(value, quantity) : 0n,
    lastActual,
    pendingQty: state.pendingQty + uncoveredQty,
    pendingValue: state.pendingValue + uncoveredCost,
  };
}

export function applyExit(state: ItemCost, qty: bigint, card: bigint | null): ItemCost {
  const exit = exitCost(state, qty, card);
  const lastActual = state.quantity > 0n && state.average > 0n ? state.average : state.lastActual;
  const quantity = state.quantity - qty;
  const value = state.value - exit.coveredCost - exit.uncoveredCost;
  return {
    quantity,
    value,
    average: quantity > 0n ? averageOf(value, quantity) : 0n,
    lastActual,
    pendingQty: state.pendingQty + exit.uncovered,
    pendingValue: state.pendingValue + exit.uncoveredCost,
  };
}

// A receipt covers the oldest pending metres at actual cost, then the remainder
// joins the company average. The estimate is released only for the covered metres.
export function coverReceipt(state: ItemCost, qty: bigint, cost: bigint) {
  if (state.pendingQty === 0n) {
    const next = receive(state, qty, cost);
    return {
      state: {
        ...state,
        quantity: next.quantity, value: next.value, average: next.average,
        lastActual: next.quantity > 0n ? next.average : state.lastActual,
      },
      actualCogs: 0n, estimateReleased: 0n, rounding: next.rounding,
    };
  }
  const covered = qty < state.pendingQty ? qty : state.pendingQty;
  const rest = qty - covered;
  const actual = new Map(allocate(cost, [
    { key: 'cover', weight: covered },
    { key: 'rest', weight: rest },
  ]).map((r) => [r.key, r.amount]));
  const estimate = new Map(allocate(state.pendingValue, [
    { key: 'cover', weight: covered },
    { key: 'stay', weight: state.pendingQty - covered },
  ]).map((r) => [r.key, r.amount]));
  const actualCovered = actual.get('cover') ?? 0n;
  const estimateReleased = estimate.get('cover') ?? 0n;
  const quantity = state.quantity + qty;
  const value = state.value + cost - (actualCovered - estimateReleased);
  const average = averageOf(value, quantity);
  const rounding = 0n;
  return {
    state: {
      quantity, value, average,
      lastActual: quantity > 0n ? average : state.lastActual,
      pendingQty: state.pendingQty - covered,
      pendingValue: state.pendingValue - estimateReleased,
    },
    actualCogs: actualCovered, estimateReleased, rounding,
  };
}

export function returnPending(state: ItemCost, qty: bigint): ItemCost {
  if (qty <= 0n || qty > state.pendingQty) throw new Error('مرتجع المعلق خارج الكمية المعلقة');
  const parts = new Map(allocate(state.pendingValue, [
    { key: 'back', weight: qty },
    { key: 'stay', weight: state.pendingQty - qty },
  ]).map((r) => [r.key, r.amount]));
  const back = parts.get('back') ?? 0n;
  return {
    ...state,
    quantity: state.quantity + qty,
    value: state.value + back,
    pendingQty: state.pendingQty - qty,
    pendingValue: state.pendingValue - back,
  };
}

export function headerShares(lines: { key: string; net: bigint }[], discount: bigint) {
  if (discount === 0n) return new Map(lines.map((l) => [l.key, 0n]));
  return new Map(allocate(discount, lines.map((l) => ({ key: l.key, weight: l.net }))).map((r) => [r.key, r.amount]));
}

export function energyNets(rolls: { key: string; metres: bigint }[], price: bigint, discount = 0n) {
  const gross = new Map(rolls.map((r) => [r.key, price]));
  const off = headerShares(rolls.map((r) => ({ key: r.key, net: price })), discount);
  return new Map(rolls.map((r) => [r.key, gross.get(r.key)! - (off.get(r.key) ?? 0n)]));
}

export function sliceNet(net: bigint, parts: { key: string; metres: bigint }[]) {
  return new Map(allocate(net, parts.map((p) => ({ key: p.key, weight: p.metres }))).map((r) => [r.key, r.amount]));
}

export function directSale(net: bigint, vat: bigint) {
  return { customer: net + vat, sales: net, vat, deferred: 0n };
}

export function invoiceBeforeControl(net: bigint, vat: bigint) {
  return { customer: net + vat, sales: 0n, vat, deferred: net };
}

export function recognizeControl(net: bigint) {
  return { deferred: net, sales: net };
}

export function invoiceAfterControl(net: bigint, vat: bigint) {
  return { unbilled: net + vat, sales: net, vat, customer: 0n };
}

export function billUnbilled(gross: bigint) {
  return { customer: gross, unbilled: gross, sales: 0n, vat: 0n };
}

export function customerAdvance(gross: bigint, vat: bigint) {
  return { bank: gross, advance: gross - vat, vat };
}

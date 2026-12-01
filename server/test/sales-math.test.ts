import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qty as q, qtyText } from '../src/trader/purchase-math.ts';
import { applyExit, billUnbilled, coverReceipt, customerAdvance, directSale, emptyCost, energyNets, exitCost, headerShares, invoiceAfterControl, invoiceBeforeControl, money, recognizeControl, returnPending, sliceNet, text } from '../src/trader/sales-math.ts';

const m = money;

test('a covered sale uses the live average and ignores the card', () => {
  const stock = { ...emptyCost(), quantity: q('100.00'), value: m('1100.00'), average: m('11.00'), lastActual: m('11.00') };
  const exit = exitCost(stock, q('20.00'), m('13.00'));
  assert.equal(exit.source, 'actual');
  assert.equal(text(exit.coveredCost), '220.00');
  assert.equal(exit.uncoveredCost, 0n);
});

test('an empty item keeps its last real average ahead of the card', () => {
  const stock = { ...emptyCost(), lastActual: m('11.00') };
  const exit = exitCost(stock, q('20.00'), m('13.00'));
  assert.equal(exit.source, 'last');
  assert.equal(text(exit.uncoveredCost), '220.00');
});

test('a new item uses the card estimate, and a missing source is refused', () => {
  const exit = exitCost(emptyCost(), q('20.00'), m('13.00'));
  assert.equal(exit.source, 'card');
  assert.equal(text(exit.uncoveredCost), '260.00');
  assert.throws(() => exitCost(emptyCost(), q('20.00'), null), /التكلفة التقديرية/);
});

test('receipts settle only the covered estimate, then a late cost follows the metres', () => {
  let state = applyExit(emptyCost(), q('20.00'), m('10.00'));
  assert.equal(text(state.pendingValue), '200.00');
  assert.equal(text(state.value), '-200.00');
  const first = coverReceipt(state, q('10.00'), m('120.00'));
  assert.equal(text(first.actualCogs), '120.00');
  assert.equal(text(first.estimateReleased), '100.00');
  assert.equal(text(first.state.pendingValue), '100.00');
  assert.equal(text(first.state.value), '-100.00');
  const second = coverReceipt(first.state, q('20.00'), m('240.00'));
  assert.equal(text(second.actualCogs), '120.00');
  assert.equal(text(second.state.pendingValue), '0.00');
  assert.equal(qtyText(second.state.quantity), '10.00');
  assert.equal(text(second.state.value), '120.00');
  assert.equal(text(m('240.00') + m('20.00')), '260.00');
  assert.equal(text(second.state.value + m('10.00')), '130.00');
});

test('changing the card does not reprice a pending sale, and a partial return keeps the rest', () => {
  const sold = applyExit(emptyCost(), q('20.00'), m('10.00'));
  const extra = exitCost(sold, q('1.00'), m('13.00'));
  assert.equal(extra.source, 'card');
  assert.equal(text(extra.uncoveredCost), '13.00');
  assert.equal(text(sold.pendingValue), '200.00');
  const back = returnPending(sold, q('5.00'));
  assert.equal(text(back.pendingValue), '150.00');
  assert.equal(qtyText(back.quantity), '-15.00');
});

test('a header discount and unequal rolls keep their own proceeds', () => {
  const shares = headerShares([{ key: 'A', net: m('200.00') }, { key: 'B', net: m('100.00') }], m('30.00'));
  assert.equal(text(shares.get('A')!), '20.00');
  assert.equal(text(shares.get('B')!), '10.00');
  const nets = energyNets([{ key: 'R40', metres: m('40.00') }, { key: 'R60', metres: m('60.00') }], m('150.00'));
  assert.equal(text(nets.get('R40')!), '150.00');
  assert.equal(text(nets.get('R60')!), '150.00');
  const half = sliceNet(nets.get('R40')!, [{ key: 'out', metres: m('20.00') }, { key: 'stay', metres: m('20.00') }]);
  assert.equal(text(half.get('out')!), '75.00');
  const returned = sliceNet(half.get('out')!, [{ key: 'back', metres: m('10.00') }, { key: 'kept', metres: m('10.00') }]);
  assert.equal(text(returned.get('back')!), '37.50');
  const discounted = energyNets([{ key: 'R40', metres: m('40.00') }, { key: 'R60', metres: m('60.00') }], m('150.00'), m('30.00'));
  assert.equal(text(discounted.get('R40')!), '135.00');
  assert.equal(text(sliceNet(discounted.get('R40')!, [{ key: 'out', metres: m('20.00') }, { key: 'stay', metres: m('20.00') }]).get('out')!), '67.50');
});

test('control, billing, and an advance do not recognize revenue twice', () => {
  const before = invoiceBeforeControl(m('1000.00'), m('150.00'));
  assert.equal(text(before.customer), '1150.00');
  assert.equal(text(before.deferred), '1000.00');
  assert.equal(before.sales, 0n);
  const first = recognizeControl(m('400.00'));
  const second = recognizeControl(m('600.00'));
  assert.equal(text(first.sales + second.sales), '1000.00');
  const after = invoiceAfterControl(m('200.00'), m('30.00'));
  const billed = billUnbilled(after.unbilled);
  assert.equal(billed.sales, 0n);
  assert.equal(billed.vat, 0n);
  assert.equal(text(billed.customer), '230.00');
  const advance = customerAdvance(m('575.00'), m('75.00'));
  assert.equal(text(advance.advance), '500.00');
  const sale = directSale(m('1000.00'), m('150.00'));
  assert.equal(text(sale.customer - advance.bank), '575.00');
  assert.equal(text(advance.vat + (sale.vat - advance.vat)), '150.00');
});

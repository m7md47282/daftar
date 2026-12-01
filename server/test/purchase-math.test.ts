import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ability, allocate, applyAdvanceLot, collectCredit, convert, crossSettle, financial, grossUp, issue, manual,
  money, offsetCredit, physical, planShares, rate, receive, revalue, rollSource, settlePayable, sourceAmount,
  splitExposure, taxConversion, text, turnoverCoverage, turnoverPlan, uniformMargin, withholding, qty, qtyText,
} from '../src/trader/purchase-math.ts';

const m = money;
// fabric quantities in the engine's unit (metre ten-thousandths)
const q = qty;
const A = { A: m('1500.00'), B: m('375.00') };
const shared = m('500.00');
const show = (rows: Map<string, bigint>) => [...rows.entries()].map(([k, v]) => `${k}:${text(v)}`).join(' ');

test('the six methods match the reference shares', () => {
  assert.equal(show(financial(A, shared)), 'A:400.00 B:100.00');
  assert.equal(show(physical({ A: m('500.00'), B: m('150.00') }, shared)), 'A:384.62 B:115.38');
  assert.equal(show(physical({ A: 10n, B: 5n }, shared)), 'A:333.33 B:166.67');
  assert.equal(show(ability({ A: m('2500.00'), B: m('750.00') }, A, shared)), 'A:363.64 B:136.36');
  assert.equal(show(uniformMargin({ A: m('2500.00'), B: m('750.00') }, A, shared)), 'A:326.92 B:173.08');
  assert.equal(show(manual({ A: m('350.00'), B: m('150.00') }, shared)), 'A:350.00 B:150.00');
  assert.throws(() => manual({ A: m('300.00'), B: m('100.00') }, shared), /لا يساوي المصدر/);
});

test('two shared sources and a mixed margin use one pool', () => {
  const both = uniformMargin({ A: m('2500.00'), B: m('750.00') }, A, m('700.00'));
  assert.equal(show(both), 'A:480.77 B:219.23');
  const freight = financial(A, m('500.00'));
  const insured = uniformMargin(
    { A: m('2500.00'), B: m('750.00') },
    { A: A.A + freight.get('A')!, B: A.B + freight.get('B')! },
    m('200.00'),
  );
  assert.equal(text(insured.get('A')!), '80.77');
  assert.equal(text(insured.get('B')!), '119.23');
  assert.equal(text(A.A + freight.get('A')! + insured.get('A')!), '1980.77');
  assert.equal(text(A.B + freight.get('B')! + insured.get('B')!), '594.23');
});

test('a negative margin share is refused', () => {
  assert.throws(() => uniformMargin({ A: m('1000.00'), B: m('10.00') }, { A: m('100.00'), B: m('100.00') }, m('100.00')), /سالبة/);
});

test('turnover planning does not add the clearance gap to inventory cost', () => {
  const plan = turnoverPlan({ shared: m('700.00'), clearanceQty: 3n, buy: m('75.00'), clearPrice: m('40.00'), regularValue: { A: m('1500.00'), B: m('150.00') } });
  assert.equal(text(plan.shortage), '105.00');
  assert.equal(text(plan.coverage), '805.00');
  assert.equal(text(plan.actual), '700.00');
  assert.equal([...plan.shares.values()].reduce((s, v) => s + v, 0n), plan.coverage);
  const one = turnoverPlan({ shared: m('500.00'), clearanceQty: 3n, buy: m('75.00'), clearPrice: m('40.00'), regularValue: { A: m('1500.00'), B: m('150.00') } });
  assert.equal(text(one.coverage), '605.00');
  assert.equal(text(one.shares.get('A')!), '550.00');
  assert.equal(text(one.shares.get('B')!), '55.00');
});

// BLOCK-03: the value is the received cost itself; the shown average never rebuilds it.
test('a full receipt keeps its cost as the stock value; the average is shown only', () => {
  const cases = [
    ['1900.00', '475.00', '3.80', '3.17', '2375.00', '0.00'],
    ['1884.62', '490.38', '3.77', '3.27', '2375.00', '0.00'],
    ['1833.33', '541.67', '3.67', '3.61', '2375.00', '0.00'],
    ['1863.64', '511.36', '3.73', '3.41', '2375.00', '0.00'],
    ['1826.92', '548.08', '3.65', '3.65', '2375.00', '0.00'],
    ['1850.00', '525.00', '3.70', '3.50', '2375.00', '0.00'],
  ];
  for (const [costA, costB, avgA, avgB, stock, rounding] of cases) {
    const a = receive({ quantity: 0n, value: 0n }, q('500.00'), m(costA));
    const b = receive({ quantity: 0n, value: 0n }, q('150.00'), m(costB));
    assert.equal(text(a.average), avgA, costA);
    assert.equal(text(b.average), avgB, costB);
    assert.equal(text(a.value + b.value), stock);
    assert.equal(text(a.rounding + b.rounding), rounding);
  }
});

test('an existing balance is not re-rounded before it joins the average', () => {
  const next = receive({ quantity: q('40.00'), value: m('400.40') }, q('60.00'), m('601.00'));
  assert.equal(text(next.average), '10.01');
  assert.equal(text(next.value), '1001.40');
  assert.equal(text(next.rounding), '0.00');
});

test('RCV-01 the shared example: 100 m at 1400 plus 91.44 m at 1554.98 is 2954.98, not 2955.83', () => {
  const next = receive({ quantity: q('100.00'), value: m('1400.00') }, q('91.44'), m('1554.98'));
  assert.equal(qtyText(next.quantity), '191.44');
  assert.equal(text(next.value), '2954.98');
  assert.equal(text(next.average), '15.44');
  assert.equal(text(next.rounding), '0.00');
  // issuing everything takes the kept value, so nothing is left for a rounding account
  const all = issue(next, next.quantity);
  assert.equal(text(all.cost), '2954.98');
  assert.equal(text(all.value), '0.00');
});

test('energy-priced rolls keep their own source before the company average', () => {
  const first = receive({ quantity: 0n, value: 0n }, q('40.00'), m('150.00'));
  assert.equal(text(first.average), '3.75');
  const sold = issue(first, q('20.00'));
  assert.equal(text(sold.cost), '75.00');
  const second = receive(sold, q('60.00'), m('150.00'));
  assert.equal(qtyText(second.quantity), '80.00');
  assert.equal(text(second.average), '2.81');
  assert.equal(text(second.value), '225.00');
  assert.equal(text(second.rounding), '0.00');
});

test('largest remainder keeps the source exact', () => {
  const rows = allocate(m('500.00'), [{ key: 'A', weight: m('500.00') }, { key: 'B', weight: m('150.00') }]);
  assert.equal(rows.reduce((s, r) => s + r.amount, 0n), m('500.00'));
});

const R = { A: m('2500.00'), B: m('750.00') };

test('a per-line method mix lands the same total either way', () => {
  const one = planShares({
    direct: A, revenue: R,
    pools: [
      { key: 'freight', amount: m('500.00'), method: 'financial' },
      { key: 'insurance', amount: m('200.00'), method: 'margin' },
    ],
  });
  assert.equal(show(one.bySource.get('freight')!), 'A:400.00 B:100.00');
  assert.equal(show(one.bySource.get('insurance')!), 'A:80.77 B:119.23');
  assert.equal(show(one.landed), 'A:1980.77 B:594.23');

  const other = planShares({
    direct: A, revenue: R,
    pools: [
      { key: 'insurance', amount: m('200.00'), method: 'financial' },
      { key: 'freight', amount: m('500.00'), method: 'margin' },
    ],
  });
  assert.equal(show(other.bySource.get('insurance')!), 'A:160.00 B:40.00');
  assert.equal(show(other.bySource.get('freight')!), 'A:320.77 B:179.23');
  assert.equal(show(other.landed), 'A:1980.77 B:594.23');
});

test('two sources in one margin group are measured once and split back exactly', () => {
  const plan = planShares({
    direct: A, revenue: R,
    pools: [
      { key: 'freight', amount: m('500.00'), method: 'margin' },
      { key: 'insurance', amount: m('200.00'), method: 'margin' },
    ],
  });
  assert.equal(show(plan.shares), 'A:480.77 B:219.23');
  assert.equal(show(plan.bySource.get('freight')!), 'A:343.41 B:156.59');
  assert.equal(show(plan.bySource.get('insurance')!), 'A:137.36 B:62.64');
  for (const [, row] of plan.bySource) assert.ok([...row.values()].reduce((s, v) => s + v, 0n) > 0n);
  assert.equal([...plan.bySource.get('freight')!.values()].reduce((s, v) => s + v, 0n), m('500.00'));
  assert.equal([...plan.bySource.get('insurance')!.values()].reduce((s, v) => s + v, 0n), m('200.00'));
  for (const item of ['A', 'B'] as const) {
    const down = [...plan.bySource.values()].reduce((s, row) => s + (row.get(item) ?? 0n), 0n);
    assert.equal(down, plan.shares.get(item));
  }
});

test('the clearance shortage is counted once over all the shared sources', () => {
  const plan = turnoverCoverage({
    shared: m('700.00'),
    clearance: [{ qty: 3n, buy: m('75.00'), clearPrice: m('40.00') }],
    regularValue: { A: m('1500.00'), B: m('150.00') },
  });
  assert.equal(text(plan.shortage), '105.00');
  assert.equal(text(plan.coverage), '805.00');
  assert.equal(text(plan.actual), '700.00');
  assert.equal([...plan.shares.values()].reduce((s, v) => s + v, 0n), plan.coverage);
});

test('the divisible source is the converted net plus its own non-recoverable tax', () => {
  const partial = sourceAmount({ net: m('1000.00'), tax: m('150.00'), recoverablePercent: 80n });
  assert.equal(text(partial.source), '1030.00');
  assert.equal(text(partial.recoverable), '120.00');
  assert.equal(text(partial.payable), '1150.00');
  assert.equal(text(receive({ quantity: 0n, value: 0n }, q('100.00'), partial.source).average), '10.30');

  const full = sourceAmount({ net: m('1000.00'), discount: m('100.00'), tax: m('135.00') });
  assert.equal(text(full.source), '900.00');
  assert.equal(text(full.recoverable), '135.00');
});

test('a tax conversion difference is not a realized exchange gain', () => {
  const now = taxConversion({ net: m('100.00'), tax: m('15.00'), fx: rate('4.10'), taxAmountBase: m('63.00') });
  assert.equal(text(now.baseNet), '410.00');
  assert.equal(text(now.baseTax), '63.00');
  assert.equal(text(now.payable), '471.50');
  assert.equal(text(now.difference), '-1.50');

  const paid = applyAdvanceLot(
    { original: m('115.00'), remainingOriginal: m('115.00'), carrying: m('471.50'), historical: m('471.50') },
    { original: m('115.00'), remainingOriginal: m('115.00'), carrying: m('460.00'), historical: m('460.00') },
    m('115.00'),
    { net: m('100.00'), recognizedNet: m('410.00'), rate: rate('4.00') },
  );
  assert.equal(text(paid.acquisitionAdjustment), '10.00');
  assert.equal(text(paid.taxConversion), '1.50');
  assert.equal(text(now.difference + -paid.taxConversion), '-3.00');
});

test('an advance fixes the acquisition base and the rest of the payable settles at its own rate', () => {
  const payable = { original: m('1000.00'), remainingOriginal: m('1000.00'), carrying: m('4100.00'), historical: m('4100.00') };
  const advance = { original: m('600.00'), remainingOriginal: m('600.00'), carrying: m('2400.00'), historical: m('2400.00') };
  const applied = applyAdvanceLot(payable, advance, m('600.00'));
  assert.equal(text(applied.apRemoved), '2460.00');
  assert.equal(text(applied.acquisitionAdjustment), '60.00');
  assert.equal(text(m('4100.00') - applied.acquisitionAdjustment), '4040.00');

  const rest = settlePayable(
    { original: m('1000.00'), remainingOriginal: m('400.00'), carrying: m('1640.00'), historical: m('1640.00') },
    m('400.00'), rate('4.15'),
  );
  assert.equal(text(rest.apRemoved), '1640.00');
  assert.equal(text(rest.cash), '1660.00');
  assert.equal(text(rest.fx), '20.00');
});

test('a credit lot collects, offsets and revalues on its own carrying value', () => {
  const credit = { original: m('100.00'), remainingOriginal: m('100.00'), carrying: m('410.00'), historical: m('410.00') };
  const cash = collectCredit(credit, m('100.00'), rate('4.00'));
  assert.equal(text(cash.creditRemoved), '410.00');
  assert.equal(text(cash.fx), '-10.00');

  const net = offsetCredit(
    { original: m('100.00'), remainingOriginal: m('100.00'), carrying: m('430.00'), historical: m('430.00') },
    credit, m('100.00'),
  );
  assert.equal(text(net.apRemoved), '430.00');
  assert.equal(text(net.creditRemoved), '410.00');
  assert.equal(text(net.fx), '20.00');

  const asOf = revalue({ remainingOriginal: m('400.00'), carrying: m('1640.00') }, rate('4.15'));
  assert.equal(text(asOf.carrying), '1660.00');
  assert.equal(text(asOf.difference), '20.00');
  assert.equal(text(revalue({ remainingOriginal: m('400.00'), carrying: asOf.carrying }, rate('4.15')).difference), '0.00');
});

test('two currencies settle on the documented amounts, not on equal units', () => {
  const closed = crossSettle({ apCarrying: m('375.00'), bankCarrying: m('360.00') });
  assert.equal(text(closed.fx), '15.00');

  const bank = settlePayable(
    { original: m('100.00'), remainingOriginal: m('100.00'), carrying: m('410.00'), historical: m('410.00') },
    m('100.00'), rate('4.00'),
    { original: m('100.00'), remainingOriginal: m('100.00'), carrying: m('395.00'), historical: m('395.00') },
  );
  assert.equal(text(bank.cash), '395.00');
  assert.equal(text(bank.fx), '15.00');
});

test('withholding is grossed up from an explicit rate and never a default', () => {
  const up = grossUp({ netToSupplier: m('950.00'), ratePpm: 50_000n });
  assert.equal(text(up.gross), '1000.00');
  assert.equal(text(up.tax), '50.00');
  const down = withholding({ gross: m('1000.00'), ratePpm: 50_000n });
  assert.equal(text(down.tax), '50.00');
  assert.equal(text(down.cash), '950.00');
  assert.throws(() => withholding({ gross: m('1000.00'), ratePpm: 0n }), /بين صفر وواحد/);
});

test('a fixed roll price survives a shorter measurement', () => {
  const measured = rollSource({ reason: 'measured', source: m('150.00'), expected: q('50.00'), actual: q('48.00') });
  assert.equal(text(measured.source), '150.00');
  const stock = receive({ quantity: 0n, value: 0n }, measured.quantity, measured.source);
  assert.equal(text(stock.average), '3.13');
  assert.equal(text(stock.value), '150.00');
  assert.equal(text(stock.rounding), '0.00');

  const free = rollSource({ reason: 'free', source: m('150.00'), expected: q('50.00'), actual: q('53.00') });
  assert.equal(text(free.source), '150.00');
  const billable = rollSource({ reason: 'billable', source: m('150.00'), expected: q('50.00'), actual: q('53.00'), extraPrice: m('3.00') });
  assert.equal(text(billable.source), '159.00');
  assert.equal(text(billable.extra), '9.00');
  assert.throws(() => rollSource({ reason: 'billable', source: m('150.00'), expected: q('50.00'), actual: q('53.00') }), /تحتاج سعرًا/);
});

test('a later cost follows the exposure the metres are in now', () => {
  const first = splitExposure(m('1000.00'), [{ key: 'loss', weight: m('20.00') }, { key: 'stock', weight: m('80.00') }]);
  assert.equal(text(first.get('stock')!), '800.00');
  const late = splitExposure(m('100.00'), [{ key: 'loss', weight: m('20.00') }, { key: 'stock', weight: m('80.00') }]);
  assert.equal(text(first.get('stock')! + late.get('stock')!), '880.00');
  assert.equal(text(first.get('loss')! + late.get('loss')!), '220.00');
});

test('a rate is read to six places and never defaults to one', () => {
  assert.equal(rate('4.1'), 4_100_000n);
  assert.equal(text(convert(m('100.00'), rate('3.750125'))), '375.01');
  assert.throws(() => rate(''), /سعر الصرف/);
  assert.throws(() => rate('0'), /سعر الصرف/);
  assert.throws(() => rate('4.1234567'), /ست خانات/);
});

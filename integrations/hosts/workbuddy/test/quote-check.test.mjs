import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../kiwi-merchant-buddy/experts/kiwi-catalog-assistant-0.1.9/skills/kiwi-quote-check/scripts/check.mjs';

const offer = {
  qty: 60, price: '29', ship: '20', moq: 10, stock: 60,
  validThrough: '2026-12-12', asOf: '2026-12-12',
  tiers: [{ min: 100, price: '24' }, { min: 50, price: '26' }, { min: 20, price: '28' }],
};

test('whole-order break, inclusive last day, no side effects', () => {
  assert.deepEqual(check(offer), {
    draft: true, matched: 50, unitPrice: '26.00', goods: '1560.00', total: '1580.00', checks: [],
  });
  assert.equal(check({...offer, qty: 50}).matched, 50);
  assert.equal(check({...offer, qty: 19}).unitPrice, '29.00');
});

test('missing freight/stock are not treated as free/unavailable', () => {
  const partial = check({qty: 3, price: '0.10'});
  assert.equal(partial.goods, '0.30');
  assert.equal(partial.total, null);
  assert.deepEqual(partial.checks, ['库存待核实', '有效期待核实', '运费待核实']);
  const zero = check({...offer, stock: 0, ship: '0'});
  assert.equal(zero.total, zero.goods);
  assert.deepEqual(zero.checks, ['库存不足']);
});

test('expiry, minimum, zero and manual checks accumulate, private columns stay out', () => {
  const draft = check({...offer, price: '0', qty: 1, manual: true, asOf: '2026-12-13', cost: 'private'});
  assert.deepEqual(draft.checks, ['零价请确认', '未达起订量', '已过有效期', '店主要求人工复核']);
  assert.equal(JSON.stringify(draft).includes('private'), false);
});

test('rejects ambiguous or invalid sheet values without rounding', () => {
  for (const patch of [
    {qty: 0}, {stock: -1}, {moq: 1.2}, {price: '0.001'}, {ship: '-1'}, {price: 9.99},
    {asOf: '2026-02-29'}, {tiers: [offer.tiers[0], offer.tiers[0]]}, {tiers: [{min: 500,price: ''}]},
  ]) assert.throws(() => check({...offer, ...patch}));
});

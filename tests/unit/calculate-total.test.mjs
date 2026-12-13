import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculateTotal } from '../../src/functions/calculate-total/index.mjs';
import { fromCents, toCents } from '../../src/shared/money.mjs';

const line = (productId, quantity, unitPrice) => ({ productId, quantity, unitPrice });

describe('calculateTotal', () => {
  it('sample order ORD-1001: 2 x 120 + 300 = 540, -10% = 486, +15 express = 501', () => {
    const result = calculateTotal({
      deliveryType: 'EXPRESS',
      items: [line('P100', 2, '120.00'), line('P200', 1, '300.00')],
    });
    assert.deepEqual(result, {
      subtotal: '540.00',
      discount: '54.00',
      deliveryFee: '15.00',
      total: '501.00',
      discountApplied: true,
    });
  });

  it('exactly $500.00 does not get the discount (strictly greater than)', () => {
    const result = calculateTotal({ deliveryType: 'STANDARD', items: [line('P200', 1, '500.00')] });
    assert.equal(result.discountApplied, false);
    assert.equal(result.discount, '0.00');
    assert.equal(result.total, '500.00');
  });

  it('$500.01 gets the discount', () => {
    const result = calculateTotal({ deliveryType: 'STANDARD', items: [line('P200', 1, '500.01')] });
    assert.equal(result.discountApplied, true);
    assert.equal(result.discount, '50.00'); // 50.001 rounded to the nearest cent
    assert.equal(result.total, '450.01');
  });

  it('the express fee is not discounted and does not count towards the $500 threshold', () => {
    // 490 + 15 = 505 would cross $500 if the fee counted; it must not.
    const result = calculateTotal({ deliveryType: 'EXPRESS', items: [line('P1', 1, '490.00')] });
    assert.equal(result.discountApplied, false);
    assert.equal(result.total, '505.00');
  });

  it('standard delivery is free', () => {
    const result = calculateTotal({ deliveryType: 'STANDARD', items: [line('P100', 1, '120.00')] });
    assert.equal(result.deliveryFee, '0.00');
    assert.equal(result.total, '120.00');
  });

  it('rounds the discount to the nearest cent, half up', () => {
    // 10% of 555.55 = 55.555 -> 55.56
    const result = calculateTotal({ deliveryType: 'STANDARD', items: [line('P1', 1, '555.55')] });
    assert.equal(result.discount, '55.56');
    assert.equal(result.total, '499.99');
  });

  it('has no floating point drift: 3 x 0.10 = 0.30', () => {
    const result = calculateTotal({ deliveryType: 'STANDARD', items: [line('P1', 3, '0.10')] });
    assert.equal(result.subtotal, '0.30');
  });

  it('throws InvalidInputError for broken input (a workflow bug, not a rejection)', () => {
    assert.throws(() => calculateTotal({ deliveryType: 'EXPRESS', items: [] }), { name: 'InvalidInputError' });
    assert.throws(() => calculateTotal({ deliveryType: 'BOAT', items: [line('P1', 1, '1.00')] }), {
      name: 'InvalidInputError',
    });
    assert.throws(() => calculateTotal({ deliveryType: 'EXPRESS', items: [line('P1', 1, 'abc')] }), {
      name: 'InvalidInputError',
    });
  });
});

describe('money helpers', () => {
  it('converts between strings and cents', () => {
    assert.equal(toCents('120.00'), 12000);
    assert.equal(toCents('120.5'), 12050);
    assert.equal(toCents(120.5), 12050);
    assert.equal(fromCents(12050), '120.50');
    assert.equal(fromCents(5), '0.05');
  });

  it('rejects negative and malformed amounts', () => {
    assert.throws(() => toCents('-1.00'), { name: 'InvalidInputError' });
    assert.throws(() => toCents('1.234'), { name: 'InvalidInputError' });
    assert.throws(() => fromCents(-1), { name: 'InvalidInputError' });
  });
});

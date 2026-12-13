import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateOrder } from '../../src/functions/validate-order/index.mjs';

// The sample order from the assignment text.
const sampleOrder = () => ({
  orderId: 'ORD-1001',
  customerId: 'CUST-101',
  items: [
    { productId: 'P100', quantity: 2 },
    { productId: 'P200', quantity: 1 },
  ],
  paymentMethod: 'CREDIT_CARD',
  deliveryType: 'EXPRESS',
});

const fieldsOf = (result) => result.errors.map((e) => e.field);

describe('validateOrder', () => {
  it('accepts the sample order from the assignment and fills defaults', () => {
    const result = validateOrder(sampleOrder());
    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.equal(result.order.paymentScenario, 'SUCCESS');
    assert.equal(result.order.notificationScenario, 'SUCCESS');
    assert.equal(result.order.items.length, 2);
  });

  it('keeps test scenario fields when they are valid', () => {
    const result = validateOrder({ ...sampleOrder(), paymentScenario: 'TEMP_FAIL_ONCE' });
    assert.equal(result.valid, true);
    assert.equal(result.order.paymentScenario, 'TEMP_FAIL_ONCE');
  });

  it('ignores unknown extra fields (students may extend the structure)', () => {
    const result = validateOrder({ ...sampleOrder(), giftMessage: 'Happy birthday' });
    assert.equal(result.valid, true);
    assert.equal('giftMessage' in result.order, false);
  });

  it('rejects input that is not an object', () => {
    for (const input of [null, undefined, 'text', 42, []]) {
      const result = validateOrder(input);
      assert.equal(result.valid, false, `input ${JSON.stringify(input)}`);
      assert.deepEqual(fieldsOf(result), ['order']);
    }
  });

  it('rejects malformed ids', () => {
    const result = validateOrder({ ...sampleOrder(), orderId: '1001', customerId: 'C101' });
    assert.equal(result.valid, false);
    assert.deepEqual(fieldsOf(result), ['orderId', 'customerId']);
  });

  it('rejects an empty item list and a list longer than 50', () => {
    assert.deepEqual(fieldsOf(validateOrder({ ...sampleOrder(), items: [] })), ['items']);
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ productId: `P${i}`, quantity: 1 }));
    assert.deepEqual(fieldsOf(validateOrder({ ...sampleOrder(), items: tooMany })), ['items']);
  });

  it('rejects quantities that are zero, negative, fractional, too large or strings', () => {
    for (const quantity of [0, -1, 2.5, 101, '2']) {
      const order = { ...sampleOrder(), items: [{ productId: 'P100', quantity }] };
      const result = validateOrder(order);
      assert.equal(result.valid, false, `quantity ${JSON.stringify(quantity)}`);
      assert.deepEqual(fieldsOf(result), ['items[0].quantity']);
    }
  });

  it('rejects the same product appearing twice', () => {
    const order = {
      ...sampleOrder(),
      items: [
        { productId: 'P100', quantity: 1 },
        { productId: 'P100', quantity: 2 },
      ],
    };
    assert.deepEqual(fieldsOf(validateOrder(order)), ['items[1].productId']);
  });

  it('rejects unknown payment method and delivery type', () => {
    const order = { ...sampleOrder(), paymentMethod: 'CASH', deliveryType: 'DRONE' };
    assert.deepEqual(fieldsOf(validateOrder(order)), ['paymentMethod', 'deliveryType']);
  });

  it('rejects an unknown test scenario value', () => {
    const order = { ...sampleOrder(), paymentScenario: 'SOMETIMES' };
    assert.deepEqual(fieldsOf(validateOrder(order)), ['paymentScenario']);
  });

  it('collects all errors instead of stopping at the first one', () => {
    const result = validateOrder({ orderId: 'ORD-1', items: 'none' });
    assert.equal(result.valid, false);
    assert.deepEqual(fieldsOf(result), ['customerId', 'items', 'paymentMethod', 'deliveryType']);
    assert.equal(result.order, null);
  });
});

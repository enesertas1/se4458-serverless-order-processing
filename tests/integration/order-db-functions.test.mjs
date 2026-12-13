// Integration tests: the real SQL of each database function, run against an
// embedded PostgreSQL as the least-privilege `order_app` role.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { checkCustomer } from '../../src/functions/check-customer/index.mjs';
import { checkItem } from '../../src/functions/check-item/index.mjs';
import { registerOrder } from '../../src/functions/register-order/index.mjs';
import { rejectOrder } from '../../src/functions/reject-order/index.mjs';
import { releaseInventory } from '../../src/functions/release-inventory/index.mjs';
import { reserveInventory } from '../../src/functions/reserve-inventory/index.mjs';
import { isTransientDbError } from '../../src/shared/db.mjs';
import { createTestDb } from '../helpers/test-db.mjs';

let t; // test database
beforeEach(async () => { t = await createTestDb(); });
afterEach(async () => { await t.close(); });

const register = (orderId, customerId = 'CUST-101', executionId = `exec-${orderId}`) =>
  registerOrder(t.db, { orderId, customerId, s3Key: `orders/incoming/${orderId}.json`, executionId });

const sampleItems = [
  { productId: 'P200', quantity: 1 }, // deliberately unsorted: P200 before P100
  { productId: 'P100', quantity: 2 },
];
const reserve = (orderId, items = sampleItems) =>
  reserveInventory(t.db, { orderId, items, paymentMethod: 'CREDIT_CARD', deliveryType: 'EXPRESS' });

describe('registerOrder (idempotency, D12)', () => {
  it('records a new order as RECEIVED', async () => {
    assert.deepEqual(await register('ORD-1001'), { duplicate: false });
    assert.equal((await t.order('ORD-1001')).status, 'RECEIVED');
  });

  it('treats a retry of the same execution as a resume, not a duplicate', async () => {
    await register('ORD-1001');
    assert.deepEqual(await register('ORD-1001'), { duplicate: false, resumed: true });
  });

  it('detects a duplicate submission from another execution (T8)', async () => {
    await register('ORD-1001');
    const result = await register('ORD-1001', 'CUST-101', 'exec-second-upload');
    assert.equal(result.duplicate, true);
    assert.equal(result.existingStatus, 'RECEIVED');
  });

  it('stores an order even when customerId is missing or not a string (A2)', async () => {
    await registerOrder(t.db, { orderId: 'ORD-2', customerId: 42, s3Key: 'k', executionId: 'e' });
    assert.equal((await t.order('ORD-2')).customer_id, null);
  });

  it('refuses an unusable orderId', async () => {
    await assert.rejects(
      registerOrder(t.db, { orderId: 'X'.repeat(65), s3Key: 'k', executionId: 'e' }),
      { name: 'InvalidInputError' },
    );
  });
});

describe('checkCustomer', () => {
  it('active customer is eligible', async () => {
    assert.deepEqual(await checkCustomer(t.db, { customerId: 'CUST-101' }), {
      customerId: 'CUST-101', exists: true, status: 'ACTIVE', eligible: true,
    });
  });
  it('blocked customer is not eligible (T4)', async () => {
    const r = await checkCustomer(t.db, { customerId: 'CUST-666' });
    assert.equal(r.exists, true);
    assert.equal(r.eligible, false);
  });
  it('unknown customer does not exist', async () => {
    assert.equal((await checkCustomer(t.db, { customerId: 'CUST-999' })).exists, false);
  });
});

describe('checkItem (non-locking pre-check)', () => {
  it('reports sufficient stock', async () => {
    assert.deepEqual(await checkItem(t.db, { productId: 'P100', quantity: 2 }), {
      productId: 'P100', quantity: 2, exists: true, available: 50, sufficient: true,
    });
  });
  it('reports insufficient stock (T3)', async () => {
    assert.equal((await checkItem(t.db, { productId: 'P400', quantity: 1 })).sufficient, false);
  });
  it('reports an unknown product', async () => {
    assert.equal((await checkItem(t.db, { productId: 'P999', quantity: 1 })).exists, false);
  });
  it('counts reserved units as unavailable', async () => {
    await register('ORD-1');
    await reserve('ORD-1', [{ productId: 'P300', quantity: 1 }]);
    assert.equal((await checkItem(t.db, { productId: 'P300', quantity: 1 })).available, 0);
  });
});

describe('reserveInventory (D10, D11)', () => {
  it('reserves all items, snapshots prices and moves the order to RESERVED', async () => {
    await register('ORD-1001');
    const result = await reserve('ORD-1001');
    assert.deepEqual(result.items, [
      { productId: 'P100', quantity: 2, unitPrice: '120.00' },
      { productId: 'P200', quantity: 1, unitPrice: '300.00' },
    ]);
    assert.equal((await t.product('P100')).reserved_quantity, 2);
    assert.equal((await t.product('P200')).reserved_quantity, 1);
    assert.equal((await t.product('P100')).stock_quantity, 50, 'stock itself only drops at commit');
    const o = await t.order('ORD-1001');
    assert.equal(o.status, 'RESERVED');
    assert.equal(o.delivery_type, 'EXPRESS');
  });

  it('is safe to retry: a second call does not reserve twice', async () => {
    await register('ORD-1001');
    await reserve('ORD-1001');
    const again = await reserve('ORD-1001');
    assert.equal(again.alreadyReserved, true);
    assert.equal(again.items.length, 2);
    assert.equal((await t.product('P100')).reserved_quantity, 2);
  });

  it('last unit: only the first order gets it, and the loser keeps nothing reserved', async () => {
    await register('ORD-A');
    await register('ORD-B', 'CUST-102');
    await reserve('ORD-A', [{ productId: 'P300', quantity: 1 }]);
    await assert.rejects(
      reserve('ORD-B', [{ productId: 'P100', quantity: 1 }, { productId: 'P300', quantity: 1 }]),
      { name: 'OutOfStockError' },
    );
    // P100 was reserved first inside ORD-B's transaction, then rolled back:
    assert.equal((await t.product('P100')).reserved_quantity, 0, 'no partial reservation');
    assert.equal((await t.product('P300')).reserved_quantity, 1);
    assert.equal((await t.order('ORD-B')).status, 'RECEIVED');
  });

  it('historical prices do not change when the product price changes (T10)', async () => {
    await register('ORD-1001');
    await reserve('ORD-1001');
    await t.admin(`UPDATE products SET unit_price = 350.00 WHERE product_id = 'P200'`);
    const { rows } = await t.admin(
      `SELECT unit_price_at_purchase FROM order_items WHERE order_id = 'ORD-1001' AND product_id = 'P200'`,
    );
    assert.equal(rows[0].unit_price_at_purchase, '300.00');
  });
});

describe('releaseInventory (compensation)', () => {
  it('gives reserved stock back exactly once', async () => {
    await register('ORD-1001');
    await reserve('ORD-1001');
    assert.equal((await releaseInventory(t.db, { orderId: 'ORD-1001' })).released, true);
    assert.equal((await t.product('P100')).reserved_quantity, 0);
    assert.deepEqual(await releaseInventory(t.db, { orderId: 'ORD-1001' }), { released: false });
    assert.equal((await t.product('P100')).reserved_quantity, 0, 'retry did not release twice');
  });

  it('does nothing for an order that was never reserved', async () => {
    await register('ORD-1');
    assert.deepEqual(await releaseInventory(t.db, { orderId: 'ORD-1' }), { released: false });
  });
});

describe('rejectOrder (with outbox notification)', () => {
  it('rejects with a reason and queues a notification for a known customer', async () => {
    await register('ORD-9', 'CUST-666');
    const r = await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'CUSTOMER_BLOCKED' });
    assert.deepEqual(r, { orderId: 'ORD-9', status: 'REJECTED', reason: 'CUSTOMER_BLOCKED', notification: 'PENDING' });
    const o = await t.order('ORD-9');
    assert.equal(o.rejection_reason, 'CUSTOMER_BLOCKED');
    assert.ok(o.processed_at, 'final orders get a processing timestamp');
  });

  it('skips the notification when the customer is unknown (A7)', async () => {
    await register('ORD-9', 'CUST-999');
    const r = await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'UNKNOWN_CUSTOMER' });
    assert.equal(r.notification, 'SKIPPED');
  });

  it('refuses to reject while stock is still reserved, then works after release', async () => {
    await register('ORD-1001');
    await reserve('ORD-1001');
    await assert.rejects(rejectOrder(t.db, { orderId: 'ORD-1001', reason: 'PAYMENT_DECLINED' }), {
      name: 'InvalidInputError',
    });
    await releaseInventory(t.db, { orderId: 'ORD-1001' });
    assert.equal((await rejectOrder(t.db, { orderId: 'ORD-1001', reason: 'PAYMENT_DECLINED' })).status, 'REJECTED');
  });

  it('is idempotent: rejecting twice returns the stored result', async () => {
    await register('ORD-9', 'CUST-666');
    await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'CUSTOMER_BLOCKED' });
    const again = await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'CUSTOMER_BLOCKED' });
    assert.equal(again.notification, 'PENDING');
    const { rows } = await t.admin(`SELECT count(*)::int AS n FROM notifications WHERE order_id = 'ORD-9'`);
    assert.equal(rows[0].n, 1);
  });

  it('refuses an unknown reason code', async () => {
    await register('ORD-9');
    await assert.rejects(rejectOrder(t.db, { orderId: 'ORD-9', reason: 'BAD_MOOD' }), { name: 'InvalidInputError' });
  });
});

describe('transient error classification', () => {
  it('marks deadlocks, lock timeouts and connection errors as retryable', () => {
    for (const code of ['40P01', '55P03', '53300', 'ECONNRESET']) assert.equal(isTransientDbError({ code }), true, code);
    assert.equal(isTransientDbError({ code: '23505', message: 'duplicate key' }), false);
  });
});

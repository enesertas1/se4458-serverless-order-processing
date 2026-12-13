// Integration tests for payment, finalization, notification and reporting,
// plus end-to-end runs that call the functions in the same order as the
// order processing state machine.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { calculateTotal } from '../../src/functions/calculate-total/index.mjs';
import { finalizeOrder } from '../../src/functions/finalize-order/index.mjs';
import { generateReport } from '../../src/functions/generate-report/index.mjs';
import { processPayment } from '../../src/functions/process-payment/index.mjs';
import { registerOrder } from '../../src/functions/register-order/index.mjs';
import { rejectOrder } from '../../src/functions/reject-order/index.mjs';
import { releaseInventory } from '../../src/functions/release-inventory/index.mjs';
import { reserveInventory } from '../../src/functions/reserve-inventory/index.mjs';
import { sendNotification } from '../../src/functions/send-notification/index.mjs';
import { createTestDb } from '../helpers/test-db.mjs';

let t;
beforeEach(async () => { t = await createTestDb(); });
afterEach(async () => { await t.close(); });

const ITEMS = [{ productId: 'P100', quantity: 2 }, { productId: 'P200', quantity: 1 }];

/** Bring an order to RESERVED and return its calculated amounts. */
async function reserved(orderId, items = ITEMS) {
  await registerOrder(t.db, { orderId, customerId: 'CUST-101', s3Key: 'k', executionId: `exec-${orderId}` });
  const r = await reserveInventory(t.db, { orderId, items, paymentMethod: 'CREDIT_CARD', deliveryType: 'EXPRESS' });
  return calculateTotal({ items: r.items, deliveryType: 'EXPRESS' });
}

const pay = (orderId, amount, paymentScenario = 'SUCCESS') =>
  processPayment(t.db, { orderId, amount, paymentMethod: 'CREDIT_CARD', paymentScenario });

const payment = async (orderId) =>
  (await t.admin('SELECT * FROM payments WHERE order_id = $1', [orderId])).rows[0];

describe('processPayment', () => {
  it('succeeds, records the payment and moves the order to PAID', async () => {
    const amounts = await reserved('ORD-1001');
    const r = await pay('ORD-1001', amounts.total);
    assert.equal(r.status, 'SUCCEEDED');
    assert.match(r.transactionRef, /^SIM-/);
    assert.equal((await t.order('ORD-1001')).status, 'PAID');
    assert.equal((await payment('ORD-1001')).amount, '501.00');
  });

  it('never charges twice: a repeated call returns the existing payment (T8)', async () => {
    const amounts = await reserved('ORD-1001');
    const first = await pay('ORD-1001', amounts.total);
    const second = await pay('ORD-1001', amounts.total);
    assert.equal(second.alreadyPaid, true);
    assert.equal(second.transactionRef, first.transactionRef);
    assert.equal((await payment('ORD-1001')).attempts, 1);
  });

  it('TEMP_FAIL_ONCE: first attempt fails temporarily, the retry succeeds (T6)', async () => {
    const amounts = await reserved('ORD-1001');
    await assert.rejects(pay('ORD-1001', amounts.total, 'TEMP_FAIL_ONCE'), { name: 'PaymentTemporaryError' });
    const retry = await pay('ORD-1001', amounts.total, 'TEMP_FAIL_ONCE');
    assert.equal(retry.status, 'SUCCEEDED');
    assert.equal(retry.attempts, 2);
  });

  it('PERMANENT_FAIL: declined, payment FAILED, and stays declined on repeat (T7)', async () => {
    const amounts = await reserved('ORD-1001');
    await assert.rejects(pay('ORD-1001', amounts.total, 'PERMANENT_FAIL'), { name: 'PaymentPermanentError' });
    await assert.rejects(pay('ORD-1001', amounts.total, 'SUCCESS'), { name: 'PaymentPermanentError' });
    const p = await payment('ORD-1001');
    assert.equal(p.status, 'FAILED');
    assert.equal(p.failure_reason, 'CARD_DECLINED');
    assert.equal((await t.order('ORD-1001')).status, 'RESERVED');
  });
});

describe('finalizeOrder', () => {
  it('commits stock, confirms the order and queues the notification in one step (T9)', async () => {
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    const r = await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    assert.equal(r.status, 'CONFIRMED');
    const p100 = await t.product('P100');
    assert.equal(p100.stock_quantity, 48);
    assert.equal(p100.reserved_quantity, 0);
    assert.equal((await t.product('P200')).stock_quantity, 19);
    const o = await t.order('ORD-1001');
    assert.equal(o.total_amount, '501.00');
    assert.ok(o.processed_at);
  });

  it('is idempotent: a retry does not reduce stock again', async () => {
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    const again = await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    assert.equal(again.alreadyConfirmed, true);
    assert.equal((await t.product('P100')).stock_quantity, 48);
  });

  it('refuses to confirm an order that was not paid', async () => {
    const amounts = await reserved('ORD-1001');
    await assert.rejects(finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts }), { name: 'InvalidInputError' });
  });
});

describe('sendNotification', () => {
  it('sends once and does not resend', async () => {
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    assert.equal((await sendNotification(t.db, { orderId: 'ORD-1001', outcome: 'CONFIRMED' })).status, 'SENT');
    assert.equal((await sendNotification(t.db, { orderId: 'ORD-1001', outcome: 'CONFIRMED' })).alreadySent, true);
  });

  it('a notification failure leaves the order CONFIRMED and the payment untouched (A6)', async () => {
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    await assert.rejects(
      sendNotification(t.db, { orderId: 'ORD-1001', outcome: 'CONFIRMED', notificationScenario: 'FAIL' }),
      { name: 'NotificationError' },
    );
    assert.equal((await t.order('ORD-1001')).status, 'CONFIRMED');
    assert.equal((await payment('ORD-1001')).attempts, 1);
    const { rows } = await t.admin(`SELECT status FROM notifications WHERE order_id = 'ORD-1001'`);
    assert.equal(rows[0].status, 'FAILED');
  });

  it('skips when there is nobody to notify', async () => {
    await registerOrder(t.db, { orderId: 'ORD-9', customerId: 'CUST-999', s3Key: 'k', executionId: 'e' });
    await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'UNKNOWN_CUSTOMER' });
    assert.equal((await sendNotification(t.db, { orderId: 'ORD-9', outcome: 'REJECTED' })).status, 'SKIPPED');
  });
});

describe('end-to-end through the functions (same order as the state machine)', () => {
  it('T1 + T5 + T9: valid multi-product order is confirmed, persisted and inventory updated', async () => {
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    await sendNotification(t.db, { orderId: 'ORD-1001', outcome: 'CONFIRMED' });
    const o = await t.order('ORD-1001');
    assert.deepEqual(
      [o.status, o.subtotal, o.discount, o.delivery_fee, o.total_amount],
      ['CONFIRMED', '540.00', '54.00', '15.00', '501.00'],
    );
    const { rows } = await t.admin(`SELECT count(*)::int AS n FROM order_items WHERE order_id = 'ORD-1001'`);
    assert.equal(rows[0].n, 2);
  });

  it('T7: permanent payment failure releases stock and rejects the order', async () => {
    const amounts = await reserved('ORD-1001');
    await assert.rejects(pay('ORD-1001', amounts.total, 'PERMANENT_FAIL'));
    await releaseInventory(t.db, { orderId: 'ORD-1001' });
    await rejectOrder(t.db, { orderId: 'ORD-1001', reason: 'PAYMENT_DECLINED' });
    assert.equal((await t.order('ORD-1001')).status, 'REJECTED');
    assert.equal((await t.product('P100')).reserved_quantity, 0);
    assert.equal((await t.product('P100')).stock_quantity, 50, 'stock unchanged');
  });

  it('retries exhausted on a temporary failure: payment closed as FAILED, order rejected', async () => {
    const amounts = await reserved('ORD-1001');
    for (let i = 0; i < 4; i++) {
      await assert.rejects(pay('ORD-1001', amounts.total, 'TEMP_FAIL_ALWAYS'), { name: 'PaymentTemporaryError' });
    }
    await releaseInventory(t.db, { orderId: 'ORD-1001' });
    await rejectOrder(t.db, { orderId: 'ORD-1001', reason: 'PAYMENT_UNAVAILABLE' });
    const p = await payment('ORD-1001');
    assert.equal(p.status, 'FAILED');
    assert.equal(p.attempts, 4);
  });
});

describe('generateReport (as report_reader)', () => {
  it('summarises final orders in the period, including the rejection breakdown (T11)', async () => {
    // Prepare data as order_app: one confirmed and one rejected order.
    const amounts = await reserved('ORD-1001');
    await pay('ORD-1001', amounts.total);
    await finalizeOrder(t.db, { orderId: 'ORD-1001', ...amounts });
    await registerOrder(t.db, { orderId: 'ORD-9', customerId: 'CUST-666', s3Key: 'k', executionId: 'e9' });
    await rejectOrder(t.db, { orderId: 'ORD-9', reason: 'CUSTOMER_BLOCKED' });
    await registerOrder(t.db, { orderId: 'ORD-10', customerId: 'CUST-101', s3Key: 'k', executionId: 'e10' }); // in flight
    await t.admin(`UPDATE orders SET processed_at = '2026-12-14T12:02:00Z' WHERE order_id IN ('ORD-1001', 'ORD-9')`);

    // Run the report with the least-privilege reporting role on the same data.
    const result = await withRole(t, 'report_reader', () =>
      generateReport(t.db, { scheduledTime: '2026-12-14T12:07:31Z', periodMinutes: 5 }),
    );
    assert.equal(result.reportKey, 'reports/5min/2026-12-14T12-05-00Z.json');
    const r = result.report;
    assert.equal(r.periodStart, '2026-12-14T12:00:00.000Z');
    assert.equal(r.periodEnd, '2026-12-14T12:05:00.000Z');
    assert.equal(r.totalProcessedOrders, 2, 'in-flight ORD-10 not counted');
    assert.equal(r.successfulOrders, 1);
    assert.equal(r.rejectedOrders, 1);
    assert.equal(r.totalRevenue, '501.00');
    assert.deepEqual(r.rejectionsByReason, { CUSTOMER_BLOCKED: 1 });
    assert.equal(r.noOrders, false);
  });

  it('produces a zero report for an empty period (A11)', async () => {
    const { report } = await withRole(t, 'report_reader', () =>
      generateReport(t.db, { scheduledTime: '2026-12-14T03:00:10Z', periodMinutes: 5 }),
    );
    assert.equal(report.totalProcessedOrders, 0);
    assert.equal(report.totalRevenue, '0.00');
    assert.equal(report.noOrders, true);
  });
});

/** Run fn while the session uses another database role, then switch back to order_app. */
async function withRole(testDb, role, fn) {
  await testDb.db.query('RESET ROLE');
  await testDb.db.query(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await testDb.db.query('RESET ROLE');
    await testDb.db.query('SET ROLE order_app');
  }
}

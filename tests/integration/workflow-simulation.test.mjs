// End-to-end tests of the REAL state machine definitions (statemachines/*.asl.json):
// a local ASL interpreter walks the states, evaluates the JSONata expressions and
// calls the real function code against an embedded PostgreSQL.
// Each test corresponds to a mandatory scenario (T1-T11) or a documented assumption.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { calculateTotal } from '../../src/functions/calculate-total/index.mjs';
import { checkPaymentStatus } from '../../src/functions/check-payment-status/index.mjs';
import { checkCustomer } from '../../src/functions/check-customer/index.mjs';
import { checkItem } from '../../src/functions/check-item/index.mjs';
import { finalizeOrder } from '../../src/functions/finalize-order/index.mjs';
import { generateReport } from '../../src/functions/generate-report/index.mjs';
import { loadOrder } from '../../src/functions/load-order/index.mjs';
import { processPayment } from '../../src/functions/process-payment/index.mjs';
import { registerOrder } from '../../src/functions/register-order/index.mjs';
import { rejectOrder } from '../../src/functions/reject-order/index.mjs';
import { releaseInventory } from '../../src/functions/release-inventory/index.mjs';
import { reserveInventory } from '../../src/functions/reserve-inventory/index.mjs';
import { sendNotification } from '../../src/functions/send-notification/index.mjs';
import { validateOrder } from '../../src/functions/validate-order/index.mjs';
import { AslSimulator } from '../helpers/asl-simulator.mjs';
import { createTestDb } from '../helpers/test-db.mjs';

const repo = new URL('../../', import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, repo), 'utf8'));
const orderMachine = readJson('statemachines/order-processing.asl.json');
const reportMachine = readJson('statemachines/reporting.asl.json');
const orderFile = (name) => readFileSync(new URL(`events/orders/${name}`, repo), 'utf8');

let t;
let s3; // in-memory S3: key -> text
let executions;
let paymentFault; // optional fault injection for the payment Lambda (D16 tests)
beforeEach(async () => {
  t = await createTestDb();
  s3 = new Map();
  executions = 0;
  paymentFault = null;
});

/** Simulates a Lambda runtime failure, e.g. the function process crashed. */
const crash = (name) => Object.assign(new Error(`Simulated ${name}`), { name });
afterEach(async () => { await t.close(); });

function orderWorkflow() {
  const db = t.db;
  return new AslSimulator(orderMachine, {
    LoadOrder: (p) => loadOrder(async (bucket, key) => {
      if (!s3.has(key)) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      return s3.get(key);
    }, p),
    RegisterOrder: (p) => registerOrder(db, p),
    ValidateOrder: async (p) => validateOrder(p.order),
    CheckCustomer: (p) => checkCustomer(db, p),
    CheckItem: (p) => checkItem(db, p),
    ReserveInventory: (p) => reserveInventory(db, p),
    CalculateTotal: async (p) => calculateTotal(p),
    ProcessPayment: async (p) => {
      // Fault injection: 'crash-before' fails before charging; 'crash-after' charges,
      // records the payment, then fails before returning (the dangerous case).
      // `times` limits how many calls fail (to test retries).
      if (paymentFault && paymentFault.times > 0) {
        paymentFault.times -= 1;
        if (paymentFault.when === 'after') await processPayment(db, p);
        throw crash(paymentFault.error);
      }
      return processPayment(db, p);
    },
    CheckPaymentStatus: (p) => checkPaymentStatus(db, p),
    FinalizeOrder: (p) => finalizeOrder(db, p),
    ReleaseInventory: (p) => releaseInventory(db, p),
    RejectOrder: (p) => rejectOrder(db, p),
    SendNotification: (p) => sendNotification(db, p),
  });
}

/** Simulates: upload file to S3 -> EventBridge event -> new execution. */
async function upload(fileName, key = `orders/incoming/${fileName}`) {
  s3.set(key, orderFile(fileName));
  executions += 1;
  const event = readJson('events/s3-object-created-event.json');
  event.detail.object.key = key;
  return orderWorkflow().run(event, { executionId: `arn:aws:states:local:execution:order:${executions}` });
}

const notificationOf = async (orderId) =>
  (await t.admin(`SELECT type, status FROM notifications WHERE order_id = $1`, [orderId])).rows[0];

describe('order processing workflow (statemachines/order-processing.asl.json)', () => {
  it('T1 + T9: valid order is confirmed, persisted, inventory updated, customer notified', async () => {
    const run = await upload('t01-valid-order.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.equal(run.output.status, 'CONFIRMED');
    assert.equal(run.output.total, '501.00');
    assert.equal(run.output.notification, 'SENT');
    assert.ok(run.trace.includes('CheckCustomerAndItems') && run.trace.includes('CheckItem'), 'parallel + map ran');
    const o = await t.order('ORD-1001');
    assert.equal(o.status, 'CONFIRMED');
    assert.equal((await t.product('P100')).stock_quantity, 48);
    assert.equal((await t.product('P200')).stock_quantity, 19);
  });

  it('T2: invalid order is rejected and the rejection persisted with its reason', async () => {
    const run = await upload('t02-invalid-order.json');
    assert.equal(run.status, 'FAILED');
    assert.equal(run.error, 'Order.INVALID_ORDER');
    assert.match(run.cause, /quantity/);
    const o = await t.order('ORD-1002');
    assert.equal(o.status, 'REJECTED');
    assert.equal(o.rejection_reason, 'INVALID_ORDER');
  });

  it('T3: insufficient stock is rejected before any reservation', async () => {
    const run = await upload('t03-insufficient-stock.json');
    assert.equal(run.error, 'Order.OUT_OF_STOCK');
    assert.ok(!run.trace.includes('ReserveInventory'));
    assert.equal((await t.product('P400')).reserved_quantity, 0);
  });

  it('T4: blocked customer is rejected and notified', async () => {
    const run = await upload('t04-blocked-customer.json');
    assert.equal(run.error, 'Order.CUSTOMER_BLOCKED');
    assert.deepEqual(await notificationOf('ORD-1004'), { type: 'ORDER_REJECTED', status: 'SENT' });
  });

  it('T5: order with multiple products - every item checked (Map) and priced correctly', async () => {
    const run = await upload('t05-multiple-products.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.equal(run.trace.filter((s) => s === 'CheckItem').length, 3, 'Map ran once per item');
    // 120 + 2*300 + 45 = 765 -> 10% discount 76.50 -> 688.50, standard delivery
    assert.equal(run.output.total, '688.50');
    const { rows } = await t.admin(`SELECT count(*)::int AS n FROM order_items WHERE order_id = 'ORD-1005'`);
    assert.equal(rows[0].n, 3);
    assert.equal((await t.product('P300')).stock_quantity, 0, 'last unit of P300 sold');
  });

  it('T6: temporary payment failure is retried and recovers', async () => {
    const run = await upload('t06-temporary-payment-failure.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.equal(run.output.paymentAttempts, 2);
    assert.ok(run.trace.includes('  retry PaymentTemporaryError'));
  });

  it('T7: permanent payment failure releases the stock and rejects the order', async () => {
    const run = await upload('t07-permanent-payment-failure.json');
    assert.equal(run.error, 'Order.PAYMENT_DECLINED');
    assert.ok(!run.trace.includes('  retry PaymentPermanentError'), 'permanent errors are not retried');
    assert.ok(run.trace.includes('ReleaseInventory'), 'compensation ran');
    assert.equal((await t.product('P200')).reserved_quantity, 0);
    assert.equal((await t.product('P200')).stock_quantity, 20);
  });

  it('T8: duplicate submission does not pay or deduct inventory twice', async () => {
    const first = await upload('t01-valid-order.json');
    const second = await upload('t08-duplicate-of-t01.json');
    assert.equal(first.output.status, 'CONFIRMED');
    assert.equal(second.status, 'SUCCEEDED');
    assert.equal(second.output.status, 'DUPLICATE_IGNORED');
    assert.ok(!second.trace.includes('ProcessPayment'));
    const { rows } = await t.admin(`SELECT count(*)::int AS n FROM payments WHERE order_id = 'ORD-1001'`);
    assert.equal(rows[0].n, 1);
    assert.equal((await t.product('P100')).stock_quantity, 48, 'deducted once');
  });

  it('T10: product price change after completion does not change the stored amount', async () => {
    const run = await upload('t10-price-change.json');
    assert.equal(run.output.total, '300.00');
    await t.admin(`UPDATE products SET unit_price = 350.00 WHERE product_id = 'P200'`);
    const o = await t.order('ORD-1010');
    assert.equal(o.total_amount, '300.00');
    const { rows } = await t.admin(`SELECT unit_price_at_purchase FROM order_items WHERE order_id = 'ORD-1010'`);
    assert.equal(rows[0].unit_price_at_purchase, '300.00');
  });

  it('A6: notification failure is caught; the order stays confirmed and payment is not repeated', async () => {
    const run = await upload('x01-notification-failure.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.equal(run.output.notification, 'FAILED');
    assert.equal(run.trace.filter((s) => s === 'ProcessPayment').length, 1);
    assert.equal((await t.order('ORD-1011')).status, 'CONFIRMED');
  });

  it('A2/A7: unknown customer is persisted, rejected, and the notification skipped', async () => {
    const run = await upload('x02-unknown-customer.json');
    assert.equal(run.error, 'Order.UNKNOWN_CUSTOMER');
    assert.deepEqual(await notificationOf('ORD-1012'), { type: 'ORDER_REJECTED', status: 'SKIPPED' });
  });

  it('A4: temporary failure that never recovers -> retries exhausted -> released and rejected', async () => {
    const run = await upload('x03-temporary-failure-retries-exhausted.json');
    assert.equal(run.error, 'Order.PAYMENT_UNAVAILABLE');
    assert.equal(run.trace.filter((s) => s === '  retry PaymentTemporaryError').length, 3);
    const { rows } = await t.admin(`SELECT status, attempts FROM payments WHERE order_id = 'ORD-1013'`);
    assert.deepEqual(rows[0], { status: 'FAILED', attempts: 4 });
    assert.equal((await t.product('P100')).reserved_quantity, 0);
  });

  it('D16 option 2: payment Lambda times out after charging -> idempotent retry returns the existing payment', async () => {
    paymentFault = { when: 'after', error: 'States.Timeout', times: 1 };
    const run = await upload('t01-valid-order.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.ok(run.trace.includes('  retry States.Timeout'));
    assert.ok(!run.trace.includes('CheckPaymentStatus'), 'retry alone resolved it');
    const { rows } = await t.admin(`SELECT status, attempts FROM payments WHERE order_id = 'ORD-1001'`);
    assert.deepEqual(rows[0], { status: 'SUCCEEDED', attempts: 1 }, 'charged exactly once');
  });

  it('D16 option 3: payment charged but Lambda crashed -> status check finds SUCCEEDED -> order confirmed', async () => {
    paymentFault = { when: 'after', error: 'Runtime.ExitError', times: 1 };
    const run = await upload('t01-valid-order.json');
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    assert.ok(run.trace.includes('CheckPaymentStatus'));
    assert.ok(!run.trace.includes('ReleaseInventory'), 'no compensation when money was taken');
    assert.equal(run.output.status, 'CONFIRMED');
    assert.equal((await t.product('P100')).stock_quantity, 48);
  });

  it('D16 option 3: Lambda crashed before charging -> status check finds no payment -> released and rejected', async () => {
    paymentFault = { when: 'before', error: 'Runtime.ExitError', times: 1 };
    const run = await upload('t01-valid-order.json');
    assert.equal(run.error, 'Order.PAYMENT_UNAVAILABLE');
    assert.ok(run.trace.includes('PaymentNotTaken'));
    assert.equal((await t.product('P100')).reserved_quantity, 0);
    assert.equal((await t.order('ORD-1001')).status, 'REJECTED');
  });

  it('A1: malformed file fails as Order.MalformedFile and is not persisted', async () => {
    const run = await upload('x04-malformed.json');
    assert.equal(run.error, 'Order.MalformedFile');
    assert.equal(await t.order('ORD-1014'), undefined);
  });
});

describe('reporting workflow (statemachines/reporting.asl.json)', () => {
  it('T11: generates the summary and stores it in S3 under the period key', async () => {
    await upload('t01-valid-order.json');
    await upload('t04-blocked-customer.json');
    await upload('t07-permanent-payment-failure.json');
    await t.admin(`UPDATE orders SET processed_at = '2026-12-14T12:01:00Z'`);

    const stored = new Map();
    const reporting = new AslSimulator(reportMachine, {
      GenerateReport: async (p) => {
        await t.db.query('RESET ROLE');
        await t.db.query('SET ROLE report_reader'); // least-privilege reporting role
        try {
          return await generateReport(t.db, p);
        } finally {
          await t.db.query('RESET ROLE');
          await t.db.query('SET ROLE order_app');
        }
      },
      'aws-sdk:s3:putObject': async (args) => {
        // Observed on AWS: Step Functions JSON-serialises the Body argument. An object is
        // written as JSON text; a string is written as a quoted JSON string literal, which
        // is how the first deployed version produced double-encoded reports.
        const written = JSON.stringify(args.Body);
        stored.set(args.Key, JSON.parse(written));
        return { ETag: 'local' };
      },
    });

    const run = await reporting.run(readJson('events/report-scheduler-input.json'));
    assert.equal(run.status, 'SUCCEEDED', run.cause);
    const report = stored.get('reports/5min/2026-12-14T12-05-00Z.json');
    assert.ok(report, 'report stored under the period key');
    assert.equal(typeof report, 'object', 'report must be stored as a JSON object, not a JSON string');
    assert.equal(report.totalProcessedOrders, 3);
    assert.equal(report.successfulOrders, 1);
    assert.equal(report.rejectedOrders, 2);
    assert.equal(report.totalRevenue, '501.00');
    assert.deepEqual(report.rejectionsByReason, { CUSTOMER_BLOCKED: 1, PAYMENT_DECLINED: 1 });
    assert.ok(report.generatedAt);
  });
});

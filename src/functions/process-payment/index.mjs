// processPayment
// Responsibility: charge the order amount through a (simulated) payment gateway
// exactly once (A4, D12).
//
// Idempotency: payments.order_id is the primary key.
//   - If this order already has a SUCCEEDED payment, it is returned without
//     charging again (the step was retried after a lost response).
//   - If it already FAILED permanently, the same permanent error is raised again.
//
// Failure types (the error name is what Step Functions matches on):
//   PaymentTemporaryError  -> gateway unavailable; Retry with backoff in the state machine
//   PaymentPermanentError  -> card declined; no retry, Catch -> release stock -> reject
//
// Simulation (order field paymentScenario):
//   SUCCESS           always succeeds
//   TEMP_FAIL_ONCE    first attempt fails temporarily, the retry succeeds   (T6)
//   TEMP_FAIL_ALWAYS  every attempt fails temporarily, retries run out      (T7 variant)
//   PERMANENT_FAIL    declined, not retried                                  (T7)
// The attempt counter is stored in the database (payments.attempts), so the
// simulation does not depend on Step Functions internals, and the number of
// attempts is visible as evidence in the demo.
//
// On success the payment and the order status (RESERVED -> PAID) are written in
// one transaction, so a paid order is always recognisable as PAID (A5).
//
// Input:  { "orderId": "ORD-1001", "amount": "501.00", "paymentMethod": "CREDIT_CARD",
//           "paymentScenario": "SUCCESS" }
// Output: { "orderId": "ORD-1001", "status": "SUCCEEDED", "transactionRef": "SIM-...",
//           "attempts": 1, "alreadyPaid": false }

import { randomUUID } from 'node:crypto';
import {
  InvalidInputError,
  PaymentPermanentError,
  PaymentTemporaryError,
} from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';
import { toCents } from '../../shared/money.mjs';

/** Simulated gateway decision for a given attempt number (1-based). */
export function simulateGateway(scenario, attempt) {
  switch (scenario) {
    case 'SUCCESS':
      return 'APPROVED';
    case 'TEMP_FAIL_ONCE':
      return attempt === 1 ? 'UNAVAILABLE' : 'APPROVED';
    case 'TEMP_FAIL_ALWAYS':
      return 'UNAVAILABLE';
    case 'PERMANENT_FAIL':
      return 'DECLINED';
    default:
      throw new InvalidInputError(`Unknown payment scenario: ${scenario}`);
  }
}

export async function processPayment(
  db,
  { orderId, amount, paymentMethod, paymentScenario = 'SUCCESS' } = {},
) {
  if (!orderId || toCents(amount) <= 0 || !paymentMethod) {
    throw new InvalidInputError('orderId, a positive amount and paymentMethod are required');
  }

  // 1. Create the payment record once; later attempts reuse it.
  await db.query(
    `INSERT INTO payments (order_id, amount, payment_method, status)
     VALUES ($1, $2, $3, 'PENDING')
     ON CONFLICT (order_id) DO NOTHING`,
    [orderId, amount, paymentMethod],
  );

  const current = await db.query(
    `SELECT status, attempts, transaction_ref, failure_reason FROM payments WHERE order_id = $1`,
    [orderId],
  );
  const payment = current.rows[0];
  if (payment.status === 'SUCCEEDED') {
    return { orderId, status: 'SUCCEEDED', transactionRef: payment.transaction_ref, attempts: payment.attempts, alreadyPaid: true };
  }
  if (payment.status === 'FAILED') {
    throw new PaymentPermanentError(`Payment for ${orderId} was already declined`, { reason: payment.failure_reason });
  }

  // 2. Count this attempt. Committed on its own, so it is kept even if the attempt fails.
  const counted = await db.query(
    `UPDATE payments SET attempts = attempts + 1, updated_at = now()
      WHERE order_id = $1 RETURNING attempts`,
    [orderId],
  );
  const attempt = counted.rows[0].attempts;

  // 3. Call the (simulated) gateway.
  const decision = simulateGateway(paymentScenario, attempt);

  if (decision === 'UNAVAILABLE') {
    await db.query(
      `UPDATE payments SET failure_reason = 'GATEWAY_UNAVAILABLE', updated_at = now() WHERE order_id = $1`,
      [orderId],
    );
    throw new PaymentTemporaryError(`Payment gateway unavailable (attempt ${attempt})`, { attempt });
  }

  if (decision === 'DECLINED') {
    await db.query(
      `UPDATE payments SET status = 'FAILED', failure_reason = 'CARD_DECLINED', updated_at = now()
        WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
    throw new PaymentPermanentError('Payment declined by the issuer', { attempt, reason: 'CARD_DECLINED' });
  }

  // 4. Approved: record the payment and mark the order PAID atomically.
  const transactionRef = `SIM-${randomUUID()}`;
  await db.transaction(async (tx) => {
    await tx.query(
      `UPDATE payments
          SET status = 'SUCCEEDED', transaction_ref = $2, failure_reason = NULL, updated_at = now()
        WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId, transactionRef],
    );
    const paid = await tx.query(
      `UPDATE orders SET status = 'PAID', updated_at = now()
        WHERE order_id = $1 AND status = 'RESERVED' RETURNING order_id`,
      [orderId],
    );
    if (paid.rows.length === 0) {
      throw new InvalidInputError(`Order ${orderId} is not in RESERVED state`);
    }
  });

  return { orderId, status: 'SUCCEEDED', transactionRef, attempts: attempt, alreadyPaid: false };
}

export const handler = async (event) => {
  try {
    const result = await processPayment(await getDb(), event);
    log.info('Payment succeeded', result);
    return result;
  } catch (error) {
    log.warn('Payment failed', { orderId: event?.orderId, error: error.name, details: error.details });
    throw error;
  }
};

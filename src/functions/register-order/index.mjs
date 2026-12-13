// registerOrder
// Responsibility: record the order under its idempotency key and detect
// duplicate submissions (D12) before any payment or inventory change.
//
// Input:  { "orderId": "ORD-1001", "customerId": "CUST-101",
//           "s3Key": "orders/incoming/ord-1001.json", "executionId": "<Step Functions execution ARN>" }
// Output: { "duplicate": false }                                  first time this order is seen
//         { "duplicate": false, "resumed": true }                 same execution retried this step
//         { "duplicate": true, "existingStatus": "CONFIRMED", "existingExecutionId": "..." }
//
// Why the execution ID is stored: if this step succeeds but its response is lost,
// Step Functions retries it. The retry finds the row already present; because the
// row belongs to the *same* execution, it is not a duplicate and the workflow continues.

import { InvalidInputError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function registerOrder(db, { orderId, customerId, s3Key, executionId } = {}) {
  if (typeof orderId !== 'string' || orderId.length === 0 || orderId.length > 64) {
    throw new InvalidInputError('orderId must be a non-empty string of at most 64 characters');
  }
  if (!s3Key || !executionId) {
    throw new InvalidInputError('s3Key and executionId are required');
  }

  // customerId is stored as received (even if malformed or missing): the order is
  // persisted first and validated afterwards, so a rejection can always be recorded (A2).
  const storedCustomerId = typeof customerId === 'string' ? customerId : null;

  const inserted = await db.query(
    `INSERT INTO orders (order_id, customer_id, status, execution_id, s3_key)
     VALUES ($1, $2, 'RECEIVED', $3, $4)
     ON CONFLICT (order_id) DO NOTHING
     RETURNING order_id`,
    [orderId, storedCustomerId, executionId, s3Key],
  );
  if (inserted.rows.length === 1) {
    return { duplicate: false };
  }

  const existing = await db.query(
    `SELECT status, execution_id FROM orders WHERE order_id = $1`,
    [orderId],
  );
  const { status, execution_id: existingExecutionId } = existing.rows[0];

  if (existingExecutionId === executionId) {
    return { duplicate: false, resumed: true };
  }
  return { duplicate: true, existingStatus: status, existingExecutionId };
}

export const handler = async (event) => {
  const result = await registerOrder(await getDb(), event);
  if (result.duplicate) {
    log.warn('Duplicate order submission ignored', { orderId: event.orderId, s3Key: event.s3Key, ...result });
  } else {
    log.info('Order registered', { orderId: event.orderId, ...result });
  }
  return result;
};

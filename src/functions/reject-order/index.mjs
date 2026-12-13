// rejectOrder
// Responsibility: persist a rejection with its reason, and create the rejection
// notification in the same transaction (transactional outbox, A6 / A7).
//
// Safety checks:
//   - Only RECEIVED or RESERVED orders can be rejected (a PAID or CONFIRMED order
//     is never rejected by the workflow).
//   - If stock is still reserved, the order cannot be rejected: the workflow must
//     run releaseInventory first. This keeps stock and order status consistent.
//   - Idempotent: rejecting an already rejected order returns the stored result.
//   - A payment left PENDING (temporary failures until retries ran out) is closed as FAILED.
//
// Input:  { "orderId": "ORD-1001", "reason": "CUSTOMER_BLOCKED" }
// Output: { "orderId": "ORD-1001", "status": "REJECTED", "reason": "CUSTOMER_BLOCKED",
//           "notification": "PENDING" | "SKIPPED" }

import { REJECTION_REASONS } from '../../shared/business-rules.mjs';
import { InvalidInputError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

const VALID_REASONS = new Set(Object.values(REJECTION_REASONS));

export async function rejectOrder(db, { orderId, reason } = {}) {
  if (!VALID_REASONS.has(reason)) {
    throw new InvalidInputError(`Unknown rejection reason: ${reason}`);
  }

  return db.transaction(async (tx) => {
    const reservation = await tx.query(
      `SELECT status FROM inventory_reservations WHERE order_id = $1`,
      [orderId],
    );
    if (reservation.rows[0]?.status === 'RESERVED') {
      throw new InvalidInputError(`Order ${orderId} still holds reserved stock; release it before rejecting`);
    }

    const updated = await tx.query(
      `UPDATE orders
          SET status = 'REJECTED', rejection_reason = $2, processed_at = now(), updated_at = now()
        WHERE order_id = $1 AND status IN ('RECEIVED', 'RESERVED')
        RETURNING customer_id`,
      [orderId, reason],
    );

    if (updated.rows.length === 0) {
      const current = await tx.query(
        `SELECT status, rejection_reason FROM orders WHERE order_id = $1`,
        [orderId],
      );
      if (current.rows[0]?.status === 'REJECTED') {
        const note = await tx.query(
          `SELECT status FROM notifications WHERE order_id = $1 AND type = 'ORDER_REJECTED'`,
          [orderId],
        );
        return {
          orderId,
          status: 'REJECTED',
          reason: current.rows[0].rejection_reason,
          notification: note.rows[0]?.status ?? 'SKIPPED',
        };
      }
      throw new InvalidInputError(`Order ${orderId} cannot be rejected from state ${current.rows[0]?.status}`);
    }

    // A payment that never succeeded (gateway unavailable until retries ran out)
    // is closed as FAILED, so no payment stays PENDING forever.
    await tx.query(
      `UPDATE payments SET status = 'FAILED', updated_at = now()
        WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );

    // Outbox row: written in the same transaction as the status change.
    const customerId = updated.rows[0].customer_id;
    const customer = customerId
      ? await tx.query(`SELECT email FROM customers WHERE customer_id = $1`, [customerId])
      : { rows: [] };
    const recipient = customer.rows[0]?.email ?? null;
    const notification = recipient ? 'PENDING' : 'SKIPPED'; // unknown customer: nobody to notify

    await tx.query(
      `INSERT INTO notifications (order_id, type, recipient, status)
       VALUES ($1, 'ORDER_REJECTED', $2, $3)
       ON CONFLICT (order_id, type) DO NOTHING`,
      [orderId, recipient, notification],
    );

    return { orderId, status: 'REJECTED', reason, notification };
  });
}

export const handler = async (event) => {
  const result = await rejectOrder(await getDb(), event);
  log.info('Order rejected', result);
  return result;
};

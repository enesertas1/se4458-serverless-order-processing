// finalizeOrder
// Responsibility: complete a paid order. In ONE transaction:
//   1. commit the inventory reservation (stock_quantity and reserved_quantity both decrease)
//   2. mark the order CONFIRMED and store its amounts
//   3. insert the ORDER_CONFIRMED notification into the outbox (A6)
//
// These three steps are deliberately NOT run in a Parallel state: they must
// succeed or fail together (answer to architecture question 3).
//
// Idempotent: the reservation is committed with WHERE status = 'RESERVED', and
// an already CONFIRMED order returns the stored result. The state machine
// retries this step with backoff if the database is temporarily unavailable
// (forward recovery after payment, A5).
//
// Input:  { "orderId": "ORD-1001", "subtotal": "540.00", "discount": "54.00",
//           "deliveryFee": "15.00", "total": "501.00" }
// Output: { "orderId": "ORD-1001", "status": "CONFIRMED", "total": "501.00", "notification": "PENDING" }

import { InvalidInputError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function finalizeOrder(db, { orderId, subtotal, discount, deliveryFee, total } = {}) {
  if (!orderId || [subtotal, discount, deliveryFee, total].some((v) => v === undefined)) {
    throw new InvalidInputError('orderId and all amounts are required');
  }

  return db.transaction(async (tx) => {
    // 1. Commit the reservation (only the first call does anything).
    const committed = await tx.query(
      `UPDATE inventory_reservations
          SET status = 'COMMITTED', resolved_at = now()
        WHERE order_id = $1 AND status = 'RESERVED'
        RETURNING order_id`,
      [orderId],
    );
    if (committed.rows.length === 1) {
      const { rows: items } = await tx.query(
        `SELECT product_id, quantity FROM order_items WHERE order_id = $1 ORDER BY product_id`,
        [orderId],
      );
      for (const { product_id: productId, quantity } of items) {
        await tx.query(
          `UPDATE products
              SET stock_quantity    = stock_quantity - $2,
                  reserved_quantity = reserved_quantity - $2,
                  updated_at        = now()
            WHERE product_id = $1`,
          [productId, quantity],
        );
      }
    }

    // 2. Confirm the order.
    const confirmed = await tx.query(
      `UPDATE orders
          SET status = 'CONFIRMED', subtotal = $2, discount = $3, delivery_fee = $4,
              total_amount = $5, processed_at = now(), updated_at = now()
        WHERE order_id = $1 AND status = 'PAID'
        RETURNING customer_id`,
      [orderId, subtotal, discount, deliveryFee, total],
    );

    if (confirmed.rows.length === 0) {
      const current = await tx.query(`SELECT status, total_amount FROM orders WHERE order_id = $1`, [orderId]);
      if (current.rows[0]?.status === 'CONFIRMED') {
        return { orderId, status: 'CONFIRMED', total: current.rows[0].total_amount, alreadyConfirmed: true };
      }
      throw new InvalidInputError(`Order ${orderId} is not in PAID state (found ${current.rows[0]?.status})`);
    }

    // 3. Outbox notification, same transaction.
    const customer = await tx.query(`SELECT email FROM customers WHERE customer_id = $1`, [
      confirmed.rows[0].customer_id,
    ]);
    const recipient = customer.rows[0]?.email ?? null;
    const notification = recipient ? 'PENDING' : 'SKIPPED';
    await tx.query(
      `INSERT INTO notifications (order_id, type, recipient, status)
       VALUES ($1, 'ORDER_CONFIRMED', $2, $3)
       ON CONFLICT (order_id, type) DO NOTHING`,
      [orderId, recipient, notification],
    );

    return { orderId, status: 'CONFIRMED', total, notification, alreadyConfirmed: false };
  });
}

export const handler = async (event) => {
  const result = await finalizeOrder(await getDb(), event);
  log.info('Order confirmed', result);
  return result;
};

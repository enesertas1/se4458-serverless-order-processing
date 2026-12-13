// releaseInventory  (compensation step of the saga, D10)
// Responsibility: give reserved stock back when payment fails.
//
// Idempotent: the reservation status is changed with
//   WHERE status = 'RESERVED'
// so only the first call releases stock. A retried call (or a call for an order
// that was never reserved) changes nothing and returns released=false.
//
// Input:  { "orderId": "ORD-1001" }
// Output: { "released": true, "items": [ { "productId": "P100", "quantity": 2 }, ... ] }
//      or { "released": false }

import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function releaseInventory(db, { orderId } = {}) {
  return db.transaction(async (tx) => {
    const claimed = await tx.query(
      `UPDATE inventory_reservations
          SET status = 'RELEASED', resolved_at = now()
        WHERE order_id = $1 AND status = 'RESERVED'
        RETURNING order_id`,
      [orderId],
    );
    if (claimed.rows.length === 0) {
      return { released: false };
    }

    // Sorted order, same as reserveInventory, to avoid deadlocks.
    const { rows: items } = await tx.query(
      `SELECT product_id, quantity FROM order_items WHERE order_id = $1 ORDER BY product_id`,
      [orderId],
    );
    for (const { product_id: productId, quantity } of items) {
      await tx.query(
        `UPDATE products
            SET reserved_quantity = reserved_quantity - $2, updated_at = now()
          WHERE product_id = $1`,
        [productId, quantity],
      );
    }
    return {
      released: true,
      items: items.map((r) => ({ productId: r.product_id, quantity: r.quantity })),
    };
  });
}

export const handler = async (event) => {
  const result = await releaseInventory(await getDb(), event);
  log.info('Inventory release (compensation)', { orderId: event.orderId, ...result });
  return result;
};

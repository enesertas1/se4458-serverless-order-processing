// reserveInventory
// Responsibility: reserve stock for all items of an order in ONE transaction,
// and take the price snapshot at the same moment (D10, D11).
//
// How the race for the last unit is prevented:
//   UPDATE products SET reserved_quantity = reserved_quantity + $qty
//   WHERE product_id = $id AND stock_quantity - reserved_quantity >= $qty
//   RETURNING unit_price
// The UPDATE locks the row. If two orders want the last unit at the same time,
// the second one waits for the lock, then re-checks the WHERE condition against
// the committed row and updates 0 rows -> OutOfStockError -> the whole
// transaction is rolled back (no partial reservation).
//
// Deadlock prevention: items are locked in sorted productId order, so two orders
// containing the same products always lock them in the same order.
//
// Retry safety: if a reservation for this order already exists (the step was
// retried after a lost response), the existing reservation is returned.
//
// Input:  { "orderId": "ORD-1001", "items": [ { "productId": "P100", "quantity": 2 }, ... ],
//           "paymentMethod": "CREDIT_CARD", "deliveryType": "EXPRESS" }
// Output: { "items": [ { "productId": "P100", "quantity": 2, "unitPrice": "120.00" }, ... ] }

import { InvalidInputError, OutOfStockError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

const byProductId = (a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0);

export async function reserveInventory(db, { orderId, items, paymentMethod, deliveryType } = {}) {
  if (!orderId || !Array.isArray(items) || items.length === 0) {
    throw new InvalidInputError('orderId and a non-empty items array are required');
  }

  return db.transaction(async (tx) => {
    // Retry safety: already reserved by an earlier attempt of this step?
    const existing = await tx.query(
      `SELECT r.status FROM inventory_reservations r WHERE r.order_id = $1`,
      [orderId],
    );
    if (existing.rows.length === 1) {
      const snapshot = await tx.query(
        `SELECT product_id, quantity, unit_price_at_purchase
         FROM order_items WHERE order_id = $1 ORDER BY product_id`,
        [orderId],
      );
      return {
        alreadyReserved: true,
        items: snapshot.rows.map((r) => ({
          productId: r.product_id,
          quantity: r.quantity,
          unitPrice: r.unit_price_at_purchase,
        })),
      };
    }

    const reserved = [];
    for (const { productId, quantity } of [...items].sort(byProductId)) {
      const { rows } = await tx.query(
        `UPDATE products
            SET reserved_quantity = reserved_quantity + $2,
                updated_at        = now()
          WHERE product_id = $1
            AND stock_quantity - reserved_quantity >= $2
          RETURNING unit_price`,
        [productId, quantity],
      );
      if (rows.length === 0) {
        // Throwing rolls back every reservation already made in this transaction.
        throw new OutOfStockError(`Not enough stock for ${productId}`, { productId, quantity });
      }
      reserved.push({ productId, quantity, unitPrice: rows[0].unit_price });
    }

    for (const item of reserved) {
      await tx.query(
        `INSERT INTO order_items (order_id, product_id, quantity, unit_price_at_purchase)
         VALUES ($1, $2, $3, $4)`,
        [orderId, item.productId, item.quantity, item.unitPrice],
      );
    }

    await tx.query(
      `INSERT INTO inventory_reservations (order_id, status) VALUES ($1, 'RESERVED')`,
      [orderId],
    );

    const updated = await tx.query(
      `UPDATE orders
          SET status = 'RESERVED', payment_method = $2, delivery_type = $3, updated_at = now()
        WHERE order_id = $1 AND status = 'RECEIVED'
        RETURNING order_id`,
      [orderId, paymentMethod, deliveryType],
    );
    if (updated.rows.length === 0) {
      throw new InvalidInputError(`Order ${orderId} is not in RECEIVED state`);
    }

    return { alreadyReserved: false, items: reserved };
  });
}

export const handler = async (event) => {
  try {
    const result = await reserveInventory(await getDb(), event);
    log.info('Inventory reserved', { orderId: event.orderId, ...result });
    return result;
  } catch (error) {
    log.warn('Inventory reservation failed', { orderId: event?.orderId, error: error.name, details: error.details });
    throw error;
  }
};

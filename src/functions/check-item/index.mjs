// checkItem
// Responsibility: check one order item against the database (exists? enough
// stock available?). Invoked once per item by the Map state.
//
// This is a NON-LOCKING pre-check used to reject early (A9). It does not
// guarantee the stock: another order may take it a moment later. The guarantee
// is given by reserveInventory, which updates stock atomically.
//
// Input:  { "productId": "P100", "quantity": 2 }
// Output: { "productId": "P100", "quantity": 2, "exists": true, "available": 50, "sufficient": true }

import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function checkItem(db, { productId, quantity } = {}) {
  const { rows } = await db.query(
    `SELECT stock_quantity - reserved_quantity AS available
     FROM products
     WHERE product_id = $1`,
    [productId],
  );
  if (rows.length === 0) {
    return { productId, quantity, exists: false, available: 0, sufficient: false };
  }
  const available = Number(rows[0].available);
  return { productId, quantity, exists: true, available, sufficient: available >= quantity };
}

export const handler = async (event) => {
  const result = await checkItem(await getDb(), event);
  log.info('Item checked', result);
  return result;
};

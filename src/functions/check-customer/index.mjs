// checkCustomer
// Responsibility: decide whether the customer may place orders, using the
// database (assignment rule: "Customer eligibility must be checked against the database").
// Runs in parallel with the item checks (Parallel state).
//
// Input:  { "customerId": "CUST-101" }
// Output: { "customerId": "CUST-101", "exists": true, "status": "ACTIVE", "eligible": true }

import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function checkCustomer(db, { customerId } = {}) {
  const { rows } = await db.query(
    `SELECT status FROM customers WHERE customer_id = $1`,
    [customerId],
  );
  if (rows.length === 0) {
    return { customerId, exists: false, status: null, eligible: false };
  }
  const { status } = rows[0];
  return { customerId, exists: true, status, eligible: status === 'ACTIVE' };
}

export const handler = async (event) => {
  const result = await checkCustomer(await getDb(), event);
  log.info('Customer checked', result);
  return result;
};

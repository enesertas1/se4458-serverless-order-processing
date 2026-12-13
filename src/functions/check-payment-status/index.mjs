// checkPaymentStatus
// Responsibility: resolve an UNKNOWN payment outcome (D16).
//
// Called only when the payment step failed with an unexpected error (for example
// the Lambda crashed or timed out) after its retries. At that point we do not
// know whether money was taken, so the workflow asks for the recorded outcome
// before deciding to continue or to compensate:
//
//   SUCCEEDED -> money was taken: continue with FinalizeOrder (never compensate)
//   FAILED    -> declined: release stock and reject
//   PENDING / NONE -> no successful charge recorded: release stock and reject
//
// In this project the payment ledger (payments table) is the source of truth,
// because the gateway is simulated and its decision is written atomically with
// the order status. With a real provider (Iyzico, Stripe...), this function would
// call the provider's "retrieve payment" API using the orderId as idempotency key.
//
// Input:  { "orderId": "ORD-1001" }
// Output: { "orderId": "ORD-1001", "paymentStatus": "SUCCEEDED" | "FAILED" | "PENDING" | "NONE",
//           "transactionRef": "SIM-..." | null, "attempts": 1 }

import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

export async function checkPaymentStatus(db, { orderId } = {}) {
  const { rows } = await db.query(
    `SELECT status, transaction_ref, attempts FROM payments WHERE order_id = $1`,
    [orderId],
  );
  if (rows.length === 0) {
    return { orderId, paymentStatus: 'NONE', transactionRef: null, attempts: 0 };
  }
  const { status, transaction_ref: transactionRef, attempts } = rows[0];
  return { orderId, paymentStatus: status, transactionRef, attempts };
}

export const handler = async (event) => {
  const result = await checkPaymentStatus(await getDb(), event);
  log.warn('Payment outcome was unknown; resolved from the payment record', result);
  return result;
};

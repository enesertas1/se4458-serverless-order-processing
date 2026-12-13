// sendNotification
// Responsibility: deliver the customer notification that was queued in the
// outbox by finalizeOrder or rejectOrder (A6, A7). Delivery is simulated: the
// message is written to the log instead of being e-mailed.
//
// This step runs AFTER payment and has its own Catch in the state machine, so a
// notification failure can never cause the payment to be repeated.
//
// Idempotent: an already SENT notification is not sent again; a SKIPPED one
// (unknown customer) is left alone.
//
// Simulation (order field notificationScenario):
//   SUCCESS  delivered
//   FAIL     the channel fails -> status FAILED, NotificationError is thrown
//
// Input:  { "orderId": "ORD-1001", "outcome": "CONFIRMED" | "REJECTED", "notificationScenario": "SUCCESS" }
// Output: { "orderId": "ORD-1001", "type": "ORDER_CONFIRMED", "status": "SENT" | "SKIPPED" }

import { InvalidInputError, NotificationError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

const TYPE_BY_OUTCOME = { CONFIRMED: 'ORDER_CONFIRMED', REJECTED: 'ORDER_REJECTED' };

export async function sendNotification(db, { orderId, outcome, notificationScenario = 'SUCCESS' } = {}) {
  const type = TYPE_BY_OUTCOME[outcome];
  if (!orderId || !type) {
    throw new InvalidInputError('orderId and outcome (CONFIRMED or REJECTED) are required');
  }

  const { rows } = await db.query(
    `SELECT notification_id, recipient, status FROM notifications WHERE order_id = $1 AND type = $2`,
    [orderId, type],
  );
  const note = rows[0];
  if (!note || note.status === 'SKIPPED') return { orderId, type, status: 'SKIPPED' };
  if (note.status === 'SENT') return { orderId, type, status: 'SENT', alreadySent: true };

  await db.query(
    `UPDATE notifications SET attempts = attempts + 1 WHERE notification_id = $1`,
    [note.notification_id],
  );

  if (notificationScenario === 'FAIL') {
    await db.query(`UPDATE notifications SET status = 'FAILED' WHERE notification_id = $1`, [note.notification_id]);
    throw new NotificationError(`Notification channel unavailable for ${orderId}`);
  }

  // Simulated delivery.
  log.info('Customer notification sent (simulated)', {
    orderId,
    type,
    to: note.recipient,
    subject: type === 'ORDER_CONFIRMED' ? `Your order ${orderId} is confirmed` : `Your order ${orderId} was rejected`,
  });
  await db.query(
    `UPDATE notifications SET status = 'SENT', sent_at = now() WHERE notification_id = $1`,
    [note.notification_id],
  );
  return { orderId, type, status: 'SENT' };
}

export const handler = async (event) => sendNotification(await getDb(), event);

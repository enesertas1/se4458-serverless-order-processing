// loadOrder
// Responsibility: read the uploaded order file from S3 and parse it.
// This function has S3 read permission only and no database access (D14).
//
// A file that cannot be tracked (invalid JSON, not an object, or no usable
// orderId - the idempotency key) raises MalformedOrderFileError. The state
// machine catches it and ends in the "MalformedOrderFile" Fail state (A1).
// Everything else (wrong field values) is left to validateOrder, so that the
// rejection can be persisted with its reasons.
//
// Input (from the state machine, taken from the EventBridge S3 event):
//         { "bucket": "orders-bucket", "key": "orders/incoming/ord-1001.json" }
// Output: { "order": { ...raw order... }, "orderId": "ORD-1001", "customerId": "CUST-101",
//           "notificationScenario": "SUCCESS" }

import { MalformedOrderFileError } from '../../shared/errors.mjs';
import { log } from '../../shared/logger.mjs';

// Step Functions limits the data passed between states to 256 KB.
export const MAX_ORDER_FILE_BYTES = 200 * 1024;

/** Pure parsing and envelope checks: testable without S3. */
export function parseOrderFile(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_ORDER_FILE_BYTES) {
    throw new MalformedOrderFileError(`Order file is larger than ${MAX_ORDER_FILE_BYTES} bytes`);
  }
  let order;
  try {
    order = JSON.parse(text);
  } catch (error) {
    throw new MalformedOrderFileError(`Order file is not valid JSON: ${error.message}`);
  }
  if (order === null || typeof order !== 'object' || Array.isArray(order)) {
    throw new MalformedOrderFileError('Order file must contain a JSON object');
  }
  if (typeof order.orderId !== 'string' || order.orderId.length === 0 || order.orderId.length > 64) {
    throw new MalformedOrderFileError('Order file has no usable orderId (needed as the idempotency key)');
  }
  // Every field is always present (null instead of missing), so the state
  // machine's JSONata expressions never evaluate to "undefined".
  return {
    order,
    orderId: order.orderId,
    customerId: typeof order.customerId === 'string' ? order.customerId : null,
    // Needed even for invalid orders, because rejected orders are notified too.
    notificationScenario: order.notificationScenario === 'FAIL' ? 'FAIL' : 'SUCCESS',
  };
}

export async function loadOrder(readObjectText, { bucket, key } = {}) {
  const text = await readObjectText(bucket, key);
  return parseOrderFile(text);
}

let s3Reader;
async function getS3Reader() {
  if (!s3Reader) {
    const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = new S3Client({});
    s3Reader = async (bucket, key) => {
      const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return response.Body.transformToString('utf8');
    };
  }
  return s3Reader;
}

export const handler = async (event) => {
  try {
    const result = await loadOrder(await getS3Reader(), event);
    log.info('Order file loaded', { bucket: event.bucket, key: event.key, orderId: result.orderId });
    return result;
  } catch (error) {
    log.warn('Order file could not be loaded', { bucket: event?.bucket, key: event?.key, error: error.name, message: error.message });
    throw error;
  }
};

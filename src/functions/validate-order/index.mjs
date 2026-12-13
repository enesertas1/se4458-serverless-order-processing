// validateOrder
// Responsibility: check the format and field rules of an order (A1).
// No database access: invalid orders are rejected before any database query.
// Existence of the customer and products is checked later against the database.
//
// Input  (from Step Functions): { "order": { ...raw order JSON... } }
// Output: { "valid": true,  "errors": [], "order": { ...normalised order... } }
//      or { "valid": false, "errors": [ { "field": "...", "message": "..." } ], "order": null }
//
// An invalid order is a business outcome, not a technical failure, so the
// function returns valid=false instead of throwing. The Choice state "Valid?"
// routes on this flag.

import {
  CUSTOMER_ID_PATTERN,
  DELIVERY_TYPES,
  MAX_ITEMS,
  MAX_QUANTITY,
  MIN_ITEMS,
  MIN_QUANTITY,
  NOTIFICATION_SCENARIOS,
  ORDER_ID_PATTERN,
  PAYMENT_METHODS,
  PAYMENT_SCENARIOS,
  PRODUCT_ID_PATTERN,
} from '../../shared/business-rules.mjs';
import { log } from '../../shared/logger.mjs';

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Pure function: easy to unit test without AWS. Collects all errors, not just the first. */
export function validateOrder(order) {
  if (!isPlainObject(order)) {
    return invalid([{ field: 'order', message: 'Order must be a JSON object' }]);
  }

  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  if (typeof order.orderId !== 'string' || !ORDER_ID_PATTERN.test(order.orderId)) {
    fail('orderId', 'Must match ORD-<digits>');
  }
  if (typeof order.customerId !== 'string' || !CUSTOMER_ID_PATTERN.test(order.customerId)) {
    fail('customerId', 'Must match CUST-<digits>');
  }

  if (!Array.isArray(order.items)) {
    fail('items', 'Must be an array');
  } else if (order.items.length < MIN_ITEMS || order.items.length > MAX_ITEMS) {
    fail('items', `Must contain between ${MIN_ITEMS} and ${MAX_ITEMS} items`);
  } else {
    const seen = new Set();
    order.items.forEach((item, index) => {
      const field = `items[${index}]`;
      if (!isPlainObject(item)) {
        fail(field, 'Must be an object');
        return;
      }
      if (typeof item.productId !== 'string' || !PRODUCT_ID_PATTERN.test(item.productId)) {
        fail(`${field}.productId`, 'Must be 1-20 characters: A-Z, 0-9 or -');
      } else if (seen.has(item.productId)) {
        fail(`${field}.productId`, `Duplicate product ${item.productId}; combine quantities into one line`);
      } else {
        seen.add(item.productId);
      }
      if (!Number.isInteger(item.quantity) || item.quantity < MIN_QUANTITY || item.quantity > MAX_QUANTITY) {
        fail(`${field}.quantity`, `Must be an integer between ${MIN_QUANTITY} and ${MAX_QUANTITY}`);
      }
    });
  }

  if (!PAYMENT_METHODS.includes(order.paymentMethod)) {
    fail('paymentMethod', `Must be one of ${PAYMENT_METHODS.join(', ')}`);
  }
  if (!DELIVERY_TYPES.includes(order.deliveryType)) {
    fail('deliveryType', `Must be one of ${DELIVERY_TYPES.join(', ')}`);
  }
  if (order.paymentScenario !== undefined && !PAYMENT_SCENARIOS.includes(order.paymentScenario)) {
    fail('paymentScenario', `Must be one of ${PAYMENT_SCENARIOS.join(', ')}`);
  }
  if (
    order.notificationScenario !== undefined &&
    !NOTIFICATION_SCENARIOS.includes(order.notificationScenario)
  ) {
    fail('notificationScenario', `Must be one of ${NOTIFICATION_SCENARIOS.join(', ')}`);
  }

  if (errors.length > 0) return invalid(errors);

  // Normalised order: only the fields the rest of the workflow uses, with defaults.
  return {
    valid: true,
    errors: [],
    order: {
      orderId: order.orderId,
      customerId: order.customerId,
      items: order.items.map(({ productId, quantity }) => ({ productId, quantity })),
      paymentMethod: order.paymentMethod,
      deliveryType: order.deliveryType,
      paymentScenario: order.paymentScenario ?? 'SUCCESS',
      notificationScenario: order.notificationScenario ?? 'SUCCESS',
    },
  };
}

function invalid(errors) {
  return { valid: false, errors, order: null };
}

export const handler = async (event) => {
  const result = validateOrder(event?.order);
  log.info('Order validated', {
    orderId: event?.order?.orderId,
    valid: result.valid,
    errors: result.errors,
  });
  return result;
};

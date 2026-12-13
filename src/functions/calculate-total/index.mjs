// calculateTotal
// Responsibility: compute the order amount from the prices locked at reservation
// time (D11), applying the discount and delivery rules (A3).
//
// Rules:
//   subtotal     = sum(quantity * unitPrice)
//   discount     = 10% of subtotal, only if subtotal > $500 (strictly greater)
//   deliveryFee  = $15 for EXPRESS, $0 for STANDARD (never discounted)
//   total        = subtotal - discount + deliveryFee
//
// Input:  { "deliveryType": "EXPRESS",
//           "items": [ { "productId": "P100", "quantity": 2, "unitPrice": "120.00" }, ... ] }
// Output: { "subtotal": "540.00", "discount": "54.00", "deliveryFee": "15.00", "total": "501.00",
//           "discountApplied": true }
//
// Amounts are strings with two decimals so they can be written to PostgreSQL
// NUMERIC columns without any floating point conversion.

import {
  DELIVERY_TYPES,
  DISCOUNT_PERCENT,
  DISCOUNT_THRESHOLD_CENTS,
  EXPRESS_DELIVERY_FEE_CENTS,
  STANDARD_DELIVERY_FEE_CENTS,
} from '../../shared/business-rules.mjs';
import { InvalidInputError } from '../../shared/errors.mjs';
import { log } from '../../shared/logger.mjs';
import { fromCents, percentOf, toCents } from '../../shared/money.mjs';

/** Pure function: easy to unit test without AWS. */
export function calculateTotal({ items, deliveryType } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new InvalidInputError('items must be a non-empty array');
  }
  if (!DELIVERY_TYPES.includes(deliveryType)) {
    throw new InvalidInputError(`Unknown deliveryType: ${deliveryType}`);
  }

  const subtotalCents = items.reduce((sum, item) => {
    if (!Number.isInteger(item?.quantity) || item.quantity < 1) {
      throw new InvalidInputError(`Invalid quantity for ${item?.productId}`);
    }
    return sum + item.quantity * toCents(item.unitPrice);
  }, 0);

  const discountApplied = subtotalCents > DISCOUNT_THRESHOLD_CENTS;
  const discountCents = discountApplied ? percentOf(subtotalCents, DISCOUNT_PERCENT) : 0;
  const deliveryFeeCents =
    deliveryType === 'EXPRESS' ? EXPRESS_DELIVERY_FEE_CENTS : STANDARD_DELIVERY_FEE_CENTS;
  const totalCents = subtotalCents - discountCents + deliveryFeeCents;

  return {
    subtotal: fromCents(subtotalCents),
    discount: fromCents(discountCents),
    deliveryFee: fromCents(deliveryFeeCents),
    total: fromCents(totalCents),
    discountApplied,
  };
}

export const handler = async (event) => {
  const result = calculateTotal(event);
  log.info('Order total calculated', { orderId: event?.orderId, ...result });
  return result;
};

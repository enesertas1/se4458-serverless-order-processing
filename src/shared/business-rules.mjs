// Business rules in one place, so the README and the code cannot drift apart.
// See docs/design-decisions.md, A1 (valid order) and A3 (discount / delivery).

export const PAYMENT_METHODS = Object.freeze(['CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER']);
export const DELIVERY_TYPES = Object.freeze(['STANDARD', 'EXPRESS']);

// Test hooks used to simulate external systems (A4, A6). Optional in an order.
export const PAYMENT_SCENARIOS = Object.freeze([
  'SUCCESS',
  'TEMP_FAIL_ONCE',
  'TEMP_FAIL_ALWAYS',
  'PERMANENT_FAIL',
]);
export const NOTIFICATION_SCENARIOS = Object.freeze(['SUCCESS', 'FAIL']);

export const ORDER_ID_PATTERN = /^ORD-\d{1,20}$/;
export const CUSTOMER_ID_PATTERN = /^CUST-\d{1,10}$/;
export const PRODUCT_ID_PATTERN = /^[A-Z0-9-]{1,20}$/;

export const MIN_ITEMS = 1;
export const MAX_ITEMS = 50;
export const MIN_QUANTITY = 1;
export const MAX_QUANTITY = 100;

// Money rules, in integer cents.
export const DISCOUNT_THRESHOLD_CENTS = 500_00; // discount when items subtotal is strictly greater than $500
export const DISCOUNT_PERCENT = 10;
export const EXPRESS_DELIVERY_FEE_CENTS = 15_00;
export const STANDARD_DELIVERY_FEE_CENTS = 0;

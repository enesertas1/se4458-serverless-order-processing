// Money helpers. All arithmetic is done in integer cents to avoid floating point
// errors (0.1 + 0.2 !== 0.3). PostgreSQL NUMERIC values arrive as strings
// ("120.00"), and we send amounts back as strings with two decimals.

import { InvalidInputError } from './errors.mjs';

const AMOUNT_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;

/** "120.5" | "120.50" | 120.5 -> 12050 */
export function toCents(amount) {
  const text = typeof amount === 'number' ? String(amount) : amount;
  if (typeof text !== 'string' || !AMOUNT_PATTERN.test(text)) {
    throw new InvalidInputError(`Invalid money amount: ${JSON.stringify(amount)}`);
  }
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

/** 12050 -> "120.50" */
export function fromCents(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new InvalidInputError(`Invalid cents value: ${cents}`);
  }
  const whole = Math.floor(cents / 100);
  const fraction = String(cents % 100).padStart(2, '0');
  return `${whole}.${fraction}`;
}

/** Percentage of an amount in cents, rounded to the nearest cent (half up). */
export function percentOf(cents, percent) {
  return Math.round((cents * percent) / 100);
}

// Custom error types.
//
// When a Lambda function throws, Step Functions sees the error's `name` as the
// error type. Retry and Catch rules in the state machines match on these names,
// for example "PaymentTemporaryError" is retried and "PaymentPermanentError" is
// caught. Keep the names stable: they are part of the contract with the ASL files.
//
// Each name is written out explicitly instead of being derived from the class
// name, because bundlers may rename classes when minifying (which would silently
// break every Retry and Catch rule). tests/unit/errors.test.mjs guards this.

function namedError(name) {
  return class extends Error {
    constructor(message, details) {
      super(message);
      this.name = name;
      if (details !== undefined) this.details = details;
    }
  };
}

/** The input given to a function is malformed. This is a bug in the workflow, not a business rejection. */
export const InvalidInputError = namedError('InvalidInputError');

/** The order file cannot be parsed or has no usable orderId (A1). */
export const MalformedOrderFileError = namedError('MalformedOrderFileError');

/** A transient database problem (connection reset, timeout). Retried by Step Functions. */
export const TransientDbError = namedError('TransientDbError');

/** Stock was taken by a concurrent order between the pre-check and the reservation (D10). */
export const OutOfStockError = namedError('OutOfStockError');

/** Simulated payment gateway is temporarily unavailable (A4). Retried. */
export const PaymentTemporaryError = namedError('PaymentTemporaryError');

/** Simulated payment was declined (A4). Not retried. */
export const PaymentPermanentError = namedError('PaymentPermanentError');

/** Simulated notification channel failure (A6). Caught; never repeats payment. */
export const NotificationError = namedError('NotificationError');

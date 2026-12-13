// Custom error types.
//
// When a Lambda function throws, Step Functions sees the error's `name` as the
// error type. Retry and Catch rules in the state machines match on these names,
// for example "PaymentTemporaryError" is retried and "PaymentPermanentError" is
// caught. Keep the names stable: they are part of the contract with the ASL files.

class NamedError extends Error {
  constructor(message, details) {
    super(message);
    this.name = this.constructor.name;
    if (details !== undefined) this.details = details;
  }
}

/** The input given to a function is malformed. This is a bug in the workflow, not a business rejection. */
export class InvalidInputError extends NamedError {}

/** The order file cannot be parsed or has no usable orderId (A1). */
export class MalformedOrderFileError extends NamedError {}

/** A transient database problem (connection reset, timeout). Retried by Step Functions. */
export class TransientDbError extends NamedError {}

/** Stock was taken by a concurrent order between the pre-check and the reservation (D10). */
export class OutOfStockError extends NamedError {}

/** Simulated payment gateway is temporarily unavailable (A4). Retried. */
export class PaymentTemporaryError extends NamedError {}

/** Simulated payment was declined (A4). Not retried. */
export class PaymentPermanentError extends NamedError {}

/** Simulated notification channel failure (A6). Caught; never repeats payment. */
export class NotificationError extends NamedError {}

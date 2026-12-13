-- =============================================================================
-- Serverless Order Processing - database schema (PostgreSQL 16+)
-- Run as the RDS master user, once, on an empty database.
-- Design rationale: docs/design-decisions.md (D3, D10-D12, A2)
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- Customers: eligibility is checked against this table (ACTIVE / BLOCKED).
-- -----------------------------------------------------------------------------
CREATE TABLE customers (
    customer_id  VARCHAR(20)  PRIMARY KEY,
    name         VARCHAR(100) NOT NULL,
    email        VARCHAR(255) NOT NULL,
    status       VARCHAR(10)  NOT NULL CHECK (status IN ('ACTIVE', 'BLOCKED')),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Products: hold model (D10). available = stock_quantity - reserved_quantity.
-- The CHECK constraints make overselling impossible even if application code
-- has a bug.
-- -----------------------------------------------------------------------------
CREATE TABLE products (
    product_id         VARCHAR(20)   PRIMARY KEY,
    name               VARCHAR(100)  NOT NULL,
    unit_price         NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
    stock_quantity     INTEGER       NOT NULL CHECK (stock_quantity >= 0),
    reserved_quantity  INTEGER       NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
    updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT products_reserved_not_above_stock CHECK (reserved_quantity <= stock_quantity)
);

-- -----------------------------------------------------------------------------
-- Orders: one row per submitted order (accepted or rejected).
-- order_id is the idempotency key (D12).
-- customer_id intentionally has NO foreign key (A2): an order that references
-- an unknown customer must still be persisted and then rejected.
-- customer_id is nullable because a file may be missing the field entirely;
-- such an order is persisted and rejected by validation.
-- -----------------------------------------------------------------------------
CREATE TABLE orders (
    order_id          VARCHAR(64)   PRIMARY KEY,
    customer_id       TEXT,
    status            VARCHAR(10)   NOT NULL
                      CHECK (status IN ('RECEIVED', 'RESERVED', 'PAID', 'CONFIRMED', 'REJECTED')),
    rejection_reason  VARCHAR(40),
    payment_method    VARCHAR(20),
    delivery_type     VARCHAR(10),
    subtotal          NUMERIC(10,2) CHECK (subtotal >= 0),
    discount          NUMERIC(10,2) CHECK (discount >= 0),
    delivery_fee      NUMERIC(10,2) CHECK (delivery_fee >= 0),
    total_amount      NUMERIC(10,2) CHECK (total_amount >= 0),
    execution_id      TEXT          NOT NULL,   -- Step Functions execution that owns this order
    s3_key            TEXT          NOT NULL,   -- source file, for traceability
    received_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    processed_at      TIMESTAMPTZ,              -- set when the order reaches a final state
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),

    CONSTRAINT orders_rejected_has_reason
        CHECK (status <> 'REJECTED' OR rejection_reason IS NOT NULL),
    CONSTRAINT orders_final_has_processed_at
        CHECK (status NOT IN ('CONFIRMED', 'REJECTED') OR processed_at IS NOT NULL),
    CONSTRAINT orders_confirmed_has_amounts
        CHECK (status <> 'CONFIRMED'
               OR (subtotal IS NOT NULL AND discount IS NOT NULL
                   AND delivery_fee IS NOT NULL AND total_amount IS NOT NULL))
);

-- Reporting reads only final orders by processing time (A10).
-- Partial index keeps that query fast as the table grows.
CREATE INDEX idx_orders_final_processed_at
    ON orders (processed_at)
    WHERE status IN ('CONFIRMED', 'REJECTED');

-- -----------------------------------------------------------------------------
-- Order items: written only at reservation time, after products are verified,
-- so foreign keys are safe here. unit_price_at_purchase is the price snapshot
-- taken under the same row lock as the stock reservation (D11).
-- -----------------------------------------------------------------------------
CREATE TABLE order_items (
    order_id                VARCHAR(64)   NOT NULL REFERENCES orders (order_id),
    product_id              VARCHAR(20)   NOT NULL REFERENCES products (product_id),
    quantity                INTEGER       NOT NULL CHECK (quantity BETWEEN 1 AND 100),
    unit_price_at_purchase  NUMERIC(10,2) NOT NULL CHECK (unit_price_at_purchase > 0),
    PRIMARY KEY (order_id, product_id)
);

-- -----------------------------------------------------------------------------
-- Inventory reservations: one per order. Status transitions are guarded with
-- WHERE status = 'RESERVED' so that commit/release are idempotent (D10):
-- a retried compensation can never release stock twice.
-- -----------------------------------------------------------------------------
CREATE TABLE inventory_reservations (
    order_id     VARCHAR(64) PRIMARY KEY REFERENCES orders (order_id),
    status       VARCHAR(10) NOT NULL CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
    reserved_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at  TIMESTAMPTZ,
    CONSTRAINT reservations_resolved_at_consistent
        CHECK ((status = 'RESERVED') = (resolved_at IS NULL))
);

-- -----------------------------------------------------------------------------
-- Payments: order_id is the primary key, so an order can have at most one
-- payment record -> no duplicate charges (D12, second layer).
-- attempts records how many times the gateway was called (evidence for T6).
-- -----------------------------------------------------------------------------
CREATE TABLE payments (
    order_id         VARCHAR(64)   PRIMARY KEY REFERENCES orders (order_id),
    amount           NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    payment_method   VARCHAR(20)   NOT NULL,
    status           VARCHAR(10)   NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
    attempts         INTEGER       NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    transaction_ref  VARCHAR(64),
    failure_reason   VARCHAR(100),
    created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Notifications: transactional outbox (A6). The row is inserted in the same
-- transaction that confirms/rejects the order; sendNotification marks it SENT.
-- UNIQUE (order_id, type) prevents duplicate notifications of the same kind.
-- -----------------------------------------------------------------------------
CREATE TABLE notifications (
    notification_id  BIGINT       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id         VARCHAR(64)  NOT NULL REFERENCES orders (order_id),
    type             VARCHAR(20)  NOT NULL CHECK (type IN ('ORDER_CONFIRMED', 'ORDER_REJECTED')),
    recipient        VARCHAR(255),
    status           VARCHAR(10)  NOT NULL CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED')),
    attempts         INTEGER      NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
    sent_at          TIMESTAMPTZ,
    CONSTRAINT notifications_one_per_type UNIQUE (order_id, type)
);

-- -----------------------------------------------------------------------------
-- Reporting view: the ONLY object report_reader can read (D14).
-- Contains no customer personal data.
-- -----------------------------------------------------------------------------
CREATE VIEW v_order_report AS
SELECT order_id,
       status,
       rejection_reason,
       total_amount,
       processed_at
FROM   orders
WHERE  status IN ('CONFIRMED', 'REJECTED');

COMMIT;

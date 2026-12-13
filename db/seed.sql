-- =============================================================================
-- Sample data used by the mandatory test scenarios (T1-T11).
-- Run as the RDS master user. Safe to re-run: existing rows are reset to the
-- values below, so the demo can start from a known state.
-- All names and e-mail addresses are fictional.
-- =============================================================================

BEGIN;

INSERT INTO customers (customer_id, name, email, status) VALUES
    ('CUST-101', 'Deniz Kaya',    'cust101@example.com', 'ACTIVE'),   -- T1, T5, T6-T10
    ('CUST-102', 'Mert Aydin',    'cust102@example.com', 'ACTIVE'),   -- concurrency demo
    ('CUST-666', 'Blocked Buyer', 'cust666@example.com', 'BLOCKED')   -- T4
ON CONFLICT (customer_id) DO UPDATE
    SET name = EXCLUDED.name, email = EXCLUDED.email, status = EXCLUDED.status;

INSERT INTO products (product_id, name, unit_price, stock_quantity, reserved_quantity) VALUES
    ('P100', 'Mechanical Keyboard', 120.00, 50, 0),   -- T1, T5, T9
    ('P200', '27-inch Monitor',     300.00, 20, 0),   -- T1, T5, T10 (price change)
    ('P300', 'USB-C Hub',            45.00,  1, 0),   -- last unit: concurrency demo
    ('P400', 'Laptop Stand',         15.00,  0, 0)    -- T3 (out of stock)
ON CONFLICT (product_id) DO UPDATE
    SET name              = EXCLUDED.name,
        unit_price        = EXCLUDED.unit_price,
        stock_quantity    = EXCLUDED.stock_quantity,
        reserved_quantity = EXCLUDED.reserved_quantity,
        updated_at        = now();

COMMIT;

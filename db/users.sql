-- =============================================================================
-- Application database users and privileges (least privilege, D5 / D14)
-- Run as the RDS master user, after schema.sql.
--
-- Both users log in with IAM database authentication (no passwords):
-- granting the rds_iam role makes PostgreSQL on RDS require an IAM token.
-- =============================================================================

BEGIN;

CREATE ROLE order_app     LOGIN;
CREATE ROLE report_reader LOGIN;

GRANT rds_iam TO order_app;
GRANT rds_iam TO report_reader;

GRANT CONNECT ON DATABASE orders_db TO order_app, report_reader;
GRANT USAGE   ON SCHEMA public      TO order_app, report_reader;

-- -----------------------------------------------------------------------------
-- order_app: used by the order workflow Lambdas.
-- No DELETE anywhere. On products it may only change the stock columns,
-- so a compromised function cannot change prices.
-- -----------------------------------------------------------------------------
GRANT SELECT ON customers TO order_app;

GRANT SELECT ON products TO order_app;
GRANT UPDATE (stock_quantity, reserved_quantity, updated_at) ON products TO order_app;

GRANT SELECT, INSERT, UPDATE ON orders                 TO order_app;
GRANT SELECT, INSERT         ON order_items            TO order_app;
GRANT SELECT, INSERT, UPDATE ON inventory_reservations TO order_app;
GRANT SELECT, INSERT, UPDATE ON payments               TO order_app;
GRANT SELECT, INSERT, UPDATE ON notifications          TO order_app;

-- -----------------------------------------------------------------------------
-- report_reader: used only by the reporting Lambda.
-- Read-only access to the reporting view; no access to the base tables.
-- -----------------------------------------------------------------------------
GRANT SELECT ON v_order_report TO report_reader;

COMMIT;

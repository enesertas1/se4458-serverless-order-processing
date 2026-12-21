// Database administration logic used by scripts/db-admin.mjs.
// Kept separate from the connection code so it can be tested against an
// embedded PostgreSQL (tests/integration/db-admin.test.mjs).
//
// Every function receives a client with a `query(sql, params)` method.

import { readFileSync } from 'node:fs';

const dbDir = new URL('../db/', import.meta.url);
export const readSql = (file) => readFileSync(new URL(file, dbDir), 'utf8');

/**
 * Create the schema and users if they do not exist yet, then load the sample data.
 * Safe to run more than once.
 */
export async function setup(client, { log = console.log } = {}) {
  const schema = await client.query(`SELECT to_regclass('public.orders') AS t`);
  if (schema.rows[0].t) {
    log('Schema already exists - skipped');
  } else {
    await client.query(readSql('schema.sql'));
    log('Schema created');
  }

  const roles = await client.query(
    `SELECT count(*)::int AS n FROM pg_roles WHERE rolname IN ('order_app', 'report_reader')`,
  );
  if (roles.rows[0].n === 2) {
    log('Application users already exist - skipped');
  } else {
    await client.query(readSql('users.sql'));
    log('Application users created (order_app, report_reader)');
  }

  await client.query(readSql('seed.sql'));
  log('Sample data loaded');
}

/**
 * Remove all orders and restore the sample customers, products and stock.
 * Used to start the demo from a known state.
 */
export async function reset(client, { log = console.log } = {}) {
  await client.query(
    `TRUNCATE notifications, payments, inventory_reservations, order_items, orders RESTART IDENTITY`,
  );
  log('Orders, items, reservations, payments and notifications removed');
  await client.query(readSql('seed.sql'));
  log('Sample data restored');
}

/**
 * Change a product's current price (used by test T10). Only the master user can
 * do this: the application user order_app has no UPDATE privilege on unit_price.
 * Prices already stored on orders (order_items.unit_price_at_purchase) are not affected.
 */
export async function setPrice(client, productId, price, { log = console.log } = {}) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(String(price)) || Number(price) <= 0) {
    throw new Error(`Invalid price: ${price} (use a positive amount such as 350.00)`);
  }
  const { rows } = await client.query(
    `UPDATE products SET unit_price = $2, updated_at = now()
      WHERE product_id = $1 RETURNING product_id, unit_price`,
    [productId, price],
  );
  if (rows.length === 0) throw new Error(`Unknown product: ${productId}`);
  log(`Price of ${rows[0].product_id} is now ${rows[0].unit_price}`);
  return rows[0];
}

// What `show` displays, in this order. Each entry is one table in the output.
export const VIEWS = {
  products: `SELECT product_id, name, unit_price, stock_quantity, reserved_quantity,
                    stock_quantity - reserved_quantity AS available
               FROM products ORDER BY product_id`,
  customers: `SELECT customer_id, name, status FROM customers ORDER BY customer_id`,
  orders: `SELECT order_id, customer_id, status, rejection_reason, subtotal, discount,
                  delivery_fee, total_amount, to_char(processed_at, 'YYYY-MM-DD HH24:MI:SS') AS processed_at
             FROM orders ORDER BY received_at DESC LIMIT 20`,
  order_items: `SELECT order_id, product_id, quantity, unit_price_at_purchase
                  FROM order_items ORDER BY order_id, product_id LIMIT 40`,
  reservations: `SELECT order_id, status FROM inventory_reservations ORDER BY reserved_at DESC LIMIT 20`,
  payments: `SELECT order_id, amount, status, attempts, failure_reason FROM payments ORDER BY created_at DESC LIMIT 20`,
  notifications: `SELECT order_id, type, status, attempts FROM notifications ORDER BY created_at DESC LIMIT 20`,
  // Not a table: the connection limit of the running server and the connections open right
  // now, by database user (D6). Only printed when asked for.
  settings: `SELECT name, setting FROM pg_settings
              WHERE name IN ('max_connections', 'superuser_reserved_connections')
             UNION ALL
             SELECT 'connections_open_' || usename, count(*)::text FROM pg_stat_activity
              WHERE backend_type = 'client backend' AND usename IS NOT NULL GROUP BY usename
             ORDER BY 1`,
};

/** Views printed by a plain `db:show` (every table, not the server settings). */
export const DEFAULT_VIEWS = Object.keys(VIEWS).filter((name) => name !== 'settings');

/** Returns { name: rows } for the requested views (all tables if none given). */
export async function show(client, names = DEFAULT_VIEWS) {
  const unknown = names.filter((n) => !VIEWS[n]);
  if (unknown.length) {
    throw new Error(`Unknown table(s): ${unknown.join(', ')}. Choose from: ${Object.keys(VIEWS).join(', ')}`);
  }
  const result = {};
  for (const name of names) result[name] = (await client.query(VIEWS[name])).rows;
  return result;
}

/** Renders rows as a boxed text table (no quotes, null shown as "-"). */
export function renderTable(rows) {
  const columns = Object.keys(rows[0]);
  const cell = (value) => (value === null || value === undefined ? '-' : String(value));
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (left, mid, right) => left + widths.map((w) => '─'.repeat(w + 2)).join(mid) + right;
  const row = (values) => '│' + values.map((v, i) => ` ${v.padEnd(widths[i])} `).join('│') + '│';
  return [
    line('┌', '┬', '┐'),
    row(columns),
    line('├', '┼', '┤'),
    ...rows.map((r) => row(columns.map((c) => cell(r[c])))),
    line('└', '┴', '┘'),
  ].join('\n');
}

/** Prints the result of show() as terminal tables. */
export function printTables(tables, out = console) {
  for (const [name, rows] of Object.entries(tables)) {
    out.log(`\n${name.toUpperCase()} (${rows.length} row${rows.length === 1 ? '' : 's'})`);
    out.log(rows.length === 0 ? '  (empty)' : renderTable(rows));
  }
}

// Tests for the database administration commands (scripts/db-admin-core.mjs)
// on an empty embedded PostgreSQL, run as the master user like on RDS.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { reset, setPrice, setup, show } from '../../scripts/db-admin-core.mjs';

let pg;
let client;
const quiet = { log: () => {} };

beforeEach(async () => {
  pg = new PGlite();
  await pg.exec('CREATE ROLE rds_iam;'); // exists on RDS
  // users.sql grants CONNECT on orders_db; PGlite's database is called postgres.
  client = {
    query: (sql, params) =>
      params ? pg.query(sql, params) : pg.exec(sql.replace('orders_db', 'postgres')).then((r) => r.at(-1) ?? { rows: [] }),
  };
});
afterEach(async () => { await pg.close(); });

describe('db-admin', () => {
  it('setup creates everything on an empty database and is safe to run twice', async () => {
    const messages = [];
    await setup(client, { log: (m) => messages.push(m) });
    await setup(client, { log: (m) => messages.push(m) });
    assert.deepEqual(messages, [
      'Schema created',
      'Application users created (order_app, report_reader)',
      'Sample data loaded',
      'Schema already exists - skipped',
      'Application users already exist - skipped',
      'Sample data loaded',
    ]);
    const { products } = await show(client, ['products']);
    assert.equal(products.length, 4);
  });

  it('reset removes orders and restores stock', async () => {
    await setup(client, quiet);
    await pg.exec(`INSERT INTO orders (order_id, customer_id, status, execution_id, s3_key)
                   VALUES ('ORD-1', 'CUST-101', 'RECEIVED', 'e', 'k');
                   UPDATE products SET stock_quantity = 1 WHERE product_id = 'P100';`);
    await reset(client, quiet);
    const { orders, products } = await show(client, ['orders', 'products']);
    assert.equal(orders.length, 0);
    assert.equal(products.find((p) => p.product_id === 'P100').stock_quantity, 50);
  });

  it('settings shows the connection limit only when asked for', async () => {
    await setup(client, quiet);
    const { settings } = await show(client, ['settings']);
    assert.ok(settings.some((r) => r.name === 'max_connections' && Number(r.setting) > 0));
    const all = await show(client);
    assert.equal('settings' in all, false);
    assert.ok('products' in all && 'notifications' in all);
  });

  it('show rejects unknown table names', async () => {
    await setup(client, quiet);
    await assert.rejects(show(client, ['passwords']), /Unknown table/);
  });

  it('price changes the current price only, and rejects bad input', async () => {
    await setup(client, quiet);
    await setPrice(client, 'P200', '350.00', quiet);
    const { products } = await show(client, ['products']);
    assert.equal(products.find((p) => p.product_id === 'P200').unit_price, '350.00');
    await assert.rejects(setPrice(client, 'P999', '1.00', quiet), /Unknown product/);
    await assert.rejects(setPrice(client, 'P200', '-5', quiet), /Invalid price/);
  });
});

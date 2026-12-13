// Test database: a fresh embedded PostgreSQL (PGlite) with db/schema.sql,
// db/users.sql and db/seed.sql applied, exposed through the same
// { query, transaction } interface that src/shared/db.mjs provides in AWS.
//
// Function code runs as the `order_app` role, so every integration test also
// proves that the least-privilege grants in db/users.sql are sufficient.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { wrapClient } from '../../src/shared/db.mjs';

const dbDir = new URL('../../db/', import.meta.url);
const read = (file) => readFileSync(new URL(file, dbDir), 'utf8');

export async function createTestDb({ role = 'order_app' } = {}) {
  const pg = new PGlite();
  await pg.exec('CREATE ROLE rds_iam;'); // exists on RDS; emulated locally
  await pg.exec(read('schema.sql'));
  await pg.exec(read('users.sql').replace('orders_db', 'postgres'));
  await pg.exec(read('seed.sql'));
  await pg.exec(`SET ROLE ${role}`);

  const db = wrapClient(
    (sql, params) => pg.query(sql, params),
    (fn) => pg.transaction((tx) => fn({ query: (sql, params) => tx.query(sql, params) })),
  );

  // Administrative access for test setup and assertions (runs as the master user).
  const admin = async (sql, params) => {
    await pg.exec('RESET ROLE');
    try {
      return await pg.query(sql, params);
    } finally {
      await pg.exec(`SET ROLE ${role}`);
    }
  };

  const product = async (productId) =>
    (await admin('SELECT * FROM products WHERE product_id = $1', [productId])).rows[0];
  const order = async (orderId) =>
    (await admin('SELECT * FROM orders WHERE order_id = $1', [orderId])).rows[0];

  return { db, admin, product, order, close: () => pg.close() };
}

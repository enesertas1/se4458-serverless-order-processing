// Verifies db/schema.sql, db/users.sql and db/seed.sql on an embedded PostgreSQL (PGlite):
// constraints, idempotent inserts, the last-unit reservation race and least-privilege grants.
// Run: npm run test:db
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
const R = new URL('../../db/', import.meta.url);
const read = (f) => readFileSync(new URL(f, R), 'utf8');
const db = new PGlite();
const results = [];
const ok = (name) => results.push(['PASS', name]);
const bad = (name, e) => results.push(['FAIL', name, e?.message ?? e]);
async function expectOk(name, fn) { try { await fn(); ok(name); } catch (e) { bad(name, e); } }
async function expectErr(name, fn, pattern) {
  try { await fn(); bad(name, 'expected an error, got success'); }
  catch (e) { pattern.test(e.message) ? ok(`${name}  ->  "${e.message}"`) : bad(name, e); }
}
await db.exec(`CREATE ROLE rds_iam;`);               // exists on RDS; emulate locally
await db.exec(read('schema.sql'));
await db.exec(read('users.sql').replace('orders_db', 'postgres'));
await db.exec(read('seed.sql'));
await db.exec(read('seed.sql'));  // re-run must be safe
ok('schema, users, seed applied (seed applied twice)');

await db.exec(`SET ROLE order_app`);
await expectOk('order_app registers ORD-1001', () => db.query(
  `INSERT INTO orders (order_id, customer_id, status, execution_id, s3_key)
   VALUES ('ORD-1001','CUST-101','RECEIVED','exec-1','orders/incoming/ord-1001.json')
   ON CONFLICT (order_id) DO NOTHING`));
{
  const r = await db.query(`INSERT INTO orders (order_id, customer_id, status, execution_id, s3_key)
     VALUES ('ORD-1001','CUST-101','RECEIVED','exec-2','x') ON CONFLICT (order_id) DO NOTHING RETURNING order_id`);
  r.rows.length === 0 ? ok('duplicate ORD-1001 insert returns 0 rows (idempotency)') : bad('duplicate insert', 'inserted');
}
await expectOk('order_app locks product rows (SELECT ... FOR UPDATE)', () =>
  db.query(`SELECT unit_price FROM products WHERE product_id IN ('P100','P200') ORDER BY product_id FOR UPDATE`));
{
  const q = `UPDATE products SET reserved_quantity = reserved_quantity + 1, updated_at = now()
             WHERE product_id = 'P300' AND stock_quantity - reserved_quantity >= 1 RETURNING unit_price`;
  const a = await db.query(q), b = await db.query(q);
  (a.rows.length === 1 && b.rows.length === 0)
    ? ok('last unit of P300: first reservation succeeds, second gets 0 rows')
    : bad('last unit race', JSON.stringify([a.rows, b.rows]));
}
await expectErr('order_app cannot change prices', () =>
  db.query(`UPDATE products SET unit_price = 1 WHERE product_id = 'P100'`), /permission denied/);
await expectErr('order_app cannot delete orders', () =>
  db.query(`DELETE FROM orders WHERE order_id = 'ORD-1001'`), /permission denied/);
await expectErr('order_app cannot change customer status', () =>
  db.query(`UPDATE customers SET status = 'ACTIVE' WHERE customer_id = 'CUST-666'`), /permission denied/);
await expectOk('order_app inserts outbox notification (identity column)', () => db.query(
  `INSERT INTO notifications (order_id, type, recipient, status) VALUES ('ORD-1001','ORDER_CONFIRMED','cust101@example.com','PENDING')`));
await expectErr('duplicate notification of same type rejected', () => db.query(
  `INSERT INTO notifications (order_id, type, recipient, status) VALUES ('ORD-1001','ORDER_CONFIRMED','x','PENDING')`), /duplicate key/);
await expectErr('CONFIRMED without amounts rejected by CHECK', () => db.query(
  `UPDATE orders SET status='CONFIRMED', processed_at=now() WHERE order_id='ORD-1001'`), /orders_confirmed_has_amounts/);
await expectErr('REJECTED without reason rejected by CHECK', () => db.query(
  `UPDATE orders SET status='REJECTED', processed_at=now() WHERE order_id='ORD-1001'`), /orders_rejected_has_reason/);
await expectErr('reserving more than stock rejected by CHECK', () => db.query(
  `UPDATE products SET reserved_quantity = 999 WHERE product_id = 'P100'`), /products_reserved_not_above_stock/);
await expectOk('ORD-1001 confirmed with amounts', () => db.query(
  `UPDATE orders SET status='CONFIRMED', subtotal=540, discount=54, delivery_fee=15, total_amount=501,
          processed_at=now() WHERE order_id='ORD-1001' AND status='RECEIVED'`));

await db.exec(`RESET ROLE; SET ROLE report_reader`);
{
  const r = await db.query(`SELECT count(*)::int AS n, sum(total_amount) FILTER (WHERE status='CONFIRMED') AS revenue FROM v_order_report`);
  ok(`report_reader reads view -> ${JSON.stringify(r.rows[0])}`);
}
await expectErr('report_reader cannot read customers', () => db.query(`SELECT * FROM customers`), /permission denied/);
await expectErr('report_reader cannot read orders table', () => db.query(`SELECT * FROM orders`), /permission denied/);
await expectErr('report_reader cannot write', () => db.query(`UPDATE orders SET status='REJECTED'`), /permission denied/);

for (const r of results) console.log(r.join('  '));
const allPassed = results.every((r) => r[0] === "PASS");
console.log(allPassed ? "\nALL PASSED" : "\nSOME FAILED");
process.exit(allPassed ? 0 : 1);

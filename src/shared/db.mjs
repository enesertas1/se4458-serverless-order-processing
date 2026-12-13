// Database access layer.
//
// Every function that needs the database receives a small `db` object with two
// methods instead of creating its own connection:
//
//   db.query(sql, params)        -> { rows }
//   db.transaction(async (tx) => { await tx.query(...); ... })
//
// In AWS, getDb() builds this object on top of a `pg` connection pool that
// logs in with IAM database authentication (D5). In tests, the same interface
// is built on top of PGlite (tests/helpers/test-db.mjs), so the real SQL of each
// function is tested without AWS.

import { TransientDbError } from './errors.mjs';
import { log } from './logger.mjs';

// PostgreSQL error codes that are worth retrying. The Step Functions Retry
// configuration matches the resulting "TransientDbError".
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available (lock_timeout reached)
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P03', // cannot_connect_now
  '08000', '08003', '08006', '08001', '08004', // connection exceptions
]);
const TRANSIENT_NODE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']);

export function isTransientDbError(error) {
  return (
    TRANSIENT_SQLSTATES.has(error?.code) ||
    TRANSIENT_NODE_CODES.has(error?.code) ||
    /timeout|terminated|Connection terminated/i.test(error?.message ?? '')
  );
}

function mapError(error) {
  if (isTransientDbError(error)) {
    return new TransientDbError(error.message, { code: error.code });
  }
  return error;
}

/** Wrap a raw client so that transient errors surface as TransientDbError. */
export function wrapClient(rawQuery, rawTransaction) {
  const query = async (sql, params) => {
    try {
      return await rawQuery(sql, params);
    } catch (error) {
      throw mapError(error);
    }
  };
  const transaction = async (fn) => {
    try {
      return await rawTransaction(fn);
    } catch (error) {
      throw mapError(error);
    }
  };
  return { query, transaction };
}

// -----------------------------------------------------------------------------
// AWS implementation: pg pool + IAM auth token. Created once per Lambda
// instance (outside the handler) and reused across invocations (D6).
// -----------------------------------------------------------------------------
let cachedDb;

export async function getDb() {
  if (cachedDb) return cachedDb;

  // Imported lazily so unit tests never load these packages.
  const { default: pg } = await import('pg');
  const { Signer } = await import('@aws-sdk/rds-signer');

  const { DB_HOST, DB_PORT = '5432', DB_NAME, DB_USER, AWS_REGION } = process.env;
  const signer = new Signer({
    hostname: DB_HOST,
    port: Number(DB_PORT),
    username: DB_USER,
    region: AWS_REGION,
  });

  const pool = new pg.Pool({
    host: DB_HOST,
    port: Number(DB_PORT),
    database: DB_NAME,
    user: DB_USER,
    // A fresh IAM token (valid 15 minutes) is generated for every new connection.
    // Tokens are signed locally; no network call to AWS is needed.
    password: () => signer.getAuthToken(),
    // IAM authentication requires TLS. The RDS CA certificates are loaded by the
    // Lambda runtime through NODE_EXTRA_CA_CERTS (set in template.yaml).
    ssl: { rejectUnauthorized: true },
    max: 1, // one connection per Lambda instance; concurrency is capped with reserved concurrency (D6)
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 0,
    statement_timeout: 5_000,
    // Do not wait forever for a row lock held by another order (raises 55P03 -> retried).
    options: '-c lock_timeout=3000',
  });
  pool.on('error', (error) => log.warn('Idle database connection error', { error: error.message }));

  const rawTransaction = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn({ query: (sql, params) => client.query(sql, params) });
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  cachedDb = wrapClient((sql, params) => pool.query(sql, params), rawTransaction);
  return cachedDb;
}

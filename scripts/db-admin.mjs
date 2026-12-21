// Database administration from the developer's computer (decision D4).
//
//   npm run db:setup              create schema + users (first time), load sample data
//   npm run db:reset              remove all orders and restore sample data (before the demo)
//   npm run db:price -- P200 350  change a product's current price (test T10)
//   npm run db:show               print all tables
//   npm run db:show -- orders     print selected tables (products, customers, orders,
//                                 order_items, reservations, payments, notifications)
//   npm run db:show -- settings   print the connection limit and the open connections per user
//
// How it connects, without any password stored on disk or in the repository:
//   1. Reads the deployed stack's outputs (database endpoint, master secret ARN)
//      using your temporary credentials from `aws login`.
//   2. Reads the master password from AWS Secrets Manager (managed by RDS).
//   3. Connects over TLS, verifying the server certificate with the RDS CA bundle.
//
// The database security group only accepts connections from the IP address you
// passed as DeveloperCidr when deploying (and from the Lambda functions).
//
// Environment (optional): STACK_NAME (default se4458-order-processing), AWS_REGION.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { printTables, reset, setPrice, setup, show } from './db-admin-core.mjs';

const STACK_NAME = process.env.STACK_NAME ?? 'se4458-order-processing';
const REGION = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'eu-north-1';
const CA_URL = 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem';
const CA_FILE = new URL('../.cache/rds-global-bundle.pem', import.meta.url);

async function stackOutputs() {
  const { CloudFormationClient, DescribeStacksCommand } = await import('@aws-sdk/client-cloudformation');
  const cfn = new CloudFormationClient({ region: REGION });
  const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: STACK_NAME }));
  return Object.fromEntries((Stacks[0].Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
}

async function masterCredentials(secretArn) {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const sm = new SecretsManagerClient({ region: REGION });
  const { SecretString } = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }));
  return JSON.parse(SecretString); // { username, password }
}

async function rdsCaBundle() {
  if (!existsSync(CA_FILE)) {
    const response = await fetch(CA_URL);
    if (!response.ok) throw new Error(`Could not download the RDS CA bundle (${response.status})`);
    mkdirSync(new URL('.', CA_FILE), { recursive: true });
    writeFileSync(CA_FILE, await response.text());
  }
  return readFileSync(CA_FILE, 'utf8');
}

async function connect() {
  const outputs = await stackOutputs();
  const { username, password } = await masterCredentials(outputs.DbMasterSecretArn);
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    host: outputs.DbEndpoint,
    port: Number(outputs.DbPort ?? 5432),
    database: outputs.DbName,
    user: username,
    password,
    ssl: { ca: await rdsCaBundle(), rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  return client;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!['setup', 'reset', 'show', 'price'].includes(command)) {
    console.error('Usage: node scripts/db-admin.mjs <setup|reset|show [table ...]|price <productId> <price>>');
    process.exit(2);
  }

  let client;
  try {
    client = await connect();
  } catch (error) {
    console.error(`Could not connect to the database: ${error.message}`);
    console.error('Check: is the stack deployed, did you run "aws login", and is your current IP');
    console.error('the one given as DeveloperCidr? (Your IP changes on another network.)');
    process.exit(1);
  }

  try {
    if (command === 'setup') await setup(client);
    if (command === 'reset') await reset(client);
    if (command === 'show') printTables(await show(client, args.length ? args : undefined));
    if (command === 'price') await setPrice(client, args[0], args[1]);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

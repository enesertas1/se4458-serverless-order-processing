# Design Decisions and Business Assumptions

This document records every architectural decision and business assumption made for the
serverless order processing system. Each entry follows the structure required by the
assignment:

- **Scenario / ambiguity** – what was unclear or had to be decided
- **Decision** – what we chose
- **Reason** – why (with reference to course material where relevant)
- **Implementation** – where it is reflected in the system
- **Limitations / consequences** – what we knowingly accept

> Status: implemented, deployed to AWS (`eu-north-1`) and tested (see README section 7).
> The README summarises these entries in its "Business assumptions and design decisions" section.

---

## Part A – Architectural decisions

### D1. Order workflow type: Standard Workflow

- **Scenario:** Step Functions offers Standard and Express workflows. The assignment asks us to choose and justify.
- **Decision:** The order processing workflow is a **Standard** workflow.
- **Reason:**
  - The workflow contains non-idempotent side effects (payment, inventory). Standard workflows execute each step exactly once; asynchronous Express workflows are *at-least-once*, so a payment step could run twice.
  - Standard workflows keep a visual, step-by-step execution history in the console (up to 90 days). This is required to demonstrate Choice / Parallel / Map / Retry / Catch behaviour and to identify which operation failed.
  - Payment retries with backoff may take longer than the 5-minute Express limit in a real system.
- **Implementation:** `statemachines/order-processing.asl.json`, `Type: STANDARD` in the SAM template.
- **Limitations:**
  - Cost: Standard is billed per state transition ($0.025 per 1,000). Measured on the deployed workflow, a confirmed order enters 16 + (number of items) states, for example 18 for the two-item sample order ORD-1001. At 100,000 orders/hour (the campaign peak in the assignment scenario) that is about 1.8 million transitions per hour, about $45/hour at $0.000025 per transition, the eu-north-1 price confirmed with the AWS Price List API (`aws pricing get-products --service-code AmazonStates`). This is significantly more expensive than Express.
  - Throughput: Standard has lower StartExecution and state-transition quotas than Express (see D8).
  - Execution history is limited to 25,000 events per execution (not a concern for normal order sizes).
  - A hybrid design (SQS buffer → Express sub-workflow for validation checks → Standard for payment/inventory) would be better at very large scale. Not implemented on purpose (YAGNI): at our scale it adds complexity without measurable benefit and would hide Choice/Parallel/Map execution details from the console.

### D2. Reporting workflow type: Express Workflow

- **Scenario:** The reporting workflow has different characteristics from the order workflow.
- **Decision:** The reporting workflow is an **Express** workflow.
- **Reason:** It runs for a few seconds, has no external side effects except writing a report file, and is idempotent (the same period always produces the same report and overwrites the same S3 key). Therefore Express's at-least-once semantics are harmless and its per-execution pricing is cheaper. Choosing different types for the two workflows reflects their different requirements.
- **Implementation:** `statemachines/reporting.asl.json`, `Type: EXPRESS`, logging level `ALL` to CloudWatch Logs.
- **Limitations:** Express keeps no execution history of its own; it comes from CloudWatch Logs (logging level `ALL`), from which the console also shows the executions and their graph. Without that logging there would be no history at all. If console visibility proves insufficient during the demo, the type can be switched to Standard with a one-line template change.

### D3. Database: Amazon RDS for PostgreSQL

- **Scenario:** The assignment allows RDS or DynamoDB.
- **Decision:** **Amazon RDS for PostgreSQL** (single-AZ, smallest burstable instance class).
- **Reason:**
  - The required entities (customers, products, orders, order items) are relational and benefit from foreign keys and constraints.
  - ACID transactions allow all items of an order to be reserved atomically (all or nothing).
  - Concurrency control from the course (row locking, conditional updates) maps directly to SQL: `UPDATE ... WHERE stock_quantity - reserved_quantity >= $qty`.
  - Idempotency is enforced with a primary key and `INSERT ... ON CONFLICT DO NOTHING`.
  - The report needs only two short aggregate SQL queries over one view: totals and revenue (`COUNT`, `SUM`), and rejections by reason (`GROUP BY rejection_reason`).
- **Implementation:** `db/schema.sql`, `db/seed.sql`, RDS instance in the SAM template.
- **Limitations:**
  - RDS runs inside a VPC, so Lambda functions that use it must be attached to the VPC (see D4).
  - Each Lambda instance holds its own connection; a relational database has a connection limit (see D6).
  - DynamoDB would scale more transparently with Lambda concurrency; this trade-off is discussed in the architecture questions.

### D4. Networking: dedicated VPC, only database Lambdas in the VPC, no NAT, no VPC endpoints; database reachable only from the developer IP

- **Scenario:**
  - A Lambda outside a VPC cannot reach an RDS instance inside a VPC, and a VPC-attached Lambda has no internet access.
  - Separately, the developer must reach the database twice: once to create the schema, users and sample data, and again in the demo to show the stored data. A fully private database cannot be reached from the developer's computer.
- **Decision:**
  - The SAM template creates its own VPC, so `sam delete` removes everything and no default-VPC IDs are needed.
  - Only the Lambda functions that access the database run inside the VPC, without public IP addresses. `LoadOrder` (S3), `ValidateOrder` and `CalculateTotal` run outside the VPC. No function inside the VPC needs another AWS service, because IAM database tokens are signed locally. Therefore **no VPC endpoints** are needed. The earlier plan of an S3 gateway endpoint was dropped, because no function in the VPC reads S3.
  - **No NAT gateway** is used. The subnets do have a route to an internet gateway, but only so that the developer IP can reach the database endpoint. Lambda network interfaces have no public IP, so the functions still have no internet access.
  - The database has a public endpoint, but its security group accepts connections only from the Lambda security group and from **one developer IP address** (template parameter `DeveloperCidr`). TLS is required.
  - Administration runs from the developer's computer with `npm run db:setup | db:reset | db:show` (`scripts/db-admin.mjs`). The script reads the master password from Secrets Manager using temporary `aws login` credentials, so no password is stored on disk.
- **Reason:**
  - Payment and notification are simulated, so no function needs the public internet. A NAT gateway would add hourly and data charges for nothing. Having no internet egress also makes data exfiltration from a compromised function harder.
  - Allowing the developer IP is the common approach for development and demo environments (we used the same approach with Azure Database for PostgreSQL in the midterm). It costs nothing extra and lets the demo show real tables.
- **Alternative considered:** a fully private database administered by a Lambda inside the VPC. This needs a paid Secrets Manager interface endpoint, and the demo would show data only as JSON output. Rejected for the demo environment.
- **Limitations / production note:**
  - The database endpoint is visible on the internet, even though only one IP can connect. In production the database would have no public endpoint, and administrators would connect through a bastion host or AWS Systems Manager Session Manager.
  - If the developer's IP changes (for example on another network), `DeveloperCidr` must be updated with a redeploy.
  - VPC-attached functions cannot call AWS services that need an interface endpoint (for example Secrets Manager) without additional cost. This is one of the reasons for D5.

### D5. Database authentication: IAM database authentication

- **Scenario:** Lambda functions need database credentials without storing passwords in code, environment variables or the repository.
- **Decision:** **IAM database authentication** over SSL/TLS, with two application users:
  - `order_app` – used by the order workflow Lambdas
  - `report_reader` – used by the reporting Lambda

  The master password is managed by RDS (stored in Secrets Manager) and used only for initial setup.
- **Reason:**
  - No passwords exist in the application.
  - Each Lambda execution role is granted `rds-db:connect` only for its own database user, following the course principle of "roles, not users, for applications" and least privilege.
  - Tokens are signed locally by the SDK, so no network call (and no VPC endpoint) is needed.
- **Implementation:** RDS `EnableIAMDatabaseAuthentication: true`; `GRANT rds_iam` to the application users in `db/users.sql`; token generation with `@aws-sdk/rds-signer`; RDS CA bundle packaged with the functions.
- **Limitations:**
  - AWS recommends IAM authentication for fewer than ~200 new connections per second. Connection reuse (D6) keeps us far below that.
  - The master user cannot use IAM authentication: once `rds_iam` is granted, PostgreSQL forces IAM login for that user.

### D6. Connection management: connection reuse and reserved concurrency; RDS Proxy documented, not implemented

- **Scenario:** PostgreSQL accepts a limited number of connections. On RDS the default is `LEAST({DBInstanceClassMemory/9531392}, 5000)`, so a small instance allows few connections. Measured on the deployed `db.t4g.micro` with `npm run db:show -- settings`: `max_connections` = 79, of which 3 are reserved for superusers (`superuser_reserved_connections`); RDS's own `rdsadmin` user held 2 at the time. Every concurrent Lambda instance opens its own connection. Architecture question 2 asks how the database handles an increasing number of concurrent Lambda invocations.
- **Decision:**
  1. **Connection reuse:** the connection is created outside the handler and reused across invocations, with a pool size of 1 per Lambda instance.
  2. **Reserved concurrency:** a cap on concurrent instances of each database function, so the total number of connections can never exceed the database limit. Throttled invocations are retried by Step Functions (`Lambda.TooManyRequestsException` is in the Retry configuration).
     - This is a template parameter (`ReservedConcurrencyPerFunction`, default 0 = off).
     - New AWS accounts often start with a total concurrency limit of 10, and Lambda always keeps 10 unreserved, so nothing can be reserved until the account limit is raised (Service Quotas).
     - The value 5 is the intended setting once that is done: 11 database functions × 5 = 55 connections at most.
  3. **RDS Proxy is not implemented.** It is the documented next step for high volume.
- **Reason:**
  - Each warm function instance holds at most one connection. At demo scale (one order at a time) only a few instances are warm, far below the limit, so a proxy would add a component and an hourly cost without a measurable benefit.
  - At the volume in the assignment scenario (up to 100,000 orders per hour during campaigns), many concurrent Lambda instances would exhaust the connections. RDS Proxy pools many Lambda connections into a few database connections, and it supports end-to-end IAM authentication, so D5 would not change.
- **Implementation:** `src/shared/db.mjs` (connection reuse, `max: 1`); `ReservedConcurrentExecutions` in `template.yaml`.
- **Limitations:**
  - Reserved concurrency deliberately caps throughput (backpressure): during a burst, orders wait in Step Functions retries instead of overloading the database.
  - RDS Proxy would add an hourly charge for as long as it exists.

### D7. Infrastructure as code: AWS SAM; workflow definitions in separate ASL JSON files

- **Decision:** All resources are defined in `template.yaml` (AWS SAM / CloudFormation). Workflow definitions live in `statemachines/*.asl.json` and are referenced from the template.
- **Reason:**
  - Reproducible deployment (`sam build && sam deploy`) and complete cleanup (`sam delete`), which matters for the "remove resources after the demo" guideline.
  - The repository naturally contains the required artifacts: ASL JSON, EventBridge rule configuration, Scheduler configuration and deployment instructions.
- **Packaging:** each function is bundled with esbuild (`BuildMethod: esbuild`), so a function contains only the code it imports. The pure functions are about 4 KB; the database functions about 500 KB including `pg` and the AWS SDK signer.
  - **Minification is disabled on purpose.** When minifying, esbuild renamed the error classes, so an error named `TransientDbError` arrived as `ec`. That would have silently broken every Retry and Catch rule. Error names are now written explicitly in `src/shared/errors.mjs`, and `tests/unit/errors.test.mjs` checks every error name used in the state machine against that file.
  - `sam build` was run locally, and every bundled handler was loaded and invoked in isolation to prove its dependencies are bundled.
- **Limitations:** There is a learning curve. esbuild must be installed on the build machine (`npm install -g esbuild`).

### D8. Region: eu-north-1 (Stockholm)

- **Scenario:** We initially preferred eu-west-1 (Ireland) because Step Functions quotas are higher in the large regions (US East (N. Virginia), US West (Oregon), Europe (Ireland)). The account was created with AWS's new sign-up experience, which places the project in a home Region chosen from the contact address.
- **Decision:** Deploy to the project's home Region, **eu-north-1 (Stockholm)**. All services used by the system are available there.
- **Consequence for scale:** Stockholm uses the lower "other regions" Step Functions quotas:
  - StartExecution token bucket: 800 with a refill of 150/s (large regions: 1,300 / 300/s).
  - State transitions: 800/s (large regions: 5,000/s).

  100,000 orders/hour (assignment scenario) ≈ 27.8 orders/s. With the measured 16 + (items) transitions per confirmed order, this is about 500 transitions/s for two-item orders (about 63% of the 800/s limit) and about 583/s for five-item orders (about 73%). Bursts within the hour push it higher. This is a concrete bottleneck discussed in the scalability answer.
- **Mitigations (not needed at demo scale):** request a quota increase (these are soft quotas), move to a large region, buffer with SQS, or move high-volume steps to Express (see D1).
- **Limitations:** The values above are the documented defaults (Step Functions developer guide, "Service quotas"); the account's own values can be seen on the Service Quotas page.

### D9. Query language: JSONata

- **Decision:** Both state machines use `QueryLanguage: JSONata`.
- **Reason:**
  - The "is any item out of stock?" condition requires filtering an array inside a Choice state, which JSONPath cannot do without an extra Lambda: `{% $count($states.input.items[sufficient = false]) > 0 %}`.
  - Workflow variables (`Assign`) keep values such as `orderId` available to later states without passing them through every output.
- **Limitations:** JSONata is newer (late 2024), so fewer public examples exist. The two query languages are not mixed.

### D10. Inventory: reserve before payment, compensate on failure (orchestrated saga with a hold)

- **Scenario:** When should inventory change, and what happens if two customers buy the last unit at the same time?
- **Decision:**
  - Products hold `stock_quantity` and `reserved_quantity`; available = stock − reserved.
  - **Before payment**, all items are reserved in one transaction with a conditional update.
  - After successful payment, the reservation is **committed** (stock and reserved both decrease).
  - If payment fails, a **compensation** step releases the reservation.
- **Reason:**
  - The conditional update lets only one of two concurrent buyers of the last unit succeed; the other receives zero updated rows and is rejected. This applies the row-level concurrency control and temporary hold patterns from the course.
  - Reserving before payment avoids the worse case of "payment taken but no stock".
  - Step Functions acts as the saga orchestrator.
- **Implementation:**
  - `reserveInventory` locks product rows **in sorted product ID order**, so concurrent orders cannot deadlock.
  - `releaseInventory` and `finalizeOrder` change the `inventory_reservations` status with `WHERE status = 'RESERVED'`, so a retried compensation can never release stock twice.
- **Alternative considered:** decrementing stock after payment. Rejected because a payment could succeed for an item that has since sold out, requiring a refund.
- **Limitations:** A reservation exists only while its workflow runs. There is no time-based expiry because the workflow always commits or releases it. A crash between these steps would need a cleanup job (not implemented).

### D11. Price snapshot at reservation time

- **Scenario:** Product prices may change; completed order amounts must not change.
- **Decision:** The unit price is read **under the same row lock** as the stock reservation and stored in `order_items.unit_price_at_purchase`. Totals are stored on the order.
- **Reason:** Reading the price during the earlier pre-check would leave a window in which the price could change before reservation. Historical amounts never depend on the current `products.unit_price`.
- **Implementation:** `reserveInventory`; test T10.

### D12. Duplicate detection: `orderId` as the idempotency key

- **Scenario:** How are duplicate submissions identified?
- **Decision:**
  - `orders.order_id` is the primary key.
  - The first step after loading inserts the order with `ON CONFLICT DO NOTHING` and stores the Step Functions **execution ID**.
  - If the row already exists **and belongs to a different execution**, the order is a duplicate and the workflow ends in the `DuplicateIgnored` Succeed state, before any payment or inventory change.
- **Reason:** This covers user resubmissions, re-uploads of the same file and EventBridge's at-least-once delivery. The execution ID check prevents a false duplicate when the register step itself is retried after a lost response.
- **Implementation:** `registerOrder`; `payments.order_id` is also a primary key (second layer: at most one payment per order).
- **Limitations:**
  - A resubmission with the same `orderId` but different content is also ignored. It is logged, not merged.
  - A resubmission of a previously rejected order is ignored too; the customer must use a new `orderId`.

### D13. Rejections end in Fail states with specific error names

- **Decision:** Business rejections end in the `OrderRejected` Fail state. Its error name is built from the stored rejection reason, for example:
  - `Order.INVALID_ORDER`
  - `Order.UNKNOWN_CUSTOMER`
  - `Order.CUSTOMER_BLOCKED`
  - `Order.UNKNOWN_PRODUCT`
  - `Order.OUT_OF_STOCK`
  - `Order.PAYMENT_DECLINED`
  - `Order.PAYMENT_UNAVAILABLE`
  - `Order.PROCESSING_ERROR`

  Technical failures end in their own Fail states:
  - `Order.MalformedFile`
  - `Order.PaymentOutcomeUnknown`
  - `Order.FinalizationFailed`
  - `Order.CompensationFailed`
  - `Order.RejectionFailed`
- **Reason:** The console shows at a glance which rule rejected the order, and successful and unsuccessful executions can be demonstrated clearly.
- **Limitations:** The CloudWatch `ExecutionsFailed` metric also counts business rejections. Operational alarms must filter on error name (for example, alarm only on the technical failure names).

### D16. Error handling after stock is reserved

- **Scenario:** A technical failure (not a business rule) can happen at any step. Which failures should trigger compensation?
- **Decision:**
  - **Before reservation:** after retries, a technical failure in the parallel checks rejects the order with `PROCESSING_ERROR`. No stock is held.
  - **After reservation, before payment** (reservation or total calculation fails unexpectedly): stock is released and the order is rejected with `PROCESSING_ERROR`. Stock is never held by a dead workflow.
  - **In the payment step:**
    - `PaymentPermanentError` releases the stock and rejects the order with `PAYMENT_DECLINED`.
    - `PaymentTemporaryError` that is still failing after 3 retries releases the stock and rejects the order with `PAYMENT_UNAVAILABLE`.
    - **Any other error** means the payment outcome is **unknown**: the money may or may not have been taken. It is resolved in three layers:
      1. **Idempotent retry:** `States.Timeout` and `Lambda.Unknown` are retried. This is safe because the payment is idempotent per `orderId`: if the earlier attempt charged the customer, the retry returns that payment instead of charging again.
      2. **Status check:** if the error persists, `CheckPaymentStatus` reads the recorded outcome, and the `ResolvePaymentOutcome` Choice decides:
         - `SUCCEEDED`: money was taken, so the workflow continues to `FinalizeOrder` and **never compensates**.
         - `FAILED`: stock is released and the order rejected with `PAYMENT_DECLINED`.
         - `PENDING` / `NONE` (no successful charge recorded): stock is released and the order rejected with `PAYMENT_UNAVAILABLE`.
      3. **Last resort:** if even the status check fails, the workflow ends in `Order.PaymentOutcomeUnknown` without compensation. The order stays visible for manual reconciliation.
  - **After payment:** forward recovery only (A5).
- **Reason:** Compensate only when the outcome is known. This follows the saga principle of compensating completed steps, not unknown ones. Blindly releasing stock could sell goods that were already paid for; blindly refunding could refund money that was never taken.
- **Implementation:**
  - `statemachines/order-processing.asl.json`: `ProcessPayment` retries, `CheckPaymentStatus`, `ResolvePaymentOutcome` and `PaymentNotTaken`.
  - `src/functions/check-payment-status`.
  - Tested by injecting crashes before and after the charge (`tests/integration/workflow-simulation.test.mjs`).
- **Limitations and real-world note:**
  - In this project the `payments` table is the source of truth, because the gateway is simulated and its decision is written atomically with the order status.
  - With a real provider, `CheckPaymentStatus` would call the provider's "retrieve payment" API using the `orderId` as idempotency key, since a crash between the gateway's approval and our database write is possible there.
- **Alternatives documented but not implemented:**
  - A scheduled reconciliation job that finds orders stuck in `RESERVED`/`PAID` and applies the same decision.
  - Reservation expiry (hold TTL), which needs a refund path for late successful payments.

### D17. Local verification of the workflow definitions

- **Decision:** The test suite includes a small interpreter for the subset of ASL/JSONata that we use (`tests/helpers/asl-simulator.mjs`). It runs the **real** `statemachines/*.asl.json` files against the real function code and an embedded PostgreSQL, so every mandatory scenario (T1–T11) is exercised before deployment.
- **Limitations:** The simulator does not model timeouts, retry delays, quotas or IAM. The deployed workflow on AWS remains the final verification, and those results are recorded in the test results section.

### D14. Least privilege and defense in depth

- Each Lambda has its own IAM role with only the permissions it needs. For example:
  - `loadOrder` can read S3 but cannot access the database.
  - Database functions have no S3 permissions.
- Database user permissions:
  - `order_app` has no `DELETE` privilege on any table.
  - On `products`, `order_app` may update **only** `stock_quantity` and `reserved_quantity`, so it **cannot change prices**.
  - `report_reader` can only `SELECT` from the view `v_order_report`. The view has no customer personal data.
- The report file is written to S3 by the Step Functions S3 integration, not by the Lambda, so the reporting Lambda has no S3 permission at all.
- Database functions have no internet egress (no NAT, no public IP) and no route to any AWS service, so a compromised function cannot send data out.
- No long-lived AWS access keys exist anywhere. The developer machine uses `aws login`, which issues temporary credentials that expire automatically.
- The grants are verified by an automated test (`npm run test:db`). For example, `order_app` gets "permission denied" when it tries to change a price or delete an order.

### D15. Event filtering for the S3 trigger

- **Decision:**
  - Incoming orders and generated reports are stored in **separate buckets**.
  - The EventBridge rule matches the following, and nothing else:
    - `source: aws.s3`
    - `detail-type: Object Created`
    - the orders bucket name
    - key prefix `orders/incoming/` and suffix `.json`
    - object size > 0
- **Reason:** Reports can never trigger the order workflow (no recursion). Folder markers, empty files and other file types are ignored.

---

## Part B – Business assumptions

### A1. What is a valid order?

- **Scenario:** The assignment does not define validity.
- **Decision:** An order is valid when all of the following hold:
  - `orderId` matches `ORD-<digits>`; `customerId` matches `CUST-<digits>`.
  - `items` is an array of 1–50 entries; each entry has a `productId` and an integer `quantity` between 1 and 100.
  - The same `productId` does not appear twice.
  - `paymentMethod` is one of `CREDIT_CARD`, `DEBIT_CARD` or `BANK_TRANSFER`.
  - `deliveryType` is `STANDARD` or `EXPRESS`.

  These checks run in `validateOrder` without database access. Whether the customer and the products exist is checked against the database in the next step; unknown IDs lead to rejection.
- **Reason:** Cheap checks first; the database is not queried for malformed orders.
- **Limitations:** A file without a usable `orderId` (or invalid JSON) cannot be tracked, because `orderId` is the idempotency key. It ends in the `MalformedOrderFile` Fail state and is logged, but it is not persisted.

### A2. Unknown customers and the `orders.customer_id` foreign key

- **Decision:** `orders.customer_id` has **no foreign key**. An order referencing an unknown customer is stored and then rejected with `UNKNOWN_CUSTOMER`.
- **Reason:** Every submission outcome must be persisted (and counted as rejected in reports). With a foreign key, the insert would fail before the rejection could be recorded.
- **Integrity guarantee:**
  - An order can only reach `CONFIRMED` after the customer check succeeded.
  - `order_app` cannot delete customers.
  - `order_items` keeps its foreign keys to `orders` and `products`, because items are only written after the products are verified.
- **Alternative considered:** a separate `order_submissions` table with foreign keys only on accepted orders. This keeps integrity fully in the database but needs two tables and a combined report query.

### A3. Discount and delivery charge

- **Decision:**
  - The 10% discount applies when the **items subtotal is strictly greater than $500**. Exactly $500.00 does not qualify.
  - The discount is calculated on the items subtotal only.
  - The $15 express charge is added after the discount and is not discounted.
  - All money calculations are done in integer cents; the database stores `NUMERIC(10,2)`. The 10% discount is rounded half up to the cent.
- **Example (ORD-1001):** 2 × $120 + $300 = $540 → −$54 → +$15 → **$501**.

### A4. Temporary vs permanent payment failure

- **Decision:**
  - The simulated payment Lambda throws `PaymentTemporaryError` (gateway timeout or unavailable) or `PaymentPermanentError` (card declined, insufficient funds).
  - Temporary errors are retried 3 times with exponential backoff and jitter. If retries are exhausted, the failure is treated as permanent.
  - Simulation is controlled by an optional order field `paymentScenario`: `SUCCESS` (default), `TEMP_FAIL_ONCE`, `TEMP_FAIL_ALWAYS` or `PERMANENT_FAIL`. `TEMP_FAIL_ONCE` uses the attempt counter stored in `payments.attempts`, so the first attempt fails and the retry succeeds. The stored counter also serves as evidence of the retries in the demo.
  - A payment that never succeeded because retries ran out stays `PENDING` until `rejectOrder` closes it as `FAILED` in the same transaction that rejects the order.
- **Reason:** The assignment allows extending the order structure and simulating payment.
- **Limitations:** In a real gateway, the distinction would come from the provider's error codes.

### A5. Payment succeeds but a later step fails

- **Decision:** **Forward recovery.**
  - The payment Lambda records the payment and sets the order to `PAID` in one transaction.
  - `finalizeOrder` (commit inventory + `CONFIRMED` + notification outbox row, all in one transaction) is idempotent and is retried with backoff.
  - If retries are exhausted, the execution fails with `Order.FinalizationFailed`. The order stays `PAID` with its reservation held: a consistent, recoverable state that is visible in monitoring.
- **Reason:** The only missing work is a database update. Refunding a customer because of a transient database error would be poor business behaviour.
- **Limitations:** An automated reconciliation job for `PAID` orders is described but not implemented.

### A6. Notification failure

- **Decision:**
  - Notifications use the **transactional outbox** pattern. The notification row is inserted as `PENDING` in the same transaction that confirms or rejects the order.
  - `sendNotification` simulates sending and marks the row `SENT`.
  - If it fails, the Catch path still ends the workflow in its normal end state: the order remains `CONFIRMED` (or `REJECTED`), and the notification stays `PENDING`/`FAILED`.
  - Payment is never repeated, because notification comes after payment and has its own Catch.
- **Reason:** This solves the dual-write problem between updating the order and sending the message.
- **Limitations:** Re-sending pending notifications (an outbox relay) is not implemented. Simulation uses the `notificationScenario: FAIL` test field.

### A7. Notifications for rejected orders

- **Decision:** Customers are notified for both confirmed and rejected orders. If the customer is unknown, the notification is `SKIPPED`.
- **Limitations:** An order from an unknown customer is rejected without any message, because there is no address to send it to. The rejection is visible only in the database and in the report.

### A8. When is inventory updated?

- **Decision:**
  - **Reserved** after the eligibility and availability checks pass.
  - **Committed** (stock decreases) when the order is confirmed.
  - **Released** if payment fails.

  Only successfully completed orders permanently reduce `stock_quantity`. See D10.

### A9. Concurrent access to the same product

- **Decision:** See D10. Conditional updates in a transaction with sorted lock ordering. The earlier availability check in the Map state is a **non-locking pre-check** used only to fail fast; the reservation is the guarantee.
- **Limitations:** The local tests run the two orders one after the other, because the embedded test database (PGlite) has one connection. Truly simultaneous requests rely on PostgreSQL row locking and were not load-tested.

### A10. Reporting period

- **Decision:**
  - Demo: EventBridge Scheduler `rate(5 minutes)`; each report covers the 5 minutes before the scheduled time.
  - Production (documented): `cron(5 0 * * ? *)` in `Europe/Istanbul`, covering the **previous calendar day** [00:00, 24:00).
  - The period is computed from the scheduler's **scheduled time**, not from the current clock, so re-runs and delayed runs produce the same report.
- **Reason:** Running at 23:00 would leave orders between 23:00 and 24:00 in an ambiguous period. The 5-minute delay lets orders that are in flight at midnight finish.
- **Counting rules:**
  - Only orders in a final state (`CONFIRMED`, `REJECTED`) are counted, by `processed_at`.
  - In-flight orders are counted in the next period.
  - Duplicates never create rows.
  - Revenue is the sum of `total_amount` of `CONFIRMED` orders.
- **Report location:** `s3://<reports-bucket>/reports/<period-type>/<period-end>.json`. A re-run overwrites the same object (idempotent).
- **Limitations:** The daily production schedule is documented and configurable through the template parameters, but only the 5-minute demo schedule was run in this project.

### A11. No orders in the reporting period

- **Decision:** The report is still generated, with zero values and `"noOrders": true`, as evidence that the scheduled job ran.
- **Limitations:** With the 5-minute demo schedule this creates many small files (288 per day); the daily schedule creates one.

---

## Part C – Order status lifecycle

```
RECEIVED ──► RESERVED ──► PAID ──► CONFIRMED
    │            │
    └────────────┴──► REJECTED
```

Every transition is performed with `WHERE status = '<expected previous status>'`, so an invalid transition (for example confirming a rejected order) is impossible.

# Serverless Order Processing with AWS Workflows

SE 4458 – Software for Large Scale Systems
Assignment: Serverless Order Processing with AWS Workflows (Group A) – Enes Çağrı Ertaş

## 1. Application overview

An online store receives customer orders as JSON files. This project processes those
orders automatically on AWS with a serverless, event-driven architecture:

- **An order starts by itself.** Uploading an order file to `s3://<orders bucket>/orders/incoming/`
  emits an S3 event; an EventBridge rule filters it and starts the order workflow.
  There is no manual start.
- **AWS Step Functions orchestrates the order.** The order workflow checks for duplicates,
  validates the order, checks the customer and every product in parallel, reserves
  stock, calculates the total, takes the payment, finalises the order and notifies
  the customer. Every failure path is handled inside the workflow
  (retry, compensation or a clear rejection).
- **Business logic lives in 14 single-purpose Lambda functions**, each with its own IAM role.
- **Amazon RDS for PostgreSQL** stores customers, products, orders and order items,
  plus the reservations, payments and notifications needed to keep the process
  consistent.
- **A scheduled report.** EventBridge Scheduler starts a second (Express) workflow every
  5 minutes in the demo setup. It counts the orders processed in the period
  (total, successful, rejected), sums the revenue and stores the report as JSON in a separate
  S3 bucket.

Business rules implemented (see section 5 for the assumptions behind each):

| Rule | Implementation |
|---|---|
| 10% discount when the item subtotal is above $500 | `calculate-total` |
| $15 fee for express delivery (not discounted) | `calculate-total` |
| The price paid is the price when the stock is reserved; later price changes do not affect it | `order_items.unit_price_at_purchase` |
| Inventory is reduced only for confirmed orders | reserve, then `finalize-order` commits |
| Duplicate submissions are ignored | `orders.order_id` primary key, checked by `register-order` |
| Temporary payment failures are retried, permanent ones reject the order | `Retry` / `Catch` on `ProcessPayment` |
| A failed notification does not cancel a paid order | `Catch` on `SendNotification`, status recorded |

Everything is defined as code in [`template.yaml`](template.yaml) (AWS SAM) and deployed to
`eu-north-1` (Stockholm).

## 2. System architecture

```mermaid
flowchart TB
    user([Customer / test script]) -- "upload order JSON" --> ob[("S3 orders bucket<br/>orders/incoming/*.json")]
    ob -- "Object Created event" --> rule{{"EventBridge rule<br/>key orders/incoming/*.json<br/>size &gt; 0"}}
    rule -- "StartExecution<br/>(retries, then DLQ)" --> osm
    rule -. "undeliverable events" .-> dlq[["SQS dead-letter queue"]]

    subgraph osm ["Order workflow (Step Functions, STANDARD)"]
        direction TB
        L1["load-order"] --> L2["register-order"] --> L3["validate-order"]
        L3 --> P{{"Parallel"}}
        P --> L4["check-customer"]
        P --> M{{"Map: per item"}} --> L5["check-item"]
        L4 & L5 --> L6["reserve-inventory"] --> L7["calculate-total"] --> L8["process-payment"]
        L8 --> L9["finalize-order"] --> L10["send-notification"]
        L8 -. "unknown outcome" .-> L11["check-payment-status"]
        L8 -. "failed" .-> L12["release-inventory"]
        L12 -.-> L13["reject-order"]
    end

    sched(["EventBridge Scheduler<br/>rate(5 minutes)"]) -- "StartExecution" --> rsm

    subgraph rsm ["Reporting workflow (Step Functions, EXPRESS)"]
        direction TB
        R1["generate-report"] --> R2["S3 PutObject<br/>(SDK integration)"]
    end

    R2 --> rb[("S3 reports bucket<br/>reports/5min/*.json")]

    subgraph vpc ["VPC 10.20.0.0/16"]
        db[("RDS PostgreSQL<br/>orders_db")]
    end

    osm -- "IAM DB auth as order_app" --> db
    R1 -- "IAM DB auth as report_reader<br/>(one read-only view)" --> db
    L1 -- "GetObject" --> ob
```

A rendered copy of this diagram is kept in [docs/architecture.png](docs/architecture.png).

### Components

| Component | Purpose | Notes |
|---|---|---|
| S3 orders bucket | Receives order files | Private, encrypted, sends events to EventBridge |
| EventBridge rule | Starts the order workflow | Matches only `orders/incoming/*.json` with size > 0, so reports, other folders and empty files never start a workflow (D15); failed deliveries are retried and then kept in an SQS dead-letter queue |
| Order workflow | Orchestrates one order | Standard workflow (D1): exactly-once steps, full execution history, up to one year duration |
| 14 Lambda functions | One business step each | Node.js 24, arm64; 11 of them run in the VPC because they use the database |
| RDS PostgreSQL 18 | System of record | Relational data, transactions and row locks (D3); IAM authentication, TLS only (D5) |
| EventBridge Scheduler | Starts the report | `rate(5 minutes)` for the demo; a daily schedule for production is described in A10 |
| Reporting workflow | Builds and stores the report | Express workflow (D2): short, cheap, high frequency |
| S3 reports bucket | Stores reports | Separate bucket, so a report can never trigger the order workflow |
| CloudWatch Logs, X-Ray | Monitoring | Execution logs of both workflows, JSON logs of every Lambda, traces |

### Networking and security

- The database runs in a dedicated VPC created by the template. Its security group accepts
  connections only from the Lambda security group and from one developer IP address
  (`DeveloperCidr`), which is used by the `npm run db:*` admin scripts (D4).
- Only the Lambda functions that use the database are attached to the VPC. `load-order`,
  `validate-order` and `calculate-total` do not need it and stay outside.
- No passwords exist in code or configuration. Lambda functions log in with short-lived IAM
  authentication tokens. The master password is generated and kept by RDS in Secrets Manager
  and is read only by the admin script on the developer's machine.
- Least privilege (D14): each Lambda function has its own IAM role, and the database
  has two application users. `order_app` cannot delete rows or change prices;
  `report_reader` can read one reporting view and nothing else. The reporting Lambda has no S3
  permission at all; Step Functions writes the report.

### Repository layout

| Assignment item | Where |
|---|---|
| Lambda function source code | [`src/functions/`](src/functions/) (14 functions, one folder each), shared code in [`src/shared/`](src/shared/) |
| Step Functions definitions (ASL JSON) | [`statemachines/order-processing.asl.json`](statemachines/order-processing.asl.json), [`statemachines/reporting.asl.json`](statemachines/reporting.asl.json) |
| EventBridge rule configuration | [`template.yaml`](template.yaml), `OrderProcessingStateMachine` → `Events` → `OrderFileUploaded` |
| EventBridge Scheduler configuration | [`template.yaml`](template.yaml), `ReportingStateMachine` → `Events` → `ReportSchedule` |
| Database schema | [`db/schema.sql`](db/schema.sql), users and permissions in [`db/users.sql`](db/users.sql) |
| Initialisation script and sample data | [`db/seed.sql`](db/seed.sql), loaded by [`scripts/db-admin.mjs`](scripts/db-admin.mjs) (`npm run db:setup`) |
| Sample order files and test data | [`events/orders/`](events/orders/); sample S3 and scheduler events in [`events/`](events/) |
| Architecture diagram | above, and [`docs/architecture.png`](docs/architecture.png) |
| Test scenarios and results | section 7, screenshots in [`docs/screenshots/`](docs/screenshots/), automated tests in [`tests/`](tests/) |
| Decision log | [`docs/design-decisions.md`](docs/design-decisions.md) |

## 3. Workflow descriptions

Both workflows are written in Amazon States Language with the JSONata query language (D9):
[`statemachines/order-processing.asl.json`](statemachines/order-processing.asl.json) and
[`statemachines/reporting.asl.json`](statemachines/reporting.asl.json). Values needed by later
steps (order, amounts, payment, rejection reason) are kept in workflow variables (`Assign`), so
each Lambda function receives only the data it needs.

### 3.1 Order processing workflow

**Type:** Standard (D1). **Started by:** the EventBridge rule, one execution per uploaded file.
**Time limits:** 15 minutes for the whole execution, 30 seconds for each task; the functions themselves time out after 20 seconds.

The successful path:

| # | State | Type | What it does |
|---|---|---|---|
| 1 | `LoadOrder` | Task | Reads the uploaded file from S3 and parses the JSON |
| 2 | `RegisterOrder` | Task | Inserts the order with status `RECEIVED`. If the `orderId` already exists from another execution, returns `duplicate: true`; a retry of the same execution is not treated as a duplicate |
| 3 | `IsDuplicate` | Choice | Duplicate → `DuplicateIgnored` (Succeed). Nothing else is done (D12) |
| 4 | `ValidateOrder` | Task | Checks the structure and the values of the order (A1). Returns every error found, not only the first one |
| 5 | `IsValid` | Choice | Invalid → `RejectOrder` with `INVALID_ORDER` |
| 6 | `CheckCustomerAndItems` | **Parallel** | Branch 1: `CheckCustomer` (exists, active). Branch 2: `CheckItems` |
| 6a | `CheckItems` | **Map** | Runs `CheckItem` for every order line, up to 10 at a time (product exists, stock available) |
| 7 | `EvaluateChecks` | Choice | Rejects with `UNKNOWN_CUSTOMER`, `CUSTOMER_BLOCKED`, `UNKNOWN_PRODUCT` or `OUT_OF_STOCK` |
| 8 | `ReserveInventory` | Task | Reserves the stock of all items in one transaction and copies the current prices into `order_items` (D10, D11). Status `RESERVED` |
| 9 | `CalculateTotal` | Task | Subtotal, 10% discount above $500, $15 express fee (A3) |
| 10 | `ProcessPayment` | Task | Simulated payment, recorded in `payments`. Status `PAID` |
| 11 | `FinalizeOrder` | Task | Turns the reservation into a real stock decrease, stores the amounts, status `CONFIRMED`, queues the notification in the same transaction (A8, A6) |
| 12 | `SendNotification` | Task | Simulated e-mail to the customer |
| 13 | `RouteOutcome` | Choice | `CONFIRMED` → `OrderConfirmed` (Succeed), otherwise → `OrderRejected` (Fail) |

**Retry rules.** Every Lambda task retries short Lambda service errors
(`Lambda.ServiceException`, `Lambda.TooManyRequestsException`, …) up to 4 times with exponential
backoff and jitter. Tasks that use the database also retry `TransientDbError` (deadlock,
serialization failure, lock timeout, lost connection). These are errors where trying again is safe
because every step is idempotent.

**Error handling (Catch) and compensation:**

| Where it fails | Handling | Result |
|---|---|---|
| `LoadOrder`: file is not valid JSON | `Catch` → `MalformedOrderFile` | Fail `Order.MalformedFile`. No order exists, so there is nothing to reject |
| `ValidateOrder` / `EvaluateChecks` | Choice → `RejectOrder` | Fail `Order.<REASON>`, rejection stored and the customer notified |
| `CheckCustomerAndItems`: unexpected error | `Catch` → `RejectOrder` | Reason `PROCESSING_ERROR` |
| `ReserveInventory`: stock was taken by another order | `Catch OutOfStockError` → `RejectOrder` | Reason `OUT_OF_STOCK`. Nothing was reserved, the transaction was rolled back |
| `ReserveInventory` / `CalculateTotal`: other error | `Catch` → `ReleaseInventory` → `RejectOrder` | Reason `PROCESSING_ERROR`, reserved stock returned |
| `ProcessPayment`: temporary failure | `Retry PaymentTemporaryError` up to 3 more attempts, exponential backoff from 2 s with jitter | Usually succeeds on a retry (T6) |
| `ProcessPayment`: still failing after the retries | `Catch PaymentTemporaryError` → `ReleaseInventory` → `RejectOrder` | Reason `PAYMENT_UNAVAILABLE` |
| `ProcessPayment`: card declined | `Catch PaymentPermanentError` → `ReleaseInventory` → `RejectOrder` | Reason `PAYMENT_DECLINED`, not retried (T7) |
| `ProcessPayment`: timeout or unknown error | Retried twice with the same idempotency key, then `Catch` → `CheckPaymentStatus` → `ResolvePaymentOutcome` | `SUCCEEDED` → continue to `FinalizeOrder` (never compensate). `FAILED` → release, reject with `PAYMENT_DECLINED`. `PENDING` or no record → release, reject with `PAYMENT_UNAVAILABLE`. If the status check itself fails → Fail `Order.PaymentOutcomeUnknown` for manual review (D16) |
| `FinalizeOrder` after a successful payment | Retried; then `Catch` → Fail `Order.FinalizationFailed` | The payment is **not** reversed automatically; see A5 and section 8.5 |
| `ReleaseInventory` / `RejectOrder` fail | `Catch` → Fail `Order.CompensationFailed` / `Order.RejectionFailed` | Raised for an operator, never hidden |
| `SendNotification` fails | `Catch` → `RouteOutcome`, `notificationStatus = FAILED` | The order keeps its result; the notification row stays `FAILED`, so it can be found and resent; an automatic resend job is not implemented (A6) |

**Why a rejected order ends in a Fail state (D13).** A rejected order is a correct business result,
but ending it in `Fail` makes it visible as "Failed" in the Step Functions console and in CloudWatch
metrics, and the error name says why, for example `Order.OUT_OF_STOCK` or `Order.PAYMENT_DECLINED`.
The rejection is stored in the database and the customer is notified **before** the Fail state is
reached. Technical failures use different names (`Order.CompensationFailed`, …), so the two
kinds of failure can be told apart at a glance.

**Order status lifecycle:**
`RECEIVED → RESERVED → PAID → CONFIRMED`; `REJECTED` can be reached from `RECEIVED` or `RESERVED`.
The database enforces each transition with a conditional `UPDATE ... WHERE status = ...`, so a step that
runs twice cannot move an order backwards.

A confirmed order with *n* items makes 16 + *n* state transitions; 18 were measured on AWS
for ORD-1001 (2 items).

### 3.2 Scheduled reporting workflow

**Type:** Express (D2). **Started by:** EventBridge Scheduler `se4458-order-processing-report-schedule`,
`rate(5 minutes)` in UTC for the demo. **Time limit:** 2 minutes.

| # | State | Type | What it does |
|---|---|---|---|
| 1 | `GenerateReport` | Task (Lambda) | Works out the period from the scheduled time (the previous full 5 minutes), then reads the `v_order_report` view as `report_reader` |
| 2 | `SaveReport` | Task (S3 SDK integration) | Step Functions writes `reports/5min/<period end>.json` to the reports bucket |
| 3 | `ReportStored` | Succeed | |

The period is calculated from the scheduler's `scheduled-time`, not from the clock when the Lambda runs,
so a late or retried run still reports the same period and overwrites the same file (A10).

Report format:

```json
{
  "reportType": "EVERY_5_MINUTES",
  "periodStart": "2026-12-21T18:10:00.000Z",
  "periodEnd": "2026-12-21T18:15:00.000Z",
  "generatedAt": "2026-12-21T18:16:28.850Z",
  "totalProcessedOrders": 3,
  "successfulOrders": 2,
  "rejectedOrders": 1,
  "totalRevenue": "808.50",
  "currency": "USD",
  "rejectionsByReason": { "PAYMENT_DECLINED": 1 },
  "noOrders": false
}
```

An order is counted in the period in which it reached its final status (`CONFIRMED` or `REJECTED`,
column `processed_at`). Revenue is the sum of `total_amount` of confirmed orders. Duplicates are never
counted, because a duplicate never creates a second order. A period with no orders still produces
a report with zeros and `"noOrders": true` (A11).

Both tasks retry transient errors (`TransientDbError`, Lambda service errors, S3 errors) up to 3–4 times.

## 4. Database design and selection

**Choice: Amazon RDS for PostgreSQL 18** (`db.t4g.micro`, single-AZ, encrypted storage, TLS required) (D3).

Why a relational database fits this system:

- Customers, products, orders and order items are naturally related records. Foreign keys and
  `CHECK` constraints keep invalid data out even if a Lambda function has a bug.
- Reserving stock for all items of an order must be **all or nothing**. A transaction gives this directly.
- The "last unit" problem is solved with one conditional `UPDATE` (see below), which needs no extra locking code.
- Duplicate detection is a primary key plus `INSERT ... ON CONFLICT DO NOTHING`.
- The report needs only two short queries over one view: one `COUNT`/`SUM` query for the totals and revenue, and one `GROUP BY` for the rejection reasons.

The price of this choice is connection management. Every Lambda instance opens its own
connection, and a small instance accepts a limited number of them. Section 8.2 explains how the system
handles this and what would change at a higher load.

### Schema

The full schema is in [`db/schema.sql`](db/schema.sql); sample data is in [`db/seed.sql`](db/seed.sql).

```mermaid
erDiagram
    customers ||--o{ orders : "places (not enforced, A2)"
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "is ordered in"
    orders ||--o| inventory_reservations : "holds stock with"
    orders ||--o| payments : "is paid by"
    orders ||--o{ notifications : "is announced by"

    customers {
        varchar customer_id PK
        varchar name
        varchar email
        varchar status "ACTIVE | BLOCKED"
    }
    products {
        varchar product_id PK
        numeric unit_price
        int stock_quantity
        int reserved_quantity "never above stock"
    }
    orders {
        varchar order_id PK "idempotency key"
        text customer_id
        varchar status "RECEIVED .. CONFIRMED | REJECTED"
        varchar rejection_reason
        numeric subtotal
        numeric discount
        numeric delivery_fee
        numeric total_amount
        text execution_id
        timestamptz processed_at
    }
    order_items {
        varchar order_id PK, FK
        varchar product_id PK, FK
        int quantity "1..100"
        numeric unit_price_at_purchase
    }
    inventory_reservations {
        varchar order_id PK, FK
        varchar status "RESERVED | COMMITTED | RELEASED"
    }
    payments {
        varchar order_id PK, FK "one payment per order"
        numeric amount
        varchar status "PENDING | SUCCEEDED | FAILED"
        int attempts
        varchar transaction_ref
    }
    notifications {
        bigint notification_id PK
        varchar order_id FK
        varchar type "ORDER_CONFIRMED | ORDER_REJECTED"
        varchar status "PENDING | SENT | FAILED | SKIPPED"
    }
```

| Table | Purpose | Key rules |
|---|---|---|
| `customers` | Customer master data | `status` is `ACTIVE` or `BLOCKED` |
| `products` | Price and stock | `available = stock_quantity - reserved_quantity`; the database rejects `reserved_quantity > stock_quantity` |
| `orders` | One row per order | `order_id` primary key detects duplicates; a rejected order must have a reason; a final order must have `processed_at`; a confirmed order must have all amounts |
| `order_items` | Order lines | `unit_price_at_purchase` keeps the price paid (D11) |
| `inventory_reservations` | Stock held for an order | `RESERVED` → `COMMITTED` (confirmed) or `RELEASED` (rejected) |
| `payments` | Payment ledger | One row per order, so a payment can never be taken twice; `attempts` counts tries |
| `notifications` | Messages to the customer (outbox) | One per order and type; written in the same transaction as the order result; a `FAILED` row shows what still has to be sent (A6) |
| `v_order_report` (view) | Input of the report | Only final orders and only five columns |

`orders.customer_id` deliberately has **no foreign key**. An order from an unknown customer is still
stored, so it can be rejected and reported as `UNKNOWN_CUSTOMER` instead of being lost (A2).

### How stock stays correct

Stock changes in two steps (D10):

1. **Reserve** (before payment), one transaction for all items, in product-ID order so two orders
   cannot deadlock each other:
   ```sql
   UPDATE products
      SET reserved_quantity = reserved_quantity + $qty
    WHERE product_id = $id
      AND stock_quantity - reserved_quantity >= $qty;
   ```
   If no row is updated, there is not enough stock. The whole transaction is rolled back and the order is rejected.
2. **Commit** (after payment) by `FinalizeOrder`: `stock_quantity` and `reserved_quantity` both go down by
   the quantity. **Release** (after a failure) by `ReleaseInventory`: only `reserved_quantity` goes down.

So customers can never buy more units than exist, and stock is not lost when a payment fails.

### Database users (least privilege, D14)

Lambda functions never use the master user. They log in with IAM authentication as one of two users
([`db/users.sql`](db/users.sql)):

| User | Used by | Can do |
|---|---|---|
| `order_app` | the 10 order Lambda functions in the VPC | Read customers and products; change only the stock columns of products; insert and update orders, items, reservations, payments and notifications. **No** `DELETE`, cannot change prices or customers |
| `report_reader` | `generate-report` | `SELECT` on `v_order_report` only |

The master user is used only by the admin script (`npm run db:*`) from the developer's machine.

## 5. Business assumptions and design decisions

The assignment leaves several rules open. This section answers each question listed in the assignment
with the same five points: the **scenario** (what is unclear), the **decision**, the **reason**, the
**implementation** and the **limitations**. Section 5.2 adds the other assumptions that change the
behaviour of the system, and section 5.3 lists the architectural decisions.

The complete decision log, with alternatives considered, is in
[docs/design-decisions.md](docs/design-decisions.md). The IDs (A1, D10, …) refer to it.

### 5.1 Questions from the assignment

#### What is a valid order? (A1)

- **Scenario:** The assignment gives an example order but no validity rules.
- **Decision:** An order is valid when:
  - `orderId` matches `ORD-<digits>` and `customerId` matches `CUST-<digits>`;
  - `items` has 1–50 lines, each with a `productId` and an integer `quantity` from 1 to 100;
  - no `productId` appears twice;
  - `paymentMethod` is `CREDIT_CARD`, `DEBIT_CARD` or `BANK_TRANSFER`;
  - `deliveryType` is `STANDARD` or `EXPRESS`.

  Whether the customer and the products exist is checked in the next step against the database.
- **Reason:** Cheap checks come first, so the database is not queried for orders that are malformed anyway.
  All errors are reported together, which makes a rejected order easy to correct.
- **Implementation:** `src/functions/validate-order`, rules in `src/shared/business-rules.mjs`; Choice `IsValid`
  rejects with `INVALID_ORDER` and the list of errors in the Fail cause (T2).
- **Limitations:** A file that is not valid JSON has no usable `orderId`, which is the idempotency key, so it
  cannot be stored as an order. It ends in Fail `Order.MalformedFile` and is visible only in the execution history.

#### When are inventory quantities updated? (A8, D10)

- **Scenario:** Stock could be reduced when the order arrives, when it is paid or when it is confirmed.
- **Decision:** Stock is **reserved** after the customer and availability checks pass, **committed** (really reduced)
  when the order is confirmed, and **released** if the order fails after the reservation.
- **Reason:** Reserving before payment avoids the worst case, taking a payment for an item that has just sold out.
  Committing only at confirmation means that only completed orders permanently reduce stock.
- **Implementation:** `reserve-inventory`, `finalize-order`, `release-inventory`; columns
  `products.reserved_quantity` and table `inventory_reservations` (section 4). Verified in T1, T5 and T9.
- **Limitations:** A reservation lives only as long as its workflow. The workflow always commits or releases it, but if
  an execution failed in a way that skipped both (for example `Order.CompensationFailed`), the stock stays reserved
  until an operator releases it. A cleanup job is described, not implemented.

#### How are temporary and permanent payment failures distinguished? (A4)

- **Scenario:** Payment is simulated, so the assignment leaves it open how a failure is classified.
- **Decision:** The payment function throws `PaymentTemporaryError` (gateway unavailable) or `PaymentPermanentError`
  (card declined). Temporary errors are retried up to 3 more times with exponential backoff and jitter. A permanent
  error is not retried. If the temporary error continues after the retries, the order is rejected with
  `PAYMENT_UNAVAILABLE`; a declined card gives `PAYMENT_DECLINED`.
- **Reason:** Retrying makes sense only when the next attempt can succeed. A declined card will be declined again.
- **Implementation:** `process-payment`; the test field `paymentScenario` (`SUCCESS`, `TEMP_FAIL_ONCE`,
  `TEMP_FAIL_ALWAYS`, `PERMANENT_FAIL`) selects the behaviour. `payments.attempts` records every attempt and serves as
  evidence of the retries (T6: 2 attempts, T7: 1 attempt).
- **Limitations:** With a real payment provider, the classification would come from the provider's error codes.

#### What happens if payment succeeds but a later step fails? (A5, D16)

- **Scenario:** After the money is taken, `FinalizeOrder` (or a later step) could fail.
- **Decision:** **Forward recovery**: a paid order is never cancelled because of a technical error. `FinalizeOrder` is
  idempotent and retried. If it still fails, the execution ends in Fail `Order.FinalizationFailed` and the order stays
  `PAID` with its stock reserved, a consistent state that can be finished later. A notification failure after
  confirmation does not affect the order at all (next question).
- **Reason:** The missing work is only a database update. Refunding a customer because of a short database outage
  would be poor business behaviour.
- **Implementation:** payment and `PAID` status are written in one transaction (`process-payment`); commit of stock,
  amounts, `CONFIRMED` and the notification row in one transaction (`finalize-order`). If the result of the payment
  call itself is unknown, `CheckPaymentStatus` decides whether the money was taken before anything is compensated (D16).
- **Limitations:** There is no automatic job that completes orders stuck in `PAID`; the Fail state makes them visible
  in monitoring. Section 8.5 describes how this would be closed in production.

#### How are duplicate order submissions identified? (D12)

- **Scenario:** The same order can arrive twice: the customer resubmits, the file is uploaded again, or EventBridge
  delivers the event twice (its delivery is at-least-once).
- **Decision:** `orderId` is the idempotency key. The first step inserts the order with
  `ON CONFLICT DO NOTHING` and stores the Step Functions execution ID. If the row already exists and belongs to
  **another** execution, the new execution ends in `DuplicateIgnored` (Succeed) before any payment or stock change.
- **Reason:** The database primary key is the only check that is safe when two executions run at the same moment.
  The execution ID prevents a false duplicate when the register step itself is retried.
- **Implementation:** `register-order`; `payments.order_id` is also a primary key, a second layer that makes a
  second payment impossible. Verified in T8 (one payment, stock unchanged).
- **Limitations:** A resubmission with the same `orderId` but different content is ignored, not merged. A rejected
  order cannot be retried with the same `orderId`; the customer needs a new one.

#### What happens if customer notification fails? (A6, A7)

- **Scenario:** Sending the e-mail can fail after the order has already been confirmed or rejected.
- **Decision:** The order keeps its result. The notification is recorded as a row (**transactional outbox**), written in
  the same transaction that confirms or rejects the order. If sending fails, the row is marked `FAILED` and the
  workflow still ends normally. Customers are notified about rejected orders too; when the customer is unknown,
  there is nobody to notify and the row is `SKIPPED` (A7).
- **Reason:** Cancelling a paid order because an e-mail could not be sent would be wrong. The outbox guarantees that a
  confirmed order always has a notification record, so no message is silently lost.
- **Implementation:** `finalize-order` and `reject-order` insert the row, `send-notification` sends it, `Catch` on
  `SendNotification` continues to `RouteOutcome`. Verified with scenario x01: ORD-1011 `CONFIRMED`, notification `FAILED`.
- **Limitations:** Sending is simulated (test field `notificationScenario: FAIL`). A job that resends `FAILED` or
  `PENDING` notifications is not implemented.

#### What reporting period does the scheduled report cover? (A10)

- **Scenario:** The assignment asks for a periodic report but does not set the period.
- **Decision:** For the demo, the report runs every 5 minutes and covers the previous full 5 minutes. For production,
  the documented setting is once a day at 00:05 Europe/Istanbul (`cron(5 0 * * ? *)`) covering the previous calendar
  day. An order belongs to the period in which it reached its final status (`processed_at`). Revenue is the sum of
  confirmed orders.
- **Reason:** A 5-minute period lets the report be shown in the demo. The period is computed from the scheduler's
  planned time, not from the clock at run time, so a delayed or repeated run reports exactly the same period.
- **Implementation:** schedule parameters `ReportScheduleExpression`, `ReportTimezone`, `ReportPeriodMinutes`,
  `ReportUtcOffsetMinutes` in `template.yaml`; period calculation in `generate-report`; one file per period,
  `reports/5min/<period end>.json`, overwritten by a repeated run (T11).
- **Limitations:** Orders still running at the end of a period are counted in the period in which they finish. The
  daily production schedule is documented and configurable but was not run during this project.

#### What happens if no orders were processed in the period? (A11)

- **Scenario:** A period can be empty.
- **Decision:** The report is still written, with zero counts, revenue `0.00` and `"noOrders": true`.
- **Reason:** An empty report proves that the scheduled job ran. A missing file would leave it unclear whether there
  were no orders or the job failed.
- **Implementation:** `generate-report`; visible in the reports bucket for every period without orders.
- **Limitations:** In the demo setting this creates many small files (288 per day); the daily production
  schedule creates one.

#### What happens when several executions use the same product at the same time? (A9, D10)

- **Scenario:** Two customers order the last unit of a product at the same moment.
- **Decision:** The reservation is one conditional update per product
  (`... WHERE stock_quantity - reserved_quantity >= quantity`), and all items of an order are reserved in one
  transaction, locking products in product-ID order. Only one of the two orders can reserve the last unit; the other
  updates zero rows and is rejected with `OUT_OF_STOCK`.
- **Reason:** The database row lock makes the check and the change one atomic step. The availability check in the Map
  state does not lock anything; it only rejects obviously impossible orders early.
- **Implementation:** `reserve-inventory`; the constraint `reserved_quantity <= stock_quantity` in `db/schema.sql` is a
  final safety net. A test in `tests/integration/order-db-functions.test.mjs` checks that a second order for the last unit is rejected and that its other items are rolled back, so nothing stays reserved.
- **Limitations:** Customers can see an item as available in the pre-check and still be rejected at reservation;
  this is the intended behaviour. The local tests run the two orders one after the other (the embedded test database
  has one connection); truly simultaneous requests rely on PostgreSQL row locking and were not load-tested.

### 5.2 Other business assumptions

| ID | Scenario | Decision | Reason | Implementation | Limitations |
|---|---|---|---|---|---|
| A2 | An order names a customer that does not exist | `orders.customer_id` has no foreign key; the order is stored and rejected with `UNKNOWN_CUSTOMER` | Every submission is recorded and counted in the report; a foreign key would make the insert fail before the rejection could be stored | `db/schema.sql`, `check-customer`; an order can reach `CONFIRMED` only after the customer check | The database alone does not guarantee that every order points to a real customer |
| A3 | "Above $500" and how the express fee combines with the discount | Discount when the item subtotal is **strictly greater** than $500, calculated on the items only; the $15 express fee is added after the discount and is not discounted | Literal reading of the rule; the fee is a service charge, not a product | `calculate-total`, money in integer cents, 10% rounded half up to the cent; ORD-1001: 540 − 54 + 15 = **501.00** | Exactly $500.00 gets no discount |
| D11 | Prices change while orders are in progress | The price is read under the same row lock as the reservation and stored in `order_items.unit_price_at_purchase` | Old orders never change when a price changes | `reserve-inventory`; T10: price changed to 350.00, ORD-1010 kept 300.00 | The customer pays the price at reservation time, even if it changes before payment |
| — | Extra fields in the order file | `paymentScenario` and `notificationScenario` are optional test fields; unknown fields are ignored | The assignment allows extending the structure; payment and e-mail are simulated | `validate-order` | Not part of a real order format |

### 5.3 Architectural decisions

| ID | Decision | Section |
|---|---|---|
| D1 | Order workflow: Standard | 8.1 |
| D2 | Reporting workflow: Express | 8.1 |
| D3 | Database: RDS for PostgreSQL | 4, 8.2 |
| D4 | Dedicated VPC; only database Lambdas in it; no NAT; database reachable only from the Lambda security group and the developer IP | 2 |
| D5 | IAM database authentication, TLS required | 2 |
| D6 | One connection per Lambda instance, reused; optional reserved concurrency; RDS Proxy documented, not implemented | 8.2, 8.4 |
| D7 | AWS SAM (infrastructure as code); ASL in separate JSON files | 6 |
| D8 | Region `eu-north-1` | 8.4 |
| D9 | JSONata as query language | 3 |
| D10 | Reserve before payment, compensate on failure (saga) | 4, 5.1 |
| D11 | Price snapshot at reservation | 5.2 |
| D12 | `orderId` as idempotency key | 5.1 |
| D13 | Rejections end in Fail states named `Order.<REASON>` | 3.1 |
| D14 | Least privilege: one IAM role per function, two database users | 2, 4 |
| D15 | EventBridge rule filters key, suffix and size | 2 |
| D16 | Unknown payment outcome: retry, check status, then fail for manual review | 3.1, 5.1 |
| D17 | Local workflow simulator for tests | 7 |

## 6. Deployment and configuration

Everything is deployed from [`template.yaml`](template.yaml) with AWS SAM (D7). The commands below are the ones used
for this project, written for PowerShell on Windows; they work the same way in a Unix shell except for the variable
syntax (`$b = "..."` becomes `b="..."`).

### 6.1 Prerequisites

| Tool | Version used | Purpose |
|---|---|---|
| Node.js | 24 | Runs the tests and the admin scripts (`engines: node >= 24`) |
| AWS CLI v2 | 2.44.5 | `aws login`, uploading orders, reading reports |
| AWS SAM CLI | 1.175.0 | `sam build`, `sam deploy`, `sam delete` |
| esbuild | 0.28.2, installed globally (`npm install -g esbuild`) | Used by `sam build` to bundle each function |

No AWS access keys are needed. `aws login` signs in through the browser and gives the CLI temporary credentials.

### 6.2 Run the tests locally (no AWS needed)

```powershell
git clone https://github.com/enesertas1/se4458-serverless-order-processing.git
cd se4458-serverless-order-processing
npm ci
npm test
```

The tests use an embedded PostgreSQL (PGlite) with the real schema and run both state machine definitions with the
real Lambda code (section 7).

### 6.3 Deploy to AWS

```powershell
aws login                 # choose region eu-north-1 when asked
sam build
sam deploy --guided       # first time only
```

`sam deploy --guided` asks for the stack name (`se4458-order-processing`), the region (`eu-north-1`) and the template
parameters. The only parameter without a default is **`DeveloperCidr`**: your public IPv4 address followed by `/32`
(you can find it at <https://checkip.amazonaws.com>). It is the only address, besides the Lambda functions, that can
reach the database. Keep the defaults for the other parameters and allow SAM to create the IAM roles. The answers
are saved in `samconfig.toml`, which is **not** committed (`.gitignore`) because it contains your IP address. After
the first time, `sam build` followed by `sam deploy` is enough.

Template parameters:

| Parameter | Default | Meaning |
|---|---|---|
| `DeveloperCidr` | – | IP address allowed to connect to the database (D4) |
| `DatabaseName` | `orders_db` | PostgreSQL database name |
| `DbInstanceClass` | `db.t4g.micro` | RDS instance size |
| `ReservedConcurrencyPerFunction` | `0` (no cap) | Optional limit per database Lambda, to keep connections below the database limit (D6) |
| `ReportScheduleExpression` | `rate(5 minutes)` | Report schedule. Production: `cron(5 0 * * ? *)` |
| `ReportTimezone` | `UTC` | Time zone of the schedule. Production: `Europe/Istanbul` |
| `ReportPeriodMinutes` | `5` | Length of a report period. Production: `1440` |
| `ReportUtcOffsetMinutes` | `0` | Aligns periods to local midnight. Istanbul: `180` |

The stack outputs list the bucket names, the state machine ARNs and the database endpoint.

### 6.4 Initialise the database

```powershell
npm run db:setup          # schema, application users, sample data
npm run db:show           # print all tables
```

The admin script reads the database endpoint from the stack outputs, reads the master password from AWS Secrets
Manager and connects over TLS. No password is typed or stored. `db:setup` can be run again safely: it skips what
already exists and reloads the sample data.

Other admin commands:

| Command | Purpose |
|---|---|
| `npm run db:show -- orders payments` | Print selected tables (`customers`, `products`, `orders`, `order_items`, `reservations`, `payments`, `notifications`) |
| `npm run db:reset` | Delete all orders and restore the sample customers, products and stock (before a demo) |
| `npm run db:price -- P200 350.00` | Change a product's current price (test T10) |
| `npm run db:show -- settings` | Print the database connection limit and the connections open per user (section 8.2) |

### 6.5 Submit an order

```powershell
$b = aws cloudformation describe-stacks --stack-name se4458-order-processing `
  --query "Stacks[0].Outputs[?OutputKey=='OrdersBucketName'].OutputValue" --output text
aws s3 cp events/orders/t01-valid-order.json "s3://$b/orders/incoming/t01-valid-order.json"
```

The upload starts the order workflow within a few seconds (Step Functions console → `se4458-order-processing-order-processing`).
Sample orders for every test are in [`events/orders/`](events/orders/).

Reports appear every 5 minutes:

```powershell
$r = aws cloudformation describe-stacks --stack-name se4458-order-processing `
  --query "Stacks[0].Outputs[?OutputKey=='ReportsBucketName'].OutputValue" --output text
aws s3 ls "s3://$r/reports/5min/"
aws s3 cp "s3://$r/reports/5min/<file name>" -
```

### 6.6 Monitoring

| What | Where |
|---|---|
| Every order execution, its path through the graph and the input/output of each step | Step Functions console → order workflow → Executions |
| Why an order failed | Execution → the error name (`Order.<REASON>`) and cause of the Fail state; failed step highlighted in the graph |
| Retries | Execution → Events: each `TaskFailed` followed by a new `TaskScheduled` for the same step |
| Workflow logs | CloudWatch Logs: `/aws/vendedlogs/states/se4458-order-processing-*` (order workflow: errors; reporting workflow: all events) |
| Function logs | CloudWatch Logs: `/aws/lambda/<function name>`, JSON lines with the `orderId` |
| Traces | X-Ray (enabled for both workflows and all functions) |
| Events that could not start a workflow | The SQS dead-letter queue created for the EventBridge rule |

Example: searching the log group `/aws/lambda/se4458-order-processing-process-payment` for `"Payment failed"`
(CloudWatch → Log groups → the group → Search all log streams) lists every failed payment attempt. The function logs each
one as a JSON line with the `orderId` and the error name (for example `PaymentTemporaryError`, which is retried, or `PaymentPermanentError`, which
rejects the order). The screenshot shows the attempts from the demonstration runs on 2026-12-26 and 2026-12-27:
[CloudWatch search](docs/screenshots/cloudwatch-payment-failed.png).

### 6.7 Clean-up

The assignment asks to disable scheduled triggers and remove unnecessary AWS resources after recording the
demonstration. Deleting the stack does both:

```powershell
aws s3 rm "s3://$b" --recursive      # buckets must be empty before they can be deleted
aws s3 rm "s3://$r" --recursive
sam delete --stack-name se4458-order-processing
```

`sam delete` removes the VPC, the database (without a final snapshot), the RDS-managed secret, the buckets, the
functions, the workflows, the schedule, the rule and the dead-letter queue. Two things stay and can be deleted by hand:
the `/aws/lambda/...` log groups, which Lambda creates on its own, and the deployment bucket that SAM creates once per
region (stack `aws-sam-cli-managed-default`).

## 7. Test scenarios and results

All mandatory scenarios were run on the deployed system in AWS (`eu-north-1`) on 2026-12-21, by uploading the
sample files in [`events/orders/`](events/orders/) to the orders bucket. The database started from the sample data
in [`db/seed.sql`](db/seed.sql):

| Product | Name | Price | Stock |
|---|---|---|---|
| P100 | Mechanical Keyboard | 120.00 | 50 |
| P200 | 27-inch Monitor | 300.00 | 20 |
| P300 | USB-C Hub | 45.00 | 1 |
| P400 | Laptop Stand | 15.00 | 0 |

Customers: `CUST-101` and `CUST-102` are active, `CUST-666` is blocked. The tests were run one after another, so stock
values carry over from one test to the next. Screenshots are in [`docs/screenshots/`](docs/screenshots/).

### 7.1 Mandatory scenarios on AWS

| Test | Scenario | Input | Expected result | Actual result | Evidence |
|---|---|---|---|---|---|
| T1 | Valid order | `t01-valid-order.json`: ORD-1001, CUST-101, P100 × 2 + P200 × 1, express | Order confirmed and persisted | `Succeeded` → `OrderConfirmed`. Order `CONFIRMED`: subtotal 540.00, discount 54.00 (above $500), express fee 15.00, **total 501.00**. Items stored with prices 120.00 and 300.00. Payment `SUCCEEDED`, notification `SENT`. 18 state transitions | [graph](docs/screenshots/t01-graph.png), [database](docs/screenshots/t01-db.png) |
| T2 | Invalid order | `t02-invalid-order.json`: ORD-1002, quantity 0, payment method `CASH` | Order rejected | `Failed` with error `Order.INVALID_ORDER`. The cause lists both errors (quantity, payment method). Order `REJECTED` with reason `INVALID_ORDER`, customer notified | [graph](docs/screenshots/t02-graph.png), [cause](docs/screenshots/t02-cause.png), [database](docs/screenshots/t02-t04-db.png) |
| T3 | Insufficient product availability | `t03-insufficient-stock.json`: ORD-1003, P400 × 1 (stock 0) | Order rejected | `Failed` with `Order.OUT_OF_STOCK`, decided by `EvaluateChecks` after the Map state; no stock reserved, no payment | [graph](docs/screenshots/t03-graph.png), [database](docs/screenshots/t02-t04-db.png) |
| T4 | Blocked customer | `t04-blocked-customer.json`: ORD-1004, CUST-666 | Order rejected | `Failed` with `Order.CUSTOMER_BLOCKED`; order `REJECTED`, rejection notification `SENT` | [graph](docs/screenshots/t04-graph.png), [database](docs/screenshots/t02-t04-db.png) |
| T5 | Order containing multiple products | `t05-multiple-products.json`: ORD-1005, P100 × 1 + P200 × 2 + P300 × 1, standard | All items processed correctly | Map state ran 3 iterations, one per item. Subtotal 765.00, discount 76.50, no delivery fee, **total 688.50**. Stock: P100 48 → 47, P200 19 → 17, P300 1 → 0 | [graph](docs/screenshots/t05-graph.png), [database](docs/screenshots/t05-t07-db.png) |
| T6 | Temporary payment failure | `t06-temporary-payment-failure.json`: ORD-1006, `paymentScenario: TEMP_FAIL_ONCE` | Retry and successful recovery | The first payment attempt failed with `PaymentTemporaryError` (visible as `TaskFailed` in the event history), the Retry succeeded. Order `CONFIRMED`, total 120.00, payment `attempts = 2` | [graph](docs/screenshots/t06-graph.png), [retry event](docs/screenshots/t06-retry-event.png), [database](docs/screenshots/t05-t07-db.png) |
| T7 | Permanent payment failure | `t07-permanent-payment-failure.json`: ORD-1007, P200 × 1, express, `paymentScenario: PERMANENT_FAIL` | Failure handled appropriately | Not retried. `ProcessPayment` → `ReleaseInventory` → `RejectOrder`, `Failed` with `Order.PAYMENT_DECLINED`. Payment 315.00 `FAILED` (`CARD_DECLINED`), `attempts = 1`. The reserved monitor was released: P200 stock 17, reserved 0 | [graph](docs/screenshots/t07-graph.png), [database](docs/screenshots/t05-t07-db.png) |
| T8 | Duplicate order submission | `t08-duplicate-of-t01.json`: same content as T1 (ORD-1001), different file name | Duplicate payment and inventory deductions prevented | `Succeeded` → `IsDuplicate` → `DuplicateIgnored`; no later state ran. Still exactly one payment for ORD-1001; P100 stock unchanged (46) | [graph](docs/screenshots/t08-graph.png), [database](docs/screenshots/t08-t10-db.png) |
| T9 | Successful order processing | `t09-successful-order.json`: ORD-1009, CUST-102, P100 × 3 | Inventory updated correctly | Before: P100 stock 46, reserved 0. After: **stock 43, reserved 0**. Order `CONFIRMED`, total 360.00. Other products unchanged | [before](docs/screenshots/t09-db-before.png), [after](docs/screenshots/t09-db-after.png), [graph](docs/screenshots/t09-graph.png) |
| T10 | Product price changes after order completion | `t10-price-change.json`: ORD-1010, P200 × 1; then `npm run db:price -- P200 350.00` | Historical order amount remains unchanged | P200 price is now 350.00. ORD-1010 total stays **300.00** and its `unit_price_at_purchase` stays 300.00; the earlier P200 lines of ORD-1001 and ORD-1005 also keep 300.00 | [graph](docs/screenshots/t10-graph.png), [database](docs/screenshots/t08-t10-db.png) |
| T11 | Scheduled workflow execution | No input; EventBridge Scheduler `rate(5 minutes)` | Summary report generated automatically | Schedule `Enabled`. The scheduler started the reporting workflow every 5 minutes with no manual start; the runs shown from 17:46 to 19:06 UTC (20:46–22:06 local time in the screenshot) all `Succeeded`, and the reports bucket has one file for every 5-minute period from 17:45 to 18:55 UTC, with no gaps. The report for 18:10–18:15 UTC (T5–T7): 3 orders, 2 successful, 1 rejected, revenue **808.50** (688.50 + 120.00), `PAYMENT_DECLINED: 1`. The report for 18:30–18:35 (T9): 1 order, revenue 360.00 | [schedule](docs/screenshots/t11-schedule.png), [executions](docs/screenshots/t11-executions.png), [graph](docs/screenshots/t11-graph.png) |

Report file stored at `reports/5min/2026-12-21T18-15-00Z.json`:

```json
{"reportType":"EVERY_5_MINUTES","periodStart":"2026-12-21T18:10:00.000Z","periodEnd":"2026-12-21T18:15:00.000Z","generatedAt":"2026-12-21T18:16:28.850Z","totalProcessedOrders":3,"successfulOrders":2,"rejectedOrders":1,"totalRevenue":"808.50","currency":"USD","rejectionsByReason":{"PAYMENT_DECLINED":1},"noOrders":false}
```

**A defect found by T11 and fixed.** The first reports had the right numbers but were stored as a JSON *string* (the
file started with `"{\"reportType\"...`) instead of a JSON object. The reporting workflow converted the report to text
with `$string(...)`, and Step Functions serialised that text a second time when it wrote the S3 object. The `Body` now
receives the object itself (`statemachines/reporting.asl.json`), and two tests check this. After redeploying, the
report for 18:50–18:55 UTC (`2026-12-21T18-55-00Z.json`) is a plain JSON object: 1 order, 1 successful, revenue 120.00.

### 7.2 Additional scenario on AWS

| Test | Scenario | Input | Expected result | Actual result | Evidence |
|---|---|---|---|---|---|
| x01 | Notification failure (business rule: "handle the failure without repeating payment") | `x01-notification-failure.json`: ORD-1011, P100 × 1, `notificationScenario: FAIL` | Order stays confirmed, payment not repeated | `SendNotification` failed (warning in the graph), the Catch continued to `RouteOutcome` → `OrderConfirmed`. Order `CONFIRMED` 120.00, notification `FAILED` with 1 attempt | [graph](docs/screenshots/x01-graph.png), [database](docs/screenshots/x01-db.png) |

The other sample files (`x02` unknown customer, `x03` payment unavailable after all retries, `x04` file that is not
JSON) are covered by the local tests below.

### 7.3 Automated local tests

`npm test` runs without AWS (D17):

| Suite | Tests | What it covers |
|---|---|---|
| Unit (`tests/unit/`) | 44 | Order validation, total calculation, loading the order file, report period, structure of both state machines, every error name used in Retry/Catch exists in the code, the report is passed to S3 as an object |
| Integration (`tests/integration/`) | 61 | Each Lambda against an embedded PostgreSQL (PGlite) with the real schema and database users; a simulator runs the real ASL files with the real functions for T1–T11, x01–x04 and the unknown payment outcomes of D16; the admin script |
| Schema (`tests/db/`) | 18 checks | `db/schema.sql`, `db/users.sql` and `db/seed.sql`: the seed can be applied twice, the `CHECK` constraints reject invalid rows, `order_app` cannot change prices, delete orders or change customers, `report_reader` can read only the report view |

The simulator executes Task, Choice, Parallel, Map, Retry, Catch, Pass, Succeed and Fail states and evaluates the
JSONata expressions with the `jsonata` library. It does not reproduce AWS timing or service limits, which is why every
mandatory scenario was also run on AWS.

## 8. Architecture and scalability questions

Numbers used in this section: a confirmed order makes **16 + *n*** state transitions for *n* items (18 measured for the
two-item order ORD-1001). 100,000 orders per hour, the campaign peak in the assignment, is **27.8 orders per second** on
average. Prices are for `eu-north-1`, read with the AWS Price List API (`aws pricing get-products --service-code AmazonStates`):
Standard **$0.000025 per state transition**; Express **$1.00 per million requests** plus **$0.00001667 per GB-second** of
duration (first tier). Step Functions quotas are the documented defaults for regions outside US East (N. Virginia),
US West (Oregon) and Europe (Ireland): Standard state transitions **800 per second** (bucket 800), `StartExecution`
bucket **800** refilled at **150 per second**.

### 8.1 Workflow selection

**Order workflow: Standard (D1).**

- **Reliability.** A Standard workflow runs every step exactly once (unless a `Retry` asks for it). An asynchronous
  Express workflow, which is what an EventBridge rule starts, is *at-least-once*: the whole execution can run twice.
  The order workflow takes payments and changes stock, so its steps must not be re-run by the service itself. Standard
  guarantees that. A second *event* for the same file (EventBridge delivers at least once) still starts a second execution;
  that case is handled by the duplicate check (D12), and the payment step is idempotent as well (D16).
- **Duration.** Express executions stop after 5 minutes; Standard ones can run for a year. A payment retried with backoff,
  or a slow payment provider, could pass 5 minutes. The workflow has its own 15-minute timeout.
- **Visibility.** Standard keeps the full execution history for 90 days in the console: the graph shows the path taken
  by each order, and every retry and error is an event. This is how a failed operation is identified (section 6.6).
- **Volume.** 27.8 orders/s is far below the `StartExecution` refill rate (150/s). The state transitions are the
  limit: 27.8 × 18 = **500 transitions/s** for two-item orders (63% of the 800/s quota) and 27.8 × 21 = **583/s** for
  five-item orders (73%). Retries add transitions. Bursts within the hour go above the average (section 8.4).
- **Cost.** 100,000 orders × 18 transitions = 1.8 million transitions = **$45 per hour** of campaign peak. The Express
  request charge for the same orders would be $0.10 plus a duration charge that depends on how long each execution
  runs (not measured here). Standard is clearly the more expensive choice; the price buys exactly-once execution and the
  audit trail, which matter for payments. D1 describes a hybrid (Express for the checks, Standard for payment and
  stock) for a system that runs at this volume all the time.

**Reporting workflow: Express (D2).** It runs every 5 minutes and finishes in well under 2 seconds (0.12–1.53 s in the
executions screenshot of T11), far inside the 5-minute limit. It only reads data and writes one file whose name
depends on the period, so a second run of the same execution writes the same file again: at-least-once is harmless.
288 runs per day cost about $0.0003 in requests plus a small duration charge. Express keeps no execution history of its
own; with logging level `ALL` the history goes to CloudWatch Logs, from which the console shows the executions and the
graph (T11 screenshots).

### 8.2 Database selection

**Why RDS for PostgreSQL (D3, section 4).** The data is relational (orders, items, products, customers) and the
critical operations need transactions: all items of an order are reserved together or not at all, and the last unit can
be given to only one order. In SQL these are one transaction and one conditional `UPDATE`. Duplicate detection is a
primary key, and the report is two short aggregate queries (`COUNT`/`SUM`, `GROUP BY`). DynamoDB could also do conditional writes and multi-item
transactions, but the report would need an extra aggregation design, and the relational constraints would move into code.

**How it handles more concurrent Lambda invocations (D6).** In this design every concurrently running Lambda instance
that uses the database holds **one** connection (pool size 1), reused for all invocations of that instance. So the number
of database connections grows with Lambda concurrency, and PostgreSQL has a fixed limit. RDS sets it from the instance
memory, `LEAST({DBInstanceClassMemory/9531392}, 5000)`. On the deployed `db.t4g.micro` it is **79**, of which 3 are
reserved for superusers (measured with `npm run db:show -- settings`, which also lists the connections open per user;
RDS's own `rdsadmin` user held 2 of them at the time). What the
implemented system does:

- **Short transactions.** Every database step is one short transaction with `statement_timeout` 5 s and `lock_timeout` 3 s,
  so a connection is busy for milliseconds and a waiting order fails fast instead of piling up.
- **Retry instead of failure.** "Too many connections" (`53300`), deadlocks, serialization failures and lock timeouts become
  `TransientDbError`, which Step Functions retries with exponential backoff and jitter.
- **A cap on connections (optional).** The template parameter `ReservedConcurrencyPerFunction` limits the instances of each
  database function, for example 5 × 11 functions = 55 connections at most, which stays below the 79 of the deployed
  instance. Extra invocations are throttled and retried
  by Step Functions (`Lambda.TooManyRequestsException`), which turns overload into waiting (backpressure). It is off by
  default because new accounts can start with a low total Lambda concurrency that leaves nothing to reserve.

What would be needed at the campaign volume (documented, not implemented): **RDS Proxy**, which shares a small pool of
database connections between many Lambda instances and supports the same IAM authentication; a larger instance class
(more memory, more connections); and a read replica for reporting if reports became heavy.

### 8.3 Parallel processing

**In parallel:**

- **Customer check and item checks** (`CheckCustomerAndItems`, Parallel state). They only read, they read different tables, and
  neither needs the other's result.
- **The item checks among themselves** (`CheckItems`, Map state, up to 10 at a time). Each line is checked on its own.
- **Different orders.** Every uploaded file is its own execution; executions do not wait for each other. They meet only at
  the product rows they share, where the database row lock decides the order (8.5).

**In sequence, and why:**

| Step | Must come after | Reason |
|---|---|---|
| `RegisterOrder` | `LoadOrder` | Needs the `orderId` from the file; the duplicate check must happen before anything else changes |
| `ValidateOrder` | `RegisterOrder` | A duplicate must not be processed at all; validation needs no database, so it runs before the checks |
| Parallel checks | `ValidateOrder` | No database queries for orders that are invalid anyway |
| `ReserveInventory` | the checks | Only eligible customers with available products get stock held |
| `CalculateTotal` | `ReserveInventory` | Uses the prices fixed at reservation (D11) |
| `ProcessPayment` | `CalculateTotal` | Needs the final amount; stock is already held, so a paid order cannot run out of stock (D10) |
| `FinalizeOrder` | `ProcessPayment` | Stock is only really reduced after the money is taken |
| `SendNotification` | `FinalizeOrder` / `RejectOrder` | The message reports the final result |

**Why the reservation is not part of the Map.** Reserving each item in its own parallel branch would allow a half-reserved
order (some items reserved, one out of stock) that then needs its own compensation, and two orders locking the same
products in a different order could deadlock. One transaction that locks the products in product-ID order is all or
nothing and cannot deadlock.

### 8.4 Scalability: 100,000 order files in one hour

Every file goes through S3 → EventBridge → `StartExecution` → about 18 state transitions → 9 + *n* Lambda invocations (11 for two items: one `CheckItem` per item) →
several database transactions. The likely bottlenecks, roughly in the order they would appear:

1. **Uneven arrival.** 27.8 files/s is only the average. A campaign produces bursts. The `StartExecution` bucket allows 800 starts
   at once and is refilled at 150 per second, so thousands of files arriving within a few seconds are throttled. EventBridge retries the throttled starts
   (rule retry policy: up to 10 attempts within 1 hour) and then moves the event to the dead-letter queue; those
   orders would then wait for a manual redrive.
2. **State transitions.** About 500–583 transitions/s on average (63–73% of the 800/s quota); any burst or wave of
   retries goes beyond it, and Step Functions throttles (`ExecutionThrottled`). Orders slow down.
3. **Lambda concurrency.** Every running execution needs a Lambda instance for its current step. The account's total
   concurrency limit (which can be low on new accounts) caps all functions together.
4. **Database connections.** Each concurrent database Lambda instance holds a connection. Hundreds of them exceed
   the 79 connections of the deployed instance; orders then go through retries (8.2) and, at sustained load, fail.
5. **Hot products.** If a campaign sells one product, all orders update the same row. Each transaction is short, but
   they run one after another on that row.
6. **Cost.** About $45 per hour in state transitions alone (8.1).

**How Amazon SQS would improve it.** Put a queue between the upload event and the workflow:

```
S3 → EventBridge rule → SQS queue → Lambda "starter" (maximum concurrency N) → StartExecution
```

- **Absorbs bursts.** The queue accepts every message at once and keeps it (up to 14 days); nothing is lost when Step
  Functions or the database is at its limit.
- **Controls the pace.** The SQS event source has a *maximum concurrency* setting. With it, executions are started at a rate the
  `StartExecution` quota, the transition quota and the database connections can sustain, instead of at the rate files
  arrive. The backlog is worked off after the peak.
- **Automatic retry and isolation.** A message that cannot be started returns to the queue and is retried; after a
  configured number of attempts it moves to a dead-letter queue that can be redriven. A slow consumer no longer slows the
  producer: the upload side and the processing side are decoupled (the message-queue benefits from the course).

Other measures that complement the queue: asking for higher Step Functions quotas (they are soft quotas) or deploying to a
region with higher defaults, RDS Proxy (8.2), and the hybrid Express/Standard design (8.1). None is implemented; at the
demo volume the current design handles every scenario.

### 8.5 Data consistency and reliability

**Two customers want the last unit at the same time.** The reservation is a conditional update inside a transaction:

```sql
UPDATE products SET reserved_quantity = reserved_quantity + $qty
 WHERE product_id = $id AND stock_quantity - reserved_quantity >= $qty;
```

PostgreSQL locks the row for the first transaction; the second waits, then re-checks the condition against the new
values, finds no stock and updates zero rows. Its `reserve-inventory` call raises `OutOfStockError`, rolls back any other
items of that order and the workflow rejects it with `OUT_OF_STOCK`. Because stock is reserved **before** payment, the
customer who lost is never charged. The constraint `reserved_quantity <= stock_quantity` stops overselling even if code
were wrong. (Other options from the course: `SELECT ... FOR UPDATE` then update, which needs two statements; optimistic
locking with a version column, which needs a retry loop; serialising orders through a queue, which limits throughput.)

**Payment succeeds but a later step fails.** The system never compensates an outcome it does not know (D16, A5):

- **Payment result unknown** (timeout, crash): the call is retried with the same `orderId`, which returns the existing
  payment instead of charging again; if it still fails, `CheckPaymentStatus` reads the recorded result and the workflow
  confirms, rejects or stops for manual review accordingly.
- **Payment done, finalisation fails**: the order is `PAID` with stock reserved. `FinalizeOrder` is idempotent and retried;
  if it still fails, the execution ends in `Order.FinalizationFailed`, visible in monitoring, and the order can be
  finished later. Refunding because of a short database error would be worse for the customer and the business.
- **Payment done, notification fails**: the order stays `CONFIRMED`; the message stays in the outbox as `FAILED`.
- **Every step can run twice safely.** Status changes use `WHERE status = '<previous>'`, the payment and reservation are
  one row per order, and notifications are one per order and type.

How it would be completed in production: a scheduled reconciliation job that finds orders left in `RESERVED` or `PAID`
and finishes or reverses them; and, when an order truly cannot be delivered after payment, a **refund** as the
compensating step of the saga.

## 9. Known limitations

Each item is described in more detail in the section or decision named in brackets.

**Simulated parts**

- Payment and customer notification are simulated. The test fields `paymentScenario` and `notificationScenario`
  choose the outcome. With a real payment provider, the temporary/permanent distinction would come from its error codes,
  and `CheckPaymentStatus` would ask the provider instead of the `payments` table (A4, D16).

**Recovery that is documented but not implemented**

- No job resends notifications that are `FAILED` or `PENDING` (A6).
- No reconciliation job finishes orders left in `PAID` or `RESERVED`. Executions that end in
  `Order.FinalizationFailed`, `Order.CompensationFailed` or `Order.PaymentOutcomeUnknown` need an operator (A5, D10, D16).
- Reservations have no expiry; the workflow always commits or releases them, unless one of the failures above happens (D10).
- There is no refund step: after a successful payment the system only moves forward (retry, then manual completion), it never reverses the payment (A5).

**Business rules with visible consequences**

- A file that is not valid JSON, or has no usable `orderId`, is not stored as an order; it is visible only in the
  execution history (A1).
- A resubmission with the same `orderId` is ignored even if its content differs, and a rejected order cannot be
  resubmitted with the same `orderId` (D12).
- An order from an unknown customer is rejected without a message, because there is no address (A7).
- The customer pays the price at reservation time (D11).

**Scale and performance**

- Not load-tested. The local tests run concurrent orders one after another; truly simultaneous access relies on
  PostgreSQL row locking (A9).
- The order workflow costs about $45 per hour at the campaign peak of 100,000 orders (8.1).
- Stockholm has the lower Step Functions default quotas; at the campaign peak the order workflow uses 63–73% of the
  state-transition quota on average, and bursts go beyond it. There is no SQS buffer in front of the workflow (D8, 8.4).
- One database connection per Lambda instance; no RDS Proxy. Reserved concurrency is available as a parameter but off
  by default (D6, 8.2).
- IAM database authentication is recommended by AWS for fewer than 200 new connections per second; connection reuse
  keeps the system far below this, but RDS Proxy would be needed at a much higher rate (D5).

**Demo-sized infrastructure**

- One `db.t4g.micro` instance in one Availability Zone, automated backups switched off (`BackupRetentionPeriod: 0`) and
  deleted without a snapshot by `sam delete`. Suitable for the assignment, not for production data.
- The database has a public endpoint, restricted to one developer IP address by its security group. In production the
  database would have no public endpoint and administrators would connect through a bastion host or AWS Systems Manager.
  If the developer's IP changes, `DeveloperCidr` must be updated with a redeploy (D4).
- The report runs every 5 minutes for the demo (288 small files per day). The daily production schedule is configurable
  but was not run (A10, A11).

**Monitoring and testing**

- Rejected orders end in Fail states, so the CloudWatch `ExecutionsFailed` metric also counts business rejections. An alarm
  for technical problems has to filter on the error names (D13).
- The Express reporting workflow keeps no execution history of its own; it depends on its CloudWatch Logs (logging level `ALL`, 14 days retention), from which the console shows the executions (D2).
- The local workflow simulator does not model timeouts, retry delays, quotas or IAM; that is why every mandatory scenario was
  also run on AWS (D17, section 7).

## 10. Demonstration video

As required, the video is submitted as a separate URL together with the repository URL and is not stored in this
repository.

**Video:** https://drive.google.com/file/d/1T6rJtaqYZQOUIOlsmgoAsj9ZfZ4Top4m/view?usp=sharing

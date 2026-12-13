import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computePeriod, reportKeyFor } from '../../src/functions/generate-report/index.mjs';
import { loadOrder, parseOrderFile } from '../../src/functions/load-order/index.mjs';
import { simulateGateway } from '../../src/functions/process-payment/index.mjs';

describe('loadOrder / parseOrderFile', () => {
  it('parses a valid order file and extracts the keys', async () => {
    const text = JSON.stringify({ orderId: 'ORD-1001', customerId: 'CUST-101', items: [] });
    const result = await loadOrder(async () => text, { bucket: 'b', key: 'orders/incoming/x.json' });
    assert.equal(result.orderId, 'ORD-1001');
    assert.equal(result.customerId, 'CUST-101');
  });

  it('leaves wrong field values to validateOrder (still loads)', () => {
    const r = parseOrderFile(JSON.stringify({ orderId: 'ORD-5', items: 'oops' }));
    assert.equal(r.orderId, 'ORD-5');
    assert.equal(r.customerId, null);
    assert.equal(r.notificationScenario, 'SUCCESS');
  });

  it('passes the notification test hook through, defaulting to SUCCESS', () => {
    assert.equal(parseOrderFile('{"orderId":"ORD-1","notificationScenario":"FAIL"}').notificationScenario, 'FAIL');
    assert.equal(parseOrderFile('{"orderId":"ORD-1","notificationScenario":"maybe"}').notificationScenario, 'SUCCESS');
  });

  it('rejects files that cannot be tracked: bad JSON, non-object, no orderId', () => {
    for (const text of ['{not json', '[1,2]', 'null', '{"customerId":"CUST-1"}', '{"orderId":""}']) {
      assert.throws(() => parseOrderFile(text), { name: 'MalformedOrderFileError' }, text);
    }
  });

  it('rejects oversized files (Step Functions payload limit)', () => {
    const huge = JSON.stringify({ orderId: 'ORD-1', padding: 'x'.repeat(250_000) });
    assert.throws(() => parseOrderFile(huge), { name: 'MalformedOrderFileError' });
  });
});

describe('report period (A10)', () => {
  it('5-minute demo windows are aligned and do not overlap', () => {
    assert.deepEqual(computePeriod('2026-12-14T12:07:31Z', 5), {
      periodStart: '2026-12-14T12:00:00.000Z',
      periodEnd: '2026-12-14T12:05:00.000Z',
    });
    assert.deepEqual(computePeriod('2026-12-14T12:12:02Z', 5), {
      periodStart: '2026-12-14T12:05:00.000Z',
      periodEnd: '2026-12-14T12:10:00.000Z',
    });
  });

  it('daily run at 00:05 Istanbul covers the previous Istanbul calendar day', () => {
    // 00:05 Istanbul on 15 Dec = 21:05 UTC on 14 Dec
    assert.deepEqual(computePeriod('2026-12-14T21:05:00Z', 1440, 180), {
      periodStart: '2026-12-13T21:00:00.000Z', // 14 Dec 00:00 Istanbul
      periodEnd: '2026-12-14T21:00:00.000Z', //   15 Dec 00:00 Istanbul
    });
  });

  it('the same scheduled time always gives the same period (re-runs are idempotent)', () => {
    assert.deepEqual(computePeriod('2026-12-14T12:07:31Z', 5), computePeriod('2026-12-14T12:07:31Z', 5));
  });

  it('builds a stable S3 key per period', () => {
    assert.equal(reportKeyFor('2026-12-14T12:05:00.000Z', 5), 'reports/5min/2026-12-14T12-05-00Z.json');
    assert.equal(reportKeyFor('2026-12-14T21:00:00.000Z', 1440), 'reports/daily/2026-12-14T21-00-00Z.json');
  });

  it('rejects invalid input', () => {
    assert.throws(() => computePeriod('yesterday', 5), { name: 'InvalidInputError' });
    assert.throws(() => computePeriod('2026-12-14T12:00:00Z', 0), { name: 'InvalidInputError' });
  });
});

describe('simulated payment gateway (A4)', () => {
  it('maps scenarios and attempt numbers to decisions', () => {
    assert.equal(simulateGateway('SUCCESS', 1), 'APPROVED');
    assert.equal(simulateGateway('TEMP_FAIL_ONCE', 1), 'UNAVAILABLE');
    assert.equal(simulateGateway('TEMP_FAIL_ONCE', 2), 'APPROVED');
    assert.equal(simulateGateway('TEMP_FAIL_ALWAYS', 3), 'UNAVAILABLE');
    assert.equal(simulateGateway('PERMANENT_FAIL', 1), 'DECLINED');
  });
});

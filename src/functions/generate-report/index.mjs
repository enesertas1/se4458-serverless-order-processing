// generateReport
// Responsibility: compute the order summary for one reporting period (A10, A11).
// Connects as report_reader, which can only read the v_order_report view (D14).
// The report is NOT written to S3 here: the reporting state machine stores it
// with the Step Functions S3 integration, so this function needs no S3 permission.
//
// Reporting period:
//   The period is derived from the scheduler's *scheduled* time, not from the
//   current clock, so a re-run or a delayed run produces exactly the same report.
//   periodEnd   = scheduled time rounded down to a multiple of periodMinutes
//                 (aligned in the configured UTC offset, e.g. +180 for Istanbul)
//   periodStart = periodEnd - periodMinutes
//   Demo:       periodMinutes = 5     -> every 5-minute window
//   Production: periodMinutes = 1440, utcOffsetMinutes = 180, run at 00:05 Istanbul
//               -> the previous calendar day [00:00, 24:00)
//
// Counting rules: only orders in a final state (CONFIRMED / REJECTED), by
// processed_at; revenue = sum of CONFIRMED totals. In-flight orders fall into
// the next period. An empty period still produces a report (noOrders = true).
//
// Input:  { "scheduledTime": "2026-12-14T12:05:00Z", "periodMinutes": 5, "utcOffsetMinutes": 0 }
// Output: { "reportKey": "reports/5min/2026-12-14T12-05-00Z.json", "report": { ... } }

import { InvalidInputError } from '../../shared/errors.mjs';
import { getDb } from '../../shared/db.mjs';
import { log } from '../../shared/logger.mjs';

const MINUTE_MS = 60_000;

/** Pure function: the reporting window for a scheduled run. */
export function computePeriod(scheduledTime, periodMinutes, utcOffsetMinutes = 0) {
  const scheduledMs = Date.parse(scheduledTime);
  if (Number.isNaN(scheduledMs)) throw new InvalidInputError(`Invalid scheduledTime: ${scheduledTime}`);
  if (!Number.isInteger(periodMinutes) || periodMinutes <= 0 || periodMinutes > 1440) {
    throw new InvalidInputError('periodMinutes must be an integer between 1 and 1440');
  }
  const periodMs = periodMinutes * MINUTE_MS;
  const offsetMs = utcOffsetMinutes * MINUTE_MS;
  const endMs = Math.floor((scheduledMs + offsetMs) / periodMs) * periodMs - offsetMs;
  return {
    periodStart: new Date(endMs - periodMs).toISOString(),
    periodEnd: new Date(endMs).toISOString(),
  };
}

export function reportKeyFor(periodEnd, periodMinutes) {
  const folder = periodMinutes === 1440 ? 'daily' : `${periodMinutes}min`;
  return `reports/${folder}/${periodEnd.replace(/:/g, '-').replace('.000Z', 'Z')}.json`;
}

export async function generateReport(db, { scheduledTime, periodMinutes, utcOffsetMinutes = 0 } = {}) {
  const { periodStart, periodEnd } = computePeriod(scheduledTime, periodMinutes, utcOffsetMinutes);

  const totals = await db.query(
    `SELECT count(*)::int                                                     AS total,
            count(*) FILTER (WHERE status = 'CONFIRMED')::int                  AS successful,
            count(*) FILTER (WHERE status = 'REJECTED')::int                   AS rejected,
            COALESCE(sum(total_amount) FILTER (WHERE status = 'CONFIRMED'), 0)::numeric(12,2)::text AS revenue
       FROM v_order_report
      WHERE processed_at >= $1 AND processed_at < $2`,
    [periodStart, periodEnd],
  );
  const reasons = await db.query(
    `SELECT rejection_reason, count(*)::int AS n
       FROM v_order_report
      WHERE status = 'REJECTED' AND processed_at >= $1 AND processed_at < $2
      GROUP BY rejection_reason
      ORDER BY rejection_reason`,
    [periodStart, periodEnd],
  );

  const t = totals.rows[0];
  const report = {
    reportType: periodMinutes === 1440 ? 'DAILY' : `EVERY_${periodMinutes}_MINUTES`,
    periodStart,
    periodEnd,
    generatedAt: new Date().toISOString(),
    totalProcessedOrders: t.total,
    successfulOrders: t.successful,
    rejectedOrders: t.rejected,
    totalRevenue: t.revenue,
    currency: 'USD',
    rejectionsByReason: Object.fromEntries(reasons.rows.map((r) => [r.rejection_reason, r.n])),
    noOrders: t.total === 0,
  };
  return { reportKey: reportKeyFor(periodEnd, periodMinutes), report };
}

export const handler = async (event) => {
  const result = await generateReport(await getDb(), event);
  log.info('Report generated', { reportKey: result.reportKey, ...result.report });
  return result;
};

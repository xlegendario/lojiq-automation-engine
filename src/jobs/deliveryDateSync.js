/*
 * Delivery dates for store orders and Member WTBs (28-11-2026).
 *
 * trackingStatusSync writes the date the moment it sees Delivered. This job
 * is the safety net and the backfill: every order / Member WTB whose
 * Shipping Status went to Delivered since `since` and has no row in
 * shipment_deliveries yet is read at AfterShip and written down. By default
 * it looks back DELIVERY_DATE_SYNC_LOOKBACK_DAYS (45), but never before
 * 01-11-2026, where the payout list starts; so its first run is the backfill. Orders marked Delivered by hand, without an AfterShip
 * delivery, are listed in `missing` rather than given a made-up date.
 *
 * Manual run: POST /jobs/delivery-date-sync/run?since=2026-11-01[&dryRun=1]
 */

import pLimit from "p-limit";

import { config } from "../config.js";
import { listRecords } from "../services/airtable.js";
import { getTracking } from "../services/aftership.js";
import {
  deliveredAtFromTracking,
  deliveriesConfigured,
  knownReferences,
  upsertDeliveries,
} from "../services/deliveries.js";

let running = false;

const DAY = 24 * 60 * 60 * 1000;
const FLOOR = new Date("2026-11-01T00:00:00+01:00");

function sinceDate(since) {
  const parsed = since ? new Date(since) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
  const lookback = new Date(Date.now() - config.deliveryDatesLookbackDays * DAY);
  return lookback > FLOOR ? lookback : FLOOR;
}

function deliveredSinceFormula(since) {
  return (
    `AND({Shipping Status} = "Delivered", {Tracking Number} != "", ` +
    `IS_AFTER(LAST_MODIFIED_TIME({Shipping Status}), "${since.toISOString()}"))`
  );
}

export async function runDeliveryDateSync({ source = "scheduler", since = "", dryRun = false } = {}) {
  if (!config.engineEnabled) return { skipped: true, reason: "disabled" };
  if (!deliveriesConfigured()) return { skipped: true, reason: "supabase-not-configured" };
  if (running) return { skipped: true, reason: "already-running" };

  running = true;
  const startedAt = new Date();
  const from = sinceDate(since);
  const summary = {
    source, dryRun, since: from.toISOString(),
    candidates: 0, alreadyKnown: 0, written: 0, missing: [], errors: [],
  };

  try {
    const passes = [
      { kind: "order", tableId: config.uolTableId, idField: "Order ID" },
      { kind: "member_wtb", tableId: config.memberWtbsTableId, idField: "Member WTB ID" },
    ];

    const todo = [];

    for (const pass of passes) {
      const records = await listRecords(config.mainBaseId, pass.tableId, {
        formula: deliveredSinceFormula(from),
        fields: [pass.idField, "Tracking Number"],
      });

      const items = records
        .map(record => ({
          kind: pass.kind,
          recordId: record.id,
          reference: String(record.fields?.[pass.idField] || "").trim(),
          trackingNumber: String(record.fields?.["Tracking Number"] || "").trim(),
        }))
        .filter(item => item.reference && item.trackingNumber);

      summary.candidates += items.length;
      const known = await knownReferences(items.map(item => item.reference));
      summary.alreadyKnown += items.filter(item => known.has(item.reference)).length;
      todo.push(...items.filter(item => !known.has(item.reference)));
    }

    const limit = pLimit(config.concurrency);
    const rows = [];

    await Promise.all(todo.map(item => limit(async () => {
      try {
        const tracking = await getTracking(item.trackingNumber);
        const deliveredAt = deliveredAtFromTracking(tracking);

        if (!deliveredAt) {
          summary.missing.push({ reference: item.reference, tag: tracking?.tag || "not at AfterShip" });
          return;
        }

        rows.push({
          reference: item.reference,
          kind: item.kind,
          airtable_record_id: item.recordId,
          tracking_number: item.trackingNumber,
          carrier: tracking.slug || "",
          delivered_at: deliveredAt,
          source: "aftership",
        });
      } catch (error) {
        summary.errors.push({ reference: item.reference, message: error.message, status: error.status });
      }
    })));

    summary.written = dryRun ? 0 : await upsertDeliveries(rows);
    if (dryRun) summary.wouldWrite = rows.length;

    return {
      ...summary,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
    };
  } finally {
    running = false;
  }
}

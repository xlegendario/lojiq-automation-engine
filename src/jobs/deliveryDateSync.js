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
 * The to-pay pass (03-12-2026) goes the other way round: every unit still
 * on To Pay whose reference (Ticket Number, else the linked order or Member
 * WTB) has no delivery row is read at AfterShip, however old, and whatever
 * Airtable's Shipping Status says - some orders sit on Fulfilled while
 * AfterShip has them Delivered. It runs once after every start (so a deploy
 * fills what the daily window cannot reach) and on ?scope=to-pay; the daily
 * run keeps to its window. External Sales (EXTD-) are left out: their date
 * lives on external_sales.
 *
 * Manual run: POST /jobs/delivery-date-sync/run?since=2026-11-01[&scope=to-pay][&dryRun=1]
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

const REFERENCE = /^(ORD|MWTB)-\d+$/;
const first = value => (Array.isArray(value) ? value[0] : value);
const clean = value => String(first(value) ?? "").trim();

// Records of a table whose `field` is one of `values`, 40 per request.
async function recordsWhere(tableId, field, values, fields) {
  const unique = [...new Set(values.filter(Boolean))];
  const out = [];
  for (let i = 0; i < unique.length; i += 40) {
    const formula = `OR(${unique
      .slice(i, i + 40)
      .map(value => (field === "RECORD_ID()" ? `RECORD_ID() = "${value}"` : `{${field}} = "${value}"`))
      .join(", ")})`;
    out.push(...(await listRecords(config.mainBaseId, tableId, { formula, fields })));
  }
  return out;
}

/*
 * The references of the units on To Pay that have no delivery yet, each with
 * what is needed to look it up. Returns { units, items, known, external, noReference }.
 */
async function toPayItems() {
  const units = await listRecords(config.mainBaseId, config.inventoryUnitsTableId, {
    formula: `AND({Payment Status} = "To Pay", {Availability Status} != "Inactive")`,
    fields: ["Ticket Number", "Unfulfilled Orders Log", "Member WTB ID", "External Deal ID"],
  });

  const orderRecords = await recordsWhere(
    config.uolTableId, "RECORD_ID()",
    units.map(unit => clean(unit.fields?.["Unfulfilled Orders Log"])),
    ["Order ID", "Tracking Number"]
  );
  const orderIdOf = new Map(orderRecords.map(record => [record.id, clean(record.fields?.["Order ID"])]));

  const perUnit = units.map(unit => {
    const f = unit.fields || {};
    const linked = clean(f["Unfulfilled Orders Log"])
      ? orderIdOf.get(clean(f["Unfulfilled Orders Log"])) || ""
      : clean(f["Member WTB ID"]);
    const refs = [...new Set([clean(f["Ticket Number"]), linked].filter(ref => REFERENCE.test(ref)))];
    return { refs, external: !refs.length && /^EXTD-/.test(clean(f["Ticket Number"]) || clean(f["External Deal ID"])) };
  });

  const known = await knownReferences(perUnit.flatMap(unit => unit.refs));
  const open = perUnit.filter(unit => unit.refs.length && !unit.refs.some(ref => known.has(ref)));
  const wanted = [...new Set(open.flatMap(unit => unit.refs))];

  const orders = new Map();
  for (const record of [
    ...orderRecords,
    ...(await recordsWhere(
      config.uolTableId, "Order ID",
      wanted.filter(ref => ref.startsWith("ORD-") && ![...orderIdOf.values()].includes(ref)),
      ["Order ID", "Tracking Number"]
    )),
  ]) {
    orders.set(clean(record.fields?.["Order ID"]), { kind: "order", record });
  }
  for (const record of await recordsWhere(
    config.memberWtbsTableId, "Member WTB ID",
    wanted.filter(ref => ref.startsWith("MWTB-")),
    ["Member WTB ID", "Tracking Number"]
  )) {
    orders.set(clean(record.fields?.["Member WTB ID"]), { kind: "member_wtb", record });
  }

  const items = [];
  const noReference = [];
  for (const reference of wanted) {
    const found = orders.get(reference);
    const trackingNumber = clean(found?.record.fields?.["Tracking Number"]);
    if (!found) noReference.push({ reference, tag: "order not found" });
    else if (!trackingNumber) noReference.push({ reference, tag: "no tracking number" });
    else items.push({ kind: found.kind, recordId: found.record.id, reference, trackingNumber });
  }

  return {
    units: units.length,
    unitsOpen: open.length,
    unitsKnown: perUnit.filter(unit => unit.refs.some(ref => known.has(ref))).length,
    external: perUnit.filter(unit => unit.external).length,
    items,
    noReference,
  };
}

function deliveredSinceFormula(since) {
  return (
    `AND({Shipping Status} = "Delivered", {Tracking Number} != "", ` +
    `IS_AFTER(LAST_MODIFIED_TIME({Shipping Status}), "${since.toISOString()}"))`
  );
}

export async function runDeliveryDateSync({ source = "scheduler", since = "", scope = "", dryRun = false } = {}) {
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
  const toPay = source === "startup" || scope === "to-pay";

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

    if (toPay) {
      const pass = await toPayItems();
      const queued = new Set(todo.map(item => item.reference));
      const extra = pass.items.filter(item => !queued.has(item.reference));
      todo.push(...extra);
      summary.missing.push(...pass.noReference);
      summary.toPay = {
        units: pass.units,
        unitsWithDate: pass.unitsKnown,
        unitsWithoutDate: pass.unitsOpen,
        externalDeals: pass.external,
        referencesChecked: extra.length,
        referencesWithoutTracking: pass.noReference.length,
      };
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
    // Why the rest got no date, counted.
    summary.missingByReason = summary.missing.reduce((out, item) => {
      out[item.tag] = (out[item.tag] || 0) + 1;
      return out;
    }, {});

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

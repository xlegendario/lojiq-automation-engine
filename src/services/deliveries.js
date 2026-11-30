/*
 * When a store order or Member WTB was delivered, kept in Supabase
 * (shipment_deliveries, one row per ORD-/MWTB- reference).
 *
 * Airtable only knows "Shipping Status = Delivered", not when. Sellers are
 * paid a fixed number of working days after their pair was delivered, so the
 * admin's Seller Payouts tab needs the date; this is where it comes from.
 */

import { config } from "../config.js";
import { fetchJson } from "../utils/http.js";

function headers(extra = {}) {
  return {
    apikey: config.supabaseKey,
    Authorization: `Bearer ${config.supabaseKey}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

export function deliveriesConfigured() {
  return Boolean(config.supabaseUrl && config.supabaseKey);
}

/*
 * The delivery moment AfterShip reports for a tracking, as an ISO string, or
 * "" when it has none. shipment_delivery_date first; otherwise the time of
 * the last Delivered checkpoint.
 */
export function deliveredAtFromTracking(tracking) {
  if (!tracking || tracking.tag !== "Delivered") return "";

  const checkpoint = [...(tracking.checkpoints || [])]
    .reverse()
    .find(item => item?.tag === "Delivered");

  for (const value of [
    tracking.shipment_delivery_date,
    checkpoint?.checkpoint_time,
    tracking.checkpoints?.at(-1)?.checkpoint_time,
  ]) {
    if (!value) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }

  return "";
}

/*
 * Insert or overwrite deliveries. rows: { reference, kind, airtable_record_id,
 * tracking_number, carrier, delivered_at, source }.
 */
export async function upsertDeliveries(rows) {
  const clean = rows.filter(row => row?.reference && row?.delivered_at);
  if (!clean.length) return 0;

  for (let i = 0; i < clean.length; i += 200) {
    await fetchJson(
      `${config.supabaseUrl}/rest/v1/shipment_deliveries?on_conflict=reference`,
      {
        method: "POST",
        headers: headers({ Prefer: "resolution=merge-duplicates,return=minimal" }),
        body: JSON.stringify(clean.slice(i, i + 200)),
      },
      { retries: 2, timeoutMs: 20000 }
    );
  }

  return clean.length;
}

// Which of these references already have a delivery row.
export async function knownReferences(references) {
  const unique = [...new Set(references.filter(Boolean))];
  const known = new Set();

  for (let i = 0; i < unique.length; i += 100) {
    const list = unique
      .slice(i, i + 100)
      .map(ref => `"${String(ref).replace(/"/g, "")}"`)
      .join(",");

    const rows = await fetchJson(
      `${config.supabaseUrl}/rest/v1/shipment_deliveries?select=reference&reference=in.(${encodeURIComponent(list)})`,
      { headers: headers() },
      { retries: 2, timeoutMs: 20000 }
    );

    for (const row of rows || []) known.add(row.reference);
  }

  return known;
}

/*
 * Record one delivery straight from the tracking sync. Never throws: a
 * missed date is recovered by the daily deliveryDateSync, and the status
 * change in Airtable must not fail because Supabase did.
 */
export async function recordDelivery({ reference, kind, recordId, trackingNumber, tracking }) {
  if (!deliveriesConfigured() || !reference) return false;

  const deliveredAt = deliveredAtFromTracking(tracking);
  try {
    await upsertDeliveries([{
      reference,
      kind,
      airtable_record_id: recordId || "",
      tracking_number: String(trackingNumber || ""),
      carrier: tracking?.slug || "",
      delivered_at: deliveredAt || new Date().toISOString(),
      source: deliveredAt ? "aftership" : "status_change",
    }]);
    return true;
  } catch (error) {
    console.error("[deliveries] not recorded", { reference, message: error.message });
    return false;
  }
}

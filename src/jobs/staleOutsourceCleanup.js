/*
 * Store orders left on Outsource long after anyone looks for a pair.
 *
 * An order a store sold that we never supplied stays on Outsource for good:
 * the store fulfilment sync only reads Shopify orders changed in the last few
 * hours, so a store that shipped it itself weeks ago is never seen. On
 * 22-12-2026 274 such orders were older than two weeks.
 *
 * Once a day, for store orders on Outsource without a pair and older than
 * STALE_OUTSOURCE_MIN_DAYS (14), Shopify is asked how the order ended:
 *
 *   - cancelled, or the line refunded       -> Cancelled
 *   - the line fulfilled (by the store)     -> Store Fulfilled
 *   - neither, and older than STALE_OUTSOURCE_GIVE_UP_DAYS (30)
 *                                           -> Store Fulfilled: past a month
 *                                              it is not ours to source any more
 *
 * Marketplace orders are left alone: each marketplace has its own check that
 * reads the marketplace itself. Dry run until STALE_OUTSOURCE_APPLY=true
 * (Dario, 22-12-2026).
 */
import { config } from "../config.js";
import { getRecord, listRecords, updateRecord } from "../services/airtable.js";
import { getShopifyOrder } from "../services/shopify.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const settings = () => ({
  apply: String(process.env.STALE_OUTSOURCE_APPLY || "").toLowerCase() === "true",
  minDays: num("STALE_OUTSOURCE_MIN_DAYS", 14),
  giveUpDays: num("STALE_OUTSOURCE_GIVE_UP_DAYS", 30),
  max: num("STALE_OUTSOURCE_MAX", 100),
});

const FIELDS = [
  "Order ID",
  "Order Date",
  "Store Name",
  "Client",
  "Shopify Order ID",
  "Shopify Variant ID",
  "Notes",
];

/*
 * What Shopify's order says about our line. Pure, for the tests.
 * Returns { status, why } or null to leave the order.
 */
export function decide({ order, variantId, ageDays, giveUpDays }) {
  if (order) {
    if (order.cancelled_at) return { status: "Cancelled", why: "cancelled in Shopify" };

    const line = (order.line_items || []).find(
      item => variantId && String(item.variant_id) === String(variantId)
    );

    if (line) {
      const refunded = (order.refunds || [])
        .flatMap(refund => refund.refund_line_items || [])
        .filter(item => String(item.line_item_id) === String(line.id))
        .reduce((total, item) => total + (Number(item.quantity) || 0), 0);

      if (refunded >= (Number(line.quantity) || 1)) return { status: "Cancelled", why: "refunded in Shopify" };
      if (line.fulfillment_status === "fulfilled") return { status: "Store Fulfilled", why: "shipped by the store in Shopify" };
    }
  }

  if (ageDays >= giveUpDays) {
    return { status: "Store Fulfilled", why: `no outcome in Shopify after ${giveUpDays} days` };
  }

  return null;
}

export async function runStaleOutsourceCleanup({ source = "scheduler" } = {}) {
  const { apply, minDays, giveUpDays, max } = settings();
  const summary = { source, apply, checked: 0, cancelled: 0, storeFulfilled: 0, left: 0, errors: [], byStore: {} };

  const records = await listRecords(config.mainBaseId, config.uolTableId, {
    formula:
      `AND({Fulfillment Status} = 'Outsource', {Linked Inventory Unit} = '', {Marketplace} = '', {Shopify Order ID} != '', ` +
      `{Order Date} != '', IS_BEFORE({Order Date}, DATEADD(NOW(), -${minDays}, 'days')))`,
    fields: FIELDS,
    sort: [{ field: "Order Date", direction: "asc" }],
  });

  const merchants = new Map();
  const merchantFor = async id => {
    if (!id) return null;
    if (!merchants.has(id)) {
      merchants.set(id, getRecord(config.mainBaseId, config.merchantsTableId, id).catch(() => null));
    }
    return merchants.get(id);
  };

  for (const record of records.slice(0, max)) {
    const f = record.fields || {};
    const store = String((f["Store Name"] || [])[0] || "?");
    const ageDays = (Date.now() - Date.parse(f["Order Date"])) / DAY_MS;

    summary.checked += 1;

    let order = null;

    try {
      const merchant = await merchantFor((f.Client || [])[0]);
      const storeUrl = merchant?.fields?.["Shopify Store URL"];
      const accessToken = merchant?.fields?.["Shopify Token"];

      if (storeUrl && accessToken && f["Shopify Order ID"]) {
        order = await getShopifyOrder({
          storeUrl,
          accessToken,
          orderId: f["Shopify Order ID"],
          apiVersion: config.shopifyApiVersion,
        });
      }
    } catch (error) {
      // Unreadable is not an answer: only the 30-day rule can close it.
      summary.errors.push({ order: f["Order ID"], error: error.message });
    }

    const outcome = decide({ order, variantId: f["Shopify Variant ID"], ageDays, giveUpDays });
    const row = (summary.byStore[store] ||= { cancelled: [], storeFulfilled: [], left: 0 });

    if (!outcome) {
      summary.left += 1;
      row.left += 1;
      continue;
    }

    (outcome.status === "Cancelled" ? row.cancelled : row.storeFulfilled).push(f["Order ID"]);
    summary[outcome.status === "Cancelled" ? "cancelled" : "storeFulfilled"] += 1;

    console.log(
      `[stale-outsource] ${apply ? "" : "WOULD "}${f["Order ID"]} ${store} ` +
        `${Math.floor(ageDays)}d -> ${outcome.status} (${outcome.why})`
    );

    if (!apply) continue;

    try {
      const stamp = `Outsource cleanup: ${outcome.why}, set to ${outcome.status} (${new Date().toISOString()}).`;

      await updateRecord(config.mainBaseId, config.uolTableId, record.id, {
        "Fulfillment Status": outcome.status,
        Notes: [String(f.Notes || "").trim(), stamp].filter(Boolean).join("\n"),
      });
    } catch (error) {
      summary.errors.push({ order: f["Order ID"], error: error.message });
    }
  }

  summary.remaining = Math.max(0, records.length - max);

  return summary;
}

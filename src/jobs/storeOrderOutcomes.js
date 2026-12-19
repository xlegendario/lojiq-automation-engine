/*
 * How a store's Shopify orders ended: shipped when, refunded or cancelled
 * when. Read once for the stores below, to see how many orders get cancelled
 * and how long the ones we did not supply take. "Store Fulfilled" in Airtable
 * cannot tell: a refunded pair ends up there too.
 *
 * Only reads Shopify. Customer data is not asked for or kept.
 */
import { config } from "../config.js";
import { listRecords } from "../services/airtable.js";
import { listIntakeOrders } from "../services/shopify.js";
import { hasOrderOutcomes, saveOrderOutcomes } from "../services/supabase.js";

const STORES = ["ALC SELECT STORE SL", "SNEAKEREGEER"];
const DAYS = 59;
const PERIOD_DAYS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const ORDER_FIELDS =
  "id,name,created_at,cancelled_at,cancel_reason,financial_status,line_items,refunds,fulfillments";

const latest = values => values.filter(Boolean).sort().pop() || null;
const earliest = values => values.filter(Boolean).sort()[0] || null;
const sum = values => values.reduce((total, value) => total + (Number(value) || 0), 0);

export function outcomeRows(store, order) {
  const refunds = (order.refunds || []).flatMap(refund =>
    (refund.refund_line_items || []).map(line => ({ ...line, at: refund.created_at }))
  );

  const shipped = (order.fulfillments || [])
    .filter(fulfillment => fulfillment.status === "success")
    .flatMap(fulfillment =>
      (fulfillment.line_items || []).map(line => ({
        id: line.id,
        quantity: line.quantity,
        at: fulfillment.created_at,
        location: fulfillment.location_id,
        carrier: fulfillment.tracking_company,
        status: fulfillment.shipment_status,
        updatedAt: fulfillment.updated_at,
      }))
    );

  return (order.line_items || []).map(line => {
    const back = refunds.filter(refund => refund.line_item_id === line.id);
    const out = shipped.filter(item => item.id === line.id);

    return {
      store,
      line_id: String(line.id),
      order_id: String(order.id),
      order_name: order.name || null,
      variant_id: line.variant_id ? String(line.variant_id) : null,
      sku: line.sku || null,
      title: line.title || null,
      variant_title: line.variant_title || null,
      price: Number(line.price) || null,
      quantity: line.quantity ?? null,
      current_quantity: line.current_quantity ?? null,
      ordered_at: order.created_at,
      financial_status: order.financial_status || null,
      cancelled_at: order.cancelled_at || null,
      cancel_reason: order.cancel_reason || null,
      refunded_quantity: sum(back.map(refund => refund.quantity)),
      refunded_at: earliest(back.map(refund => refund.at)),
      restock_type: back[0]?.restock_type || null,
      fulfilled_quantity: sum(out.map(item => item.quantity)),
      fulfilled_at: earliest(out.map(item => item.at)),
      fulfilled_location: out[0]?.location ? String(out[0].location) : null,
      carrier: out[0]?.carrier || null,
      shipment_status: out[0]?.status || null,
      shipment_updated_at: latest(out.map(item => item.updatedAt)),
    };
  });
}

export async function runStoreOrderOutcomes({ source = "manual" } = {}) {
  const stores = {};

  for (const store of STORES) {
    if (await hasOrderOutcomes(store)) {
      stores[store] = "read before";
      continue;
    }

    const [merchant] = await listRecords(config.mainBaseId, config.merchantsTableId, {
      formula: `{Store Name} = '${store}'`,
      fields: ["Store Name", "Shopify Store URL", "Shopify Token"],
      maxRecords: 1,
    });

    if (!merchant) {
      stores[store] = "not in Merchants";
      continue;
    }

    // Newest period last: the store only counts as read once all of it is in.
    const rows = [];
    for (let back = DAYS; back > 0; back -= PERIOD_DAYS) {
      const orders = await listIntakeOrders({
        storeUrl: merchant.fields["Shopify Store URL"],
        accessToken: merchant.fields["Shopify Token"],
        apiVersion: config.shopifyApiVersion,
        query: {
          status: "any",
          created_at_min: new Date(Date.now() - back * DAY_MS).toISOString(),
          created_at_max: new Date(Date.now() - Math.max(0, back - PERIOD_DAYS) * DAY_MS).toISOString(),
          fields: ORDER_FIELDS,
        },
      });
      rows.push(...orders.flatMap(order => outcomeRows(store, order)));
    }

    await saveOrderOutcomes(rows);
    stores[store] = `${rows.length} lines`;
  }

  return { source, stores, finishedAt: new Date().toISOString() };
}

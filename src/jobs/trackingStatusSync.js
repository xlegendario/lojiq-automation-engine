import pLimit from "p-limit";
import { config } from "../config.js";
import { listRecords, getRecord, updateRecord } from "../services/airtable.js";
import { createTracking, getTracking } from "../services/aftership.js";
import { sendDeliveredDiscord, sendItemShipped, sendMemberWtbDelivered } from "../services/notifications.js";
import { recordDelivery } from "../services/deliveries.js";

let running = false;

const ORDER_FIELDS = [
  "Order ID", "Store Name", "Shopify Order Number", "Product Name", "SKU", "Size", "Brand",
  "Tracking Number", "Tracking URL", "Shipping Status", "Linked Seller ID", "Linked Inventory Unit",
  "Linked Item ID", "Picture", "Record ID",
  "Fulfillment Status", "Last Shipping Timestamp"
];

// A want-to-buy has no store and no Shopify order; it has a buyer and its
// own number. Same three tracking fields though, which is why the whole
// job applies at all.
const MEMBER_WTB_FIELDS = [
  "Member WTB ID", "Product Name", "SKU", "Size", "Brand",
  "Tracking Number", "Tracking URL", "Shipping Status",
  "Fulfillment Status", "Buyer Seller ID", "Payment Status", "Picture"
];

// Both passes ask the same question, so they ask it in the same words.
const TRACKING_FORMULA =
  `AND({Tracking Number} != "",{Tracking URL} != "",` +
  `OR({Shipping Status} = "Pending",{Shipping Status} = "Shipped"))`;

export async function runTrackingStatusSync({ source = "scheduler" } = {}) {
  if (!config.engineEnabled || !config.trackingEnabled) {
    return { skipped: true, reason: "disabled" };
  }
  if (running) return { skipped: true, reason: "already-running" };

  running = true;
  const startedAt = new Date();
  // The four numbers at the top still count orders and nothing else - they
  // are what the health endpoint has always reported. Want-to-buys are
  // counted beside them rather than mixed in, so a run stays readable.
  const summary = {
    source, shadowMode: config.shadowMode, checked: 0, shipped: 0, delivered: 0, unchanged: 0, registered: 0,
    memberWtb: { checked: 0, shipped: 0, delivered: 0, unchanged: 0 },
    errors: []
  };

  try {
    const orders = await listRecords(config.mainBaseId, config.uolTableId, {
      formula: TRACKING_FORMULA,
      fields: ORDER_FIELDS
    });

    const limit = pLimit(config.concurrency);

    await Promise.all(orders.map(order => limit(async () => {
      summary.checked += 1;
      try {
        const result = await processOrder(order);
        summary[result] += 1;
      } catch (error) {
        summary.errors.push({
          recordId: order.id,
          orderId: order.fields["Order ID"],
          trackingNumber: order.fields["Tracking Number"],
          message: error.message,
          status: error.status,
          response: error.body,
        });
        console.error("[tracking-sync] record failed", summary.errors.at(-1));
      }
    })));

    // A second pass, deliberately, rather than one query over both tables.
    // Merging them would mean every write from here on has to work out
    // which table it is in, and getting that wrong writes a want-to-buy's
    // status onto an order.
    const memberWtbs = await listRecords(config.mainBaseId, config.memberWtbsTableId, {
      formula: TRACKING_FORMULA,
      fields: MEMBER_WTB_FIELDS
    });

    await Promise.all(memberWtbs.map(record => limit(async () => {
      summary.memberWtb.checked += 1;
      try {
        const result = await processMemberWtb(record);
        summary.memberWtb[result] += 1;
      } catch (error) {
        summary.errors.push({
          recordId: record.id,
          memberWtbId: record.fields["Member WTB ID"],
          trackingNumber: record.fields["Tracking Number"],
          message: error.message,
          status: error.status,
          response: error.body,
        });
        console.error("[tracking-sync] member wtb failed", summary.errors.at(-1));
      }
    })));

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

const REGISTER_WITHIN_MS = 45 * 24 * 60 * 60 * 1000;

/*
 * Whether a parcel AfterShip does not know should be registered now.
 *
 * Only recent and not cancelled: AfterShip forgets parcels after a while, and
 * a hundred orders from months ago would each cost a new tracking.
 */
export function shouldRegister(fields, now = Date.now()) {
  if (fields["Fulfillment Status"] === "Cancelled") return false;

  const since = Date.parse(fields["Last Shipping Timestamp"] || "");

  return Number.isFinite(since) && now - since < REGISTER_WITHIN_MS;
}

async function processOrder(order) {
  const fields = order.fields;
  const tracking = await getTracking(fields["Tracking Number"]);

  /*
   * Pending here, unknown at AfterShip: the parcel would never move, and the
   * seller got a delay penalty for a delivered pair (UNION, 18-12-2026). The
   * creation job only looks at orders without a status, so it is put right
   * here. The next run reads the status.
   */
  if (!tracking) {
    if (!shouldRegister(fields)) return "unchanged";

    if (!config.shadowMode) {
      try {
        await createTracking({
          trackingNumber: String(fields["Tracking Number"]).trim(),
          orderId: fields["Order ID"],
          airtableRecordId: order.id,
        });
      } catch (error) {
        // Several orders in one box: the first one of this run registered it.
        const again = Number(error?.body?.meta?.code) === 4003 &&
          await getTracking(fields["Tracking Number"]);

        if (!again) throw error;
      }
    }

    console.log("[tracking-sync] REGISTERED", audit(order));
    return "registered";
  }

  const tag = tracking?.tag;

  if (tag === "InTransit" && fields["Shipping Status"] !== "Shipped") {
    await handleShipped(order);
    return "shipped";
  }

  if (tag === "Delivered") {
    await handleDelivered(order, tracking);
    return "delivered";
  }

  return "unchanged";
}

async function processMemberWtb(record) {
  const fields = record.fields;
  const tracking = await getTracking(fields["Tracking Number"]);
  const tag = tracking?.tag;

  if (tag === "InTransit" && fields["Shipping Status"] !== "Shipped") {
    if (!config.shadowMode) {
      await updateRecord(config.mainBaseId, config.memberWtbsTableId, record.id, {
        "Fulfillment Status": "Fulfilled",
        "Shipping Status": "Shipped",
      });
    }

    // No notification on shipped, on purpose. The order side posts to a
    // service that knows nothing about want-to-buys, and the buyer reads
    // "Shipped" in the portal anyway.
    console.log("[tracking-sync] MEMBER WTB SHIPPED", auditMemberWtb(record));
    return "shipped";
  }

  if (tag === "Delivered") {
    if (!config.shadowMode) {
      await updateRecord(config.mainBaseId, config.memberWtbsTableId, record.id, {
        "Fulfillment Status": "Fulfilled",
        "Shipping Status": "Delivered",
      });

      const buyer = await getFirstLinked(
        config.mainBaseId,
        config.sellersTableId,
        fields["Buyer Seller ID"]
      );

      await sendMemberWtbDelivered({ memberWtb: record, buyer });

      // When it arrived, for the seller's payout date (shipment_deliveries).
      await recordDelivery({
        reference: fields["Member WTB ID"],
        kind: "member_wtb",
        recordId: record.id,
        trackingNumber: fields["Tracking Number"],
        tracking,
      });
    }

    console.log("[tracking-sync] MEMBER WTB DELIVERED", auditMemberWtb(record));
    return "delivered";
  }

  return "unchanged";
}

function auditMemberWtb(record) {
  return {
    shadowMode: config.shadowMode,
    recordId: record.id,
    memberWtbId: record.fields["Member WTB ID"],
    trackingNumber: record.fields["Tracking Number"],
    previousShippingStatus: record.fields["Shipping Status"],
  };
}

async function handleShipped(order) {
  if (!config.shadowMode) {
    await updateRecord(config.mainBaseId, config.uolTableId, order.id, {
      "Fulfillment Status": "Fulfilled",
      "Shipping Status": "Shipped",
    });
  }

  // Make's second router route is unconditional, so this notification is always sent.
  if (!config.shadowMode) await sendItemShipped(order);

  console.log("[tracking-sync] SHIPPED", audit(order));
}

async function handleDelivered(order, tracking) {
  if (!config.shadowMode) {
    await updateRecord(config.mainBaseId, config.uolTableId, order.id, {
      "Fulfillment Status": "Fulfilled",
      "Shipping Status": "Delivered",
    });
  }

  const [seller, inventoryUnit] = await Promise.all([
    getFirstLinked(config.mainBaseId, config.sellersTableId, order.fields["Linked Seller ID"]),
    getFirstLinked(config.mainBaseId, config.inventoryUnitsTableId, order.fields["Linked Inventory Unit"]),
  ]);

  if (!config.shadowMode) await sendDeliveredDiscord({ order, seller, inventoryUnit });

  // When it arrived, for the seller's payout date (shipment_deliveries).
  if (!config.shadowMode) {
    await recordDelivery({
      reference: order.fields["Order ID"],
      kind: "order",
      recordId: order.id,
      trackingNumber: order.fields["Tracking Number"],
      tracking,
    });
  }

  console.log("[tracking-sync] DELIVERED", audit(order, {
    sellerId: seller?.id || null,
    inventoryUnitId: inventoryUnit?.id || null,
  }));
}

async function getFirstLinked(baseId, tableId, value) {
  const recordId = Array.isArray(value) ? value[0] : value;
  return recordId ? getRecord(baseId, tableId, recordId) : null;
}

function audit(order, extra) {
  return {
    shadowMode: config.shadowMode,
    recordId: order.id,
    orderId: order.fields["Order ID"],
    trackingNumber: order.fields["Tracking Number"],
    previousShippingStatus: order.fields["Shipping Status"],
    ...extra,
  };
}

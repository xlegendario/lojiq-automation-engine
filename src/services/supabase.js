import { config } from "../config.js";
import { fetchJson } from "../utils/http.js";

function assertConfigured() {
  if (!config.supabaseUrl || !config.supabaseKey) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for this job"
    );
  }
}

// One row of store_listings for a Shopify variant of a merchant, or null.
// Same lookup as the Supabase "search rows" module in Make 6.1.2.
export async function findStoreListing({
  merchantRecordId,
  shopifyProductId,
  shopifyVariantId,
}) {
  assertConfigured();

  const params = new URLSearchParams({
    select:
      "shopify_product_id,shopify_variant_id,shopify_inventory_item_id," +
      "size,sku,shopify_sku,stockx_product_name,brand,picture_url,match_risk_level",
    merchant_record_id: `eq.${merchantRecordId}`,
    shopify_product_id: `eq.${shopifyProductId}`,
    shopify_variant_id: `eq.${shopifyVariantId}`,
    limit: "1",
  });

  const rows = await fetchJson(
    `${config.supabaseUrl}/rest/v1/store_listings?${params}`,
    {
      headers: {
        apikey: config.supabaseKey,
        Authorization: `Bearer ${config.supabaseKey}`,
      },
    }
  );

  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

// What a store pays for a size of the supplier network, or null when it is
// not in there. Closed sizes count: the order can be from just before.
export async function findNetworkListing({ merchantRecordId, sku, size }) {
  assertConfigured();

  const params = new URLSearchParams({
    select: "store_price,cost,status",
    merchant_record_id: `eq.${merchantRecordId}`,
    sku: `eq.${String(sku || "").trim().toUpperCase().replace(/\s+/g, "-")}`,
    size: `eq.${String(size || "").trim()}`,
    limit: "1",
  });
  const rows = await fetchJson(`${config.supabaseUrl}/rest/v1/supplier_network_listings?${params}`, {
    headers: restHeaders(),
  });

  return Number(rows?.[0]?.store_price) > 0 ? rows[0] : null;
}

const restHeaders = () => ({
  apikey: config.supabaseKey,
  Authorization: `Bearer ${config.supabaseKey}`,
  "Content-Type": "application/json",
});

export async function hasOrderOutcomes(store) {
  assertConfigured();
  const params = new URLSearchParams({ select: "line_id", store: `eq.${store}`, limit: "1" });
  const rows = await fetchJson(`${config.supabaseUrl}/rest/v1/store_order_outcomes?${params}`, {
    headers: restHeaders(),
  });
  return rows.length > 0;
}

export async function saveOrderOutcomes(rows) {
  assertConfigured();
  const unique = [...new Map(rows.map(row => [row.line_id, row])).values()];

  for (let i = 0; i < unique.length; i += 500) {
    await fetchJson(`${config.supabaseUrl}/rest/v1/store_order_outcomes?on_conflict=store,line_id`, {
      method: "POST",
      headers: { ...restHeaders(), Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(unique.slice(i, i + 500)),
    });
  }
}

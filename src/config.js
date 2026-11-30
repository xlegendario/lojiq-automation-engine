function bool(name, fallback = false) {
  const value = process.env[name];

  if (value == null || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(
    value.toLowerCase()
  );
}

function required(name) {
  const value = process.env[name];

  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}`
    );
  }

  return value;
}

export const config = {
  port: Number(process.env.PORT || 3000),

  engineEnabled: bool(
    "AUTOMATION_ENGINE_ENABLED",
    true
  ),

  runOnStart: bool(
    "RUN_ON_START",
    false
  ),

  manualToken:
    process.env.MANUAL_TRIGGER_TOKEN || "",

  // Existing tracking status sync
  trackingEnabled: bool(
    "TRACKING_SYNC_ENABLED",
    true
  ),

  shadowMode: bool(
    "SHADOW_MODE",
    true
  ),

  trackingCron:
    process.env.TRACKING_SYNC_CRON ||
    "0 * * * *",

  concurrency: Math.max(
    1,
    Number(
      process.env.TRACKING_SYNC_CONCURRENCY || 3
    )
  ),

  // New tracking creation sync
  // Defaults intentionally remain safe.
  trackingCreationEnabled: bool(
    "TRACKING_CREATION_ENABLED",
    false
  ),

  trackingCreationShadowMode: bool(
    "TRACKING_CREATION_SHADOW_MODE",
    true
  ),

  trackingCreationCron:
    process.env.TRACKING_CREATION_CRON ||
    "*/5 * * * *",

  trackingCreationConcurrency: Math.max(
    1,
    Number(
      process.env
        .TRACKING_CREATION_CONCURRENCY || 3
    )
  ),

    // Pending Intake sync
  pendingIntakeEnabled: bool(
    "PENDING_INTAKE_SYNC_ENABLED",
    false
  ),

  pendingIntakeShadowMode: bool(
    "PENDING_INTAKE_SYNC_SHADOW_MODE",
    true
  ),

  pendingIntakeCron:
    process.env.PENDING_INTAKE_SYNC_CRON ||
    "*/15 * * * *",

  pendingIntakeConcurrency: Math.max(
    1,
    Number(
      process.env
        .PENDING_INTAKE_SYNC_CONCURRENCY || 3
    )
  ),

  shopifyApiVersion:
    process.env.SHOPIFY_API_VERSION ||
    "2026-07",

  // Order intake (replaces Make 6.1.2). Off by default; which stores run,
  // and whether for real, is set per store in Merchants
  // "Order Intake Automation".
  orderIntakeEnabled: bool(
    "ORDER_INTAKE_ENABLED",
    false
  ),

  orderIntakeCron:
    process.env.ORDER_INTAKE_CRON ||
    "*/15 * * * *",

  // Rompslomp, for the purchase expenses of the StockX/GOAT watchers.
  rompslompToken:
    process.env.ROMPSLOMP_API_TOKEN || "",

  // Key in the URL of the hooks that replace Make webhooks
  // (/hooks/...?key=). Without it the hooks answer 503.
  hooksKey:
    process.env.ENGINE_HOOKS_KEY || "",

  supabaseUrl: (
    process.env.SUPABASE_URL || ""
  ).replace(/\/$/, ""),

  supabaseKey:
    process.env.SUPABASE_SERVICE_ROLE_KEY || "",

  retailedApiKey:
    process.env.RETAILED_API_KEY || "",

  retailedSearchUrl:
    process.env.RETAILED_STOCKX_SEARCH_URL ||
    "https://app.retailed.io/api/v1/scraper/stockx/search",

  retailedRetryDelayMs: Math.max(
    0,
    Number(
      process.env.RETAILED_RETRY_DELAY_MS ||
        10000
    )
  ),

  // Store fulfillment sync
  storeFulfillmentEnabled: bool(
    "STORE_FULFILLMENT_SYNC_ENABLED",
    false
  ),

  storeFulfillmentShadowMode: bool(
    "STORE_FULFILLMENT_SYNC_SHADOW_MODE",
    true
  ),

  storeFulfillmentCron:
    process.env
      .STORE_FULFILLMENT_SYNC_CRON ||
    "*/10 * * * *",

  storeFulfillmentLookbackMinutes:
    Math.max(
      20,
      Number(
        process.env
          .STORE_FULFILLMENT_LOOKBACK_MINUTES ||
          280
      )
    ),

  storeFulfillmentConcurrency:
    Math.max(
      1,
      Number(
        process.env
          .STORE_FULFILLMENT_SYNC_CONCURRENCY ||
          2
      )
    ),

  // Airtable
  airtableToken: required("AIRTABLE_TOKEN"),

  mainBaseId:
    process.env.AIRTABLE_MAIN_BASE_ID ||
    "appHoMBqKDPnVfWJY",

  uolTableId:
    process.env.AIRTABLE_UOL_TABLE_ID ||
    "tblFdnvcyttZyGx0b",

  pendingIntakeTableId:
    process.env
      .AIRTABLE_PENDING_INTAKE_TABLE_ID ||
    "tbl3nKf6L3mzlkwAw",

  merchantsTableId:
    process.env
      .AIRTABLE_MERCHANTS_TABLE_ID ||
    "tbl5ZbrS4KdJ2QQaf",

  sellersTableId:
    process.env.AIRTABLE_SELLERS_TABLE_ID ||
    "tblHXvGz5aRaw93jB",

  inventoryUnitsTableId:
    process.env
      .AIRTABLE_INVENTORY_UNITS_TABLE_ID ||
    "tblt1aavfuJgspt8x",

  // A want-to-buy from a member ships like any order and carries the same
  // three tracking fields, so the tracking jobs walk this table too.
  memberWtbsTableId:
    process.env
      .AIRTABLE_MEMBER_WTBS_TABLE_ID ||
    "tblPIj8O7e1dabZxn",

  // Releasing orders that were held for the store
  releaseHeldOrdersEnabled: bool(
    "RELEASE_HELD_ORDERS_ENABLED",
    true
  ),

  releaseHeldOrdersShadowMode: bool(
    "RELEASE_HELD_ORDERS_SHADOW_MODE",
    true
  ),

  // Every five minutes. The window is measured in hours, so this is
  // precise enough, and a store that gets two hours will not notice five
  // minutes either way.
  releaseHeldOrdersCron:
    process.env.RELEASE_HELD_ORDERS_CRON ||
    "*/5 * * * *",

  // External Sales parcels (block 6). Their parcels live in Supabase, so
  // this job works through the Lojiq portal rather than Airtable.
  externalParcelsEnabled: bool(
    "EXTERNAL_PARCEL_SYNC_ENABLED",
    false
  ),

  externalParcelsShadowMode: bool(
    "EXTERNAL_PARCEL_SYNC_SHADOW_MODE",
    true
  ),

  externalParcelsCron:
    process.env.EXTERNAL_PARCEL_SYNC_CRON ||
    "20 * * * *",

  externalParcelsBatchSize: Math.max(
    1,
    Number(
      process.env
        .EXTERNAL_PARCEL_SYNC_BATCH_SIZE || 100
    )
  ),

  // Delivery dates for seller payouts (jobs/deliveryDateSync.js): daily
  // catch-up for whatever the tracking sync did not write.
  deliveryDatesCron:
    process.env.DELIVERY_DATE_SYNC_CRON ||
    "15 5 * * *",

  deliveryDatesLookbackDays: Math.max(
    1,
    Number(process.env.DELIVERY_DATE_SYNC_LOOKBACK_DAYS || 45)
  ),

  lojiqPortalBaseUrl: (
    process.env.LOJIQ_PORTAL_BASE_URL || ""
  ).replace(/\/$/, ""),

  lojiqPortalSecret:
    process.env.COUNTER_OFFERS_SECRET || "",

  // AfterShip
  aftershipKey: required(
    "AFTERSHIP_API_KEY"
  ),

  aftershipVersion:
    process.env.AFTERSHIP_API_VERSION ||
    "2026-01",

  // Existing outbound notifications
  itemShippedWebhookUrl:
    process.env.ITEM_SHIPPED_WEBHOOK_URL ||
    "",

  deliveredDiscordWebhookUrl:
    process.env
      .DELIVERED_DISCORD_WEBHOOK_URL || "",
};

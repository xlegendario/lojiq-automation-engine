// Per-store settings of the order intake.
//
// Every store has the same handful of settings, so they can move to a
// settings page later without code:
//
//   minPrice            a line must cost more than this, in the store's own
//                       currency (PLN for APLUG, RON for Sosu)
//   currency            converted to euro for Airtable; default EUR
//   excludeWords        a line is skipped when its product name or variant
//                       title contains one of these (case does not matter).
//                       Variant words mark stock the store ships itself:
//                       APLUG "48H"/"72H", SNEAKEREGEER "⚡" (only on
//                       orders from before 14-12-2026; since then its own
//                       stock sits on a location, see storeShipsItself).
//   excludeSkus         a line is skipped when its SKU contains one of these
//   shoesOnly           skip lines whose size has no number (clothing)
//   excludeOrderTags    skip whole orders carrying one of these tags
//   excludeRoundPrices  skip lines priced at a whole amount (SneakerAsk)
//   paidOnly            only paid orders, plus cash on delivery
//   stockCheck          null: every line is an order for us (UOL).
//                       { ownLocations }: when Shopify assigned the line to
//                       one of these locations and the store still has stock
//                       there, the store looks first (Pending Intake).
//   ourStock            our 48 hour stock is live in this store. A line sold
//                       on it gets "Promised Ship By" in UOL: "location"
//                       when Shopify assigned it to our location and the
//                       pair was there, "express" when the buyer chose
//                       Express (UNION). Null: our stock is not listed.
//   connectInventory    stock the item at our location in their Shopify,
//                       so "Move to our location" can work later
//   skuSource           only for lines without a store listing: "product"
//                       takes the product's SKU (variant SKUs of these
//                       stores carry the size), "line" the line's own SKU
//
// Size and SKU come from the store listing; without one, the size is read
// with normalizeSize (the same reader as the Active Products sync) and the
// product is matched through Retailed.

const defaults = {
  minPrice: 50,
  currency: "EUR",
  excludeWords: [],
  excludeSkus: [],
  shoesOnly: false,
  excludeOrderTags: [],
  excludeRoundPrices: false,
  paidOnly: false,
  stockCheck: null,
  ourStock: null,
  sets: null,
  connectInventory: true,
  skuSource: "product",
  requireLocationSync: true,
  lookbackMinutes: 145,
};

const store = settings => ({ ...defaults, ...settings });

export const STORES = {
  goldenbean: store({
    merchantId: "recUCsNjUkAbw0QuC",
    name: "The Golden Bean Coffee & Kicks",
    ourStock: "location",
    minPrice: 0,
    excludeOrderTags: ["FLOWSTOCK"],
  }),

  fastcop: store({
    merchantId: "recnfpGr6MrJbEvwX",
    name: "FastCop Store",
    ourStock: "location",
    minPrice: 0,
    excludeOrderTags: ["FLOWSTOCK"],
  }),

  sneakeregeer: store({
    merchantId: "rechUAQ4tLIp19QV9",
    name: "SNEAKEREGEER",
    ourStock: "location",
    excludeWords: ["cadeaubon", "giftcard", "⚡"],
    excludeOrderTags: ["FLOWSTOCK"],
  }),

  aplug: store({
    merchantId: "recj8Fr1aP7q3ks3J",
    name: "APLUG.PL",
    minPrice: 215,
    currency: "PLN",
    excludeWords: ["cadeaubon", "giftcard", "Fear of God", "Pop Mart", "48H", "72H"],
    shoesOnly: true,
    skuSource: "line",
  }),

  genky: store({
    merchantId: "recNqfgpqHFppbkeT",
    name: "Genky Sneakers",
    // Slow stock sits on our Partner location there and promises nothing.
    ourStock: "location",
    excludeWords: ["cadeaubon", "giftcard", "Fear of God", "Pop Mart"],
    shoesOnly: true,
  }),

  mentastore: store({
    merchantId: "recmfT0GbMwQEQsJw",
    name: "Mentastore V.O.F.",
    ourStock: "location",
    excludeWords: ["cadeaubon", "giftcard", "Fear of God", "Pop Mart"],
    shoesOnly: true,
  }),

  madonnina: store({
    merchantId: "recYPJ2d0pqJhrElT",
    name: "Madonnina Resell",
    minPrice: 0,
    excludeWords: ["Labubu", "Custom", "Crep Protect"],
    excludeSkus: ["U9060ERC"],
    paidOnly: true,
  }),

  selectstore: store({
    merchantId: "recHzP1hUrh92w6s0",
    name: "ALC SELECT STORE SL",
    excludeWords: ["giftcard", "Fear of God"],
    excludeOrderTags: ["FLOWSTOCK"],
  }),

  sosu: store({
    merchantId: "recEFkQdnjaVzOTO6",
    name: "SOSU KICKS S.R.L.",
    minPrice: 250,
    currency: "RON",
    excludeWords: ["cadeaubon", "giftcard", "Fear of God", "Pop Mart", "adidas XLG"],
    excludeSkus: ["yzy-ys-01"],
    skuSource: "line",
    stockCheck: { ownLocations: ["67834773642"] },
  }),

  // Every size twice: "42 / Express" (consignor stock, 48h) and
  // "42 / Standard" (autopricing, sourced after the sale). The choice goes
  // to UOL's Delivery field. Express is already stocked on our location by
  // the consignment run and Standard must never be, so nothing is connected.
  union: store({
    merchantId: "recYJgfQMAAXkrY4Q",
    name: "UNION Amsterdam",
    ourStock: "express",
    minPrice: 0,
    excludeWords: ["cadeaubon", "giftcard", "gift card"],
    connectInventory: false,
    // An order with an open balance (an order edit waiting for its payment
    // link) is not sold yet; its lines come in once it is paid.
    paidOnly: true,
    // A full set sells below two loose pieces. The pieces still come in at
    // their own list price, so the consignor's ceiling is that of a loose
    // piece, and we take 5 per piece instead of 10 (one order, one parcel).
    // The tag is for sets put together by hand, such as an order edit.
    sets: { groupPattern: "full set", orderTag: "full-set", fee: 5 },
  }),

  sneakerask: store({
    merchantId: "recsG470xt53Vy8KF",
    name: "SneakerAsk",
    excludeWords: ["Fear Of God", "Maison Mihara", "Custom"],
    excludeRoundPrices: true,
    shoesOnly: true,
    connectInventory: false,
  }),
};

const contains = (text, part) =>
  String(text ?? "").toLowerCase().includes(String(part).toLowerCase());

// Why a line is skipped, or null when it counts.
export function lineSkipReason(settings, line) {
  const price = Number(line.price);

  if (!(price > settings.minPrice)) return "below minimum price";

  if (settings.excludeRoundPrices && Number.isInteger(price)) {
    return "whole-amount price";
  }

  if (String(line.fulfillment_status ?? "").toLowerCase() === "fulfilled") {
    return "already fulfilled";
  }

  const word = settings.excludeWords.find(
    w => contains(line.name, w) || contains(line.variant_title, w)
  );
  if (word) return `excluded word "${word}"`;

  const sku = settings.excludeSkus.find(s => contains(line.sku, s));
  if (sku) return `excluded SKU "${sku}"`;

  return null;
}

// True when a line was sold from the store's own location and the pair was
// really there. Shopify takes a sold pair off "available" at once, so 0 or
// more means it was in stock and below 0 means it was sold without one. A
// line the store already shipped from there stays its own, also when a later
// order takes the location below 0.
export function storeShipsItself({ line, assigned, available, ownLocation }) {
  if (!ownLocation || assigned !== ownLocation) return false;
  if (line?.fulfillment_status === "fulfilled") return true;
  return available != null && available >= 0;
}

// Sold on our own stock: Shopify gave the line to our location and the pair
// was on it (0 or more left, see storeShipsItself). Below 0, or no stock
// level there at all, means our location only caught an order nobody had.
export function soldOnOurStock({ assigned, available, ourLocation }) {
  return Boolean(ourLocation) && assigned === ourLocation && available != null && available >= 0;
}

// Days a 48 hour promise does not count, besides Saturday and Sunday.
const HOLIDAYS = new Set(["12-25", "01-01"]);

const DAY = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Amsterdam",
  weekday: "short",
  month: "2-digit",
  day: "2-digit",
});

function dayOff(date) {
  const { weekday, month, day } = Object.fromEntries(
    DAY.formatToParts(date).map(p => [p.type, p.value])
  );

  return ["Sat", "Sun"].includes(weekday) || HOLIDAYS.has(`${month}-${day}`);
}

// 48 hours on working days, Amsterdam time: sold Friday 14:00 ships by
// Tuesday 14:00; sold in the weekend counts from Monday 00:00.
export function promisedShipBy(soldAt, hours = 48) {
  const start = Date.parse(soldAt ?? "");
  if (!Number.isFinite(start)) return null;

  const MINUTE = 60000;
  let at = start;
  let left = hours * 60;

  while (left > 0) {
    if (!dayOff(new Date(at))) left -= 1;
    at += MINUTE;
  }

  return new Date(at).toISOString();
}

const COD_GATEWAYS = ["pagamento alla consegna", "cash on delivery"];

// "Paid", "Cash On Delivery", or null when the order is skipped.
export function orderPaymentStatus(settings, order) {
  const tags = String(order.tags ?? "");
  if (settings.excludeOrderTags.some(tag => tags.includes(tag))) return null;

  const cod = (order.payment_gateway_names || []).some(name =>
    COD_GATEWAYS.includes(String(name).toLowerCase())
  );

  if (cod && order.financial_status !== "paid") return "Cash On Delivery";
  if (settings.paidOnly && order.financial_status !== "paid") return null;
  return "Paid";
}

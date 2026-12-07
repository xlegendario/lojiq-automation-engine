/*
 * Shopify tokens that expire (07-12-2026).
 *
 * Custom apps created on or after 01-12-2026 get no lasting Admin API token
 * any more: an access token lives one hour, and comes with a refresh token
 * (90 days) that buys the next pair. Every service reads the token from
 * Merchants "Shopify Token", so this job keeps that field fresh and nothing
 * else has to change.
 *
 * A store takes part once Merchants has its app's "Shopify Client ID" and
 * "Shopify Client Secret" (each store has its own app). Then, per store:
 *
 *   refresh token present  refresh when the token has less than
 *                          REFRESH_BEFORE_MS left (or no known expiry)
 *   only a lasting token   swap it for an expiring pair (Shopify's
 *                          migration exchange; the old token stops working
 *                          for the Admin API, which it already did)
 *   neither                nothing to do: install the app first
 *
 * Stores without a Client ID - the thirteen on older apps - are never
 * touched; their lasting tokens keep working.
 *
 * The token is refreshed while it still has most of its hour, so whatever a
 * service reads from Merchants stays valid for at least ~45 minutes even if
 * a run is long. A refresh token stays usable until the newer one is used,
 * so a write to Airtable that fails costs nothing: the next run refreshes
 * from the old one again.
 *
 * Manual run: POST /jobs/shopify-tokens/run[?only=recXXX][&dryRun=1]
 */

import { config } from "../config.js";
import { listRecords, updateRecord } from "../services/airtable.js";
import { fetchJson } from "../utils/http.js";

export const FIELDS = {
  url: "Shopify Store URL",
  token: "Shopify Token",
  clientId: "Shopify Client ID",
  clientSecret: "Shopify Client Secret",
  refreshToken: "Shopify Refresh Token",
  expiresAt: "Shopify Token Expires At",
  storeName: "Store Name",
};

const REFRESH_BEFORE_MS = 50 * 60 * 1000;

let running = false;

export function shopDomain(value) {
  return String(value || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

/* What this store needs now: "fresh", "refresh", "migrate" or "install". */
export function nextStep(fields, now = Date.now()) {
  if (String(fields[FIELDS.refreshToken] || "").trim()) {
    const expires = Date.parse(fields[FIELDS.expiresAt] || "");
    if (String(fields[FIELDS.token] || "").trim() && Number.isFinite(expires) && expires - now > REFRESH_BEFORE_MS) {
      return "fresh";
    }
    return "refresh";
  }
  return String(fields[FIELDS.token] || "").trim() ? "migrate" : "install";
}

async function requestToken(domain, params) {
  return fetchJson(`https://${domain}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(params).toString(),
  });
}

export function tokenFields(body, now = Date.now()) {
  if (!body?.access_token || !body?.refresh_token) {
    throw new Error("Shopify answered without access_token/refresh_token");
  }
  return {
    [FIELDS.token]: body.access_token,
    [FIELDS.refreshToken]: body.refresh_token,
    [FIELDS.expiresAt]: new Date(now + Number(body.expires_in || 3600) * 1000).toISOString(),
  };
}

async function handleStore(record, { dryRun }) {
  const fields = record.fields || {};
  const name = fields[FIELDS.storeName] || record.id;
  const domain = shopDomain(fields[FIELDS.url]);
  const step = nextStep(fields);

  if (step === "fresh" || step === "install") return { store: name, step };
  if (dryRun) return { store: name, step, dryRun: true };

  const base = {
    client_id: String(fields[FIELDS.clientId]).trim(),
    client_secret: String(fields[FIELDS.clientSecret]).trim(),
  };

  const params =
    step === "refresh"
      ? { ...base, grant_type: "refresh_token", refresh_token: String(fields[FIELDS.refreshToken]).trim() }
      : {
          ...base,
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: String(fields[FIELDS.token]).trim(),
          subject_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
          requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
          expiring: "1",
        };

  try {
    const body = await requestToken(domain, params);
    const update = tokenFields(body);
    await updateRecord(config.mainBaseId, config.merchantsTableId, record.id, update);
    return { store: name, step, ok: true, expiresAt: update[FIELDS.expiresAt] };
  } catch (error) {
    /*
      401 on a refresh: the refresh token is dead (90 days unused, or
      replaced). 400 on a migration: the lasting token is gone (app
      uninstalled). Either way only a new install helps.
    */
    const reinstall = (step === "refresh" && error.status === 401) || (step === "migrate" && error.status === 400);
    console.error(`[shopify-tokens] ${name}: ${step} failed`, error.status, JSON.stringify(error.body || error.message));
    return {
      store: name,
      step,
      ok: false,
      status: error.status || null,
      error: typeof error.body === "object" ? error.body?.error || error.message : error.message,
      reinstall,
    };
  }
}

export async function runShopifyTokenRefresh({ source = "manual", only = "", dryRun = false } = {}) {
  if (running) return { source, skipped: true, reason: "already running" };
  running = true;
  const startedAt = new Date().toISOString();

  try {
    const formula = only
      ? `RECORD_ID() = '${String(only).replace(/'/g, "")}'`
      : `AND({${FIELDS.clientId}} != '', {${FIELDS.clientSecret}} != '', {${FIELDS.url}} != '')`;

    let records;
    try {
      records = await listRecords(config.mainBaseId, config.merchantsTableId, {
        formula,
        fields: Object.values(FIELDS),
      });
    } catch (error) {
      // The Merchants fields are not there yet: nothing to refresh, not an error.
      if (error.status === 422 && /UNKNOWN_FIELD_NAME|INVALID_FILTER_BY_FORMULA/.test(JSON.stringify(error.body || ""))) {
        return { source, skipped: true, reason: `Merchants fields missing: ${Object.values(FIELDS).slice(2, 6).join(", ")}` };
      }
      throw error;
    }

    const results = [];
    for (const record of records) {
      if (!String(record.fields?.[FIELDS.clientId] || "").trim() || !String(record.fields?.[FIELDS.clientSecret] || "").trim()) {
        results.push({ store: record.fields?.[FIELDS.storeName] || record.id, step: "no app credentials" });
        continue;
      }
      results.push(await handleStore(record, { dryRun }));
    }

    const failed = results.filter(r => r.ok === false);
    return {
      source,
      startedAt,
      finishedAt: new Date().toISOString(),
      stores: results.length,
      refreshed: results.filter(r => r.ok).length,
      failed: failed.length,
      // Quiet when nothing happened, so the log is not a wall of "fresh".
      results: results.filter(r => r.step !== "fresh"),
    };
  } finally {
    running = false;
  }
}

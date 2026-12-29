import { DEFAULT_HAE_RELAY_URL, normalizeRelayUrl } from "./healthAutoExportSync.ts";

/**
 * Health Auto Export deep links (https://help.healthyapps.dev/en/health-auto-export/automations/deep-link).
 * Opening one creates a REST API automation in Health Auto Export with these settings filled in.
 * The link carries the user's sync code, so it is built only when the user taps a setup button and is
 * never written into the page markup, logs, or beta session capture.
 */
export type HaeSetupKind = "metrics" | "workouts";

export const HAE_DEEP_LINK_BASE = "com.HealthExport://automation";

export const HAE_SETUP_NAMES: Record<HaeSetupKind, string> = {
  metrics: "Fitness AI Health Metrics",
  workouts: "Fitness AI Workouts"
};

/**
 * Exact Health Auto Export metric names (Supported Data and Metrics) for the readings Fitness AI uses:
 * weight, body fat, lean mass, sleep, HRV, and resting heart rate.
 */
export const HAE_SETUP_METRICS = [
  "Weight & Body Mass",
  "Body Fat Percentage",
  "Lean Body Mass",
  "Sleep Analysis",
  "Heart Rate Variability",
  "Resting Heart Rate"
] as const;

/** Percent-encodes a value; spaces become %20 (never +). */
function enc(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Builds the /sync endpoint the automation posts to. */
export function haeSyncEndpoint(relayUrl: string | null | undefined): string {
  let base = DEFAULT_HAE_RELAY_URL;
  try {
    base = normalizeRelayUrl(relayUrl || DEFAULT_HAE_RELAY_URL);
  } catch {
    base = DEFAULT_HAE_RELAY_URL;
  }
  return base + "/sync";
}

/**
 * Builds a one-tap setup link. Uploads are kept small (only the metrics Fitness AI uses, daily
 * summaries, no workout routes or per-minute workout metrics) so they stay under the sync
 * service's 10 MB per-upload limit. Parameter order follows the docs: datatype before its
 * data-specific options, and format before aggregatedata.
 */
export function buildHaeSetupLink(kind: HaeSetupKind, token: string, relayUrl?: string | null): string {
  const clean = token.trim();
  if (!clean) throw new Error("A sync code is required to build the setup link.");
  const params: Array<[string, string]> = [
    ["url", enc(haeSyncEndpoint(relayUrl))],
    ["name", enc(HAE_SETUP_NAMES[kind])],
    // Alternating key/value pairs; the space in "Bearer <code>" is %20.
    ["headers", "Authorization,Bearer%20" + enc(clean)],
    ["enabled", "true"],
    ["datatype", kind === "metrics" ? "healthMetrics" : "workouts"],
    ["format", "json"],
    ["exportversion", "v2"],
    // Default range: the previous day plus today so far.
    ["period", "none"]
  ];
  if (kind === "metrics") {
    params.push(
      ["metrics", HAE_SETUP_METRICS.map(enc).join(",")],
      ["aggregatedata", "true"],
      ["interval", "days"],
      // Summarized sleep carries totalSleep/asleep, which the importer reads.
      ["aggregatesleep", "true"]
    );
  } else {
    params.push(["includeroutes", "false"], ["includeworkoutmetadata", "false"]);
  }
  params.push(
    ["syncinterval", "hours"],
    ["syncquantity", "1"],
    ["notifyonupdate", "false"],
    ["notifywhenrun", "false"]
  );
  return HAE_DEEP_LINK_BASE + "?" + params.map(([k, v]) => k + "=" + v).join("&");
}

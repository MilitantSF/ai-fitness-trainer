import { DEFAULT_HAE_RELAY_URL } from "../data/healthAutoExportSync.ts";
import type { FitnessDb } from "../db/client.ts";
import type { IntegrationSettings } from "../data/settingsStore.ts";
import { escapeHtml } from "./state.ts";

export const HAE_APP_STORE_URL = "https://apps.apple.com/us/app/health-auto-export-json-csv/id1115567069";
const SETUP_LINK_USED_KEY = "fitness-ai-hae-setup-link-used";

export interface HealthRelayUiState {
  busy: string | null;
  draftUrl: string | null;
}
const uiStates = new WeakMap<FitnessDb, HealthRelayUiState>();

export function healthRelayUiState(db: FitnessDb): HealthRelayUiState {
  let state = uiStates.get(db);
  if (!state) {
    state = { busy: null, draftUrl: null };
    uiStates.set(db, state);
  }
  return state;
}

/** Remembers that a one-tap setup link was opened on this phone, so the "remove the old automation" note only shows then. */
export function markSetupLinkUsed(): void {
  try {
    localStorage.setItem(SETUP_LINK_USED_KEY, "1");
  } catch {
    // Storage may be unavailable; the note is optional.
  }
}

export function setupLinkWasUsed(): boolean {
  try {
    return localStorage.getItem(SETUP_LINK_USED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Readable local date and time for sync status rows. */
export function formatLocalDateTime(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * True once the sync service has actually received health data for this phone's sync code.
 * A saved code, a passed connection test, or "Up to date" with nothing uploaded is not enough.
 * Once data has arrived, hae_last_synced_at stays set, so a later temporary failure keeps "Connected".
 */
export function appleHealthHasReceivedData(integrations: IntegrationSettings): boolean {
  if (integrations.hae_last_synced_at) return true;
  const status = (integrations.hae_last_sync_status ?? "").trim();
  if (/^Synced\b/i.test(status)) return true;
  // Older builds stored these after a test or sync that saw uploaded data.
  if (/^(Connected\. Your Apple Health data is ready|Relay connected\. Health data is available)/i.test(status)) return true;
  return false;
}

/** Apple Health counts as connected only after health data has arrived for the saved sync code. */
export function isAppleHealthSyncVerified(integrations: IntegrationSettings, hasToken: boolean): boolean {
  if (!hasToken) return false;
  return appleHealthHasReceivedData(integrations);
}

export type AppleHealthConnectionState = "connected" | "waiting" | "none";

export function appleHealthConnectionState(integrations: IntegrationSettings, hasToken: boolean): AppleHealthConnectionState {
  if (isAppleHealthSyncVerified(integrations, hasToken)) return "connected";
  if (hasToken) return "waiting";
  return "none";
}

/** Plain-language version of a stored sync status line. */
export function friendlySyncStatus(status: string): string {
  return status
    .replace(/^Relay connected\. Health data is available to sync\.$/i, "Connected. Your Apple Health data is ready to sync.")
    .replace(
      /^Relay connected\. Waiting for the first export from Health Auto Export\.$/i,
      "Waiting for data. Nothing has arrived from Health Auto Export yet."
    )
    .replace(
      /^Connected\. Waiting for the first upload from Health Auto Export\.(.*)$/i,
      "Waiting for data. Nothing has arrived from Health Auto Export yet.$1"
    )
    .replace(/^Connection test failed: /i, "Connection test failed: ")
    .replace(/\brelay\b/gi, "sync service")
    .replace(/\bRelay\b/g, "Sync service");
}

export function renderHealthRelayStatus(db: FitnessDb, integrations: IntegrationSettings): string {
  const ui = healthRelayUiState(db);
  if (ui.busy) return escapeHtml(ui.busy);
  const last = integrations.hae_last_checked_at || integrations.hae_last_synced_at;
  const status =
    integrations.hae_last_sync_status ||
    (integrations.hae_relay_url ? "Ready to sync" : "Automatic sync is not set up.");
  const friendly = friendlySyncStatus(status);
  return last
    ? "Last check: " + escapeHtml(formatLocalDateTime(last)) + " · " + escapeHtml(friendly)
    : escapeHtml(friendly);
}

function copyRow(label: string, value: string, id: string): string {
  return '<div class="copy-row">' +
    '<span class="copy-label">' + escapeHtml(label) + "</span>" +
    '<code id="' + id + '" data-copy-value>' + escapeHtml(value) + "</code>" +
    '<button type="button" class="btn small" data-action="copy-text" data-copy-target="' + id + '">Copy</button>' +
    "</div>";
}

/**
 * Guided Apple Health setup for Health Auto Export, written for someone with no developer
 * background. Used by Settings → Integrations and by Onboarding step 4.
 *
 * The one-tap setup links contain the sync code, so they are never rendered into the markup.
 * The handlers build a link only at the moment the user taps its button.
 */
export function renderHealthRelaySettings(
  db: FitnessDb,
  integrations: IntegrationSettings,
  hasToken: boolean,
  options: { idPrefix?: string; openGuide?: boolean } = {}
): string {
  const ui = healthRelayUiState(db);
  const prefix = options.idPrefix ?? "hae";
  const savedUrl = integrations.hae_relay_url || DEFAULT_HAE_RELAY_URL;
  const configured = Boolean(hasToken);
  const disabled = ui.busy ? "disabled" : "";
  const exportUrl = savedUrl + "/sync";
  const state = appleHealthConnectionState(integrations, configured);

  const manualForm =
    '<label for="' + prefix + '-relay-token">Sync Code</label>' +
    '<input id="' + prefix + '-relay-token" type="password" name="hae_relay_token"' +
    ' placeholder="' + (hasToken ? "Sync code (saved)" : "Paste your sync code") + '"' +
    ' autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="new-password" ' + disabled + " />" +
    '<div class="btn-row"><button type="submit" class="btn small" ' + disabled + ">Save &amp; Test</button></div>";

  const codeBlock = configured
    ? '<div class="hae-sync-code" data-hae-sync-code>' +
      '<div class="copy-row">' +
      '<span class="copy-label">Header value</span>' +
      '<code id="' + prefix + '-sync-code" data-hae-sync-code-display aria-label="Sync code hidden">••••••••••••</code>' +
      '<button type="button" class="btn small" data-action="hae-sync-code-toggle" aria-pressed="false" ' + disabled + ">Show</button>" +
      '<button type="button" class="btn small" data-action="hae-sync-code-copy" ' + disabled + ">Copy</button>" +
      "</div>" +
      '<p class="widget-hint">Only needed for manual setup. <strong>Copy</strong> copies <code>Bearer</code> followed by your code.</p>' +
      "</div>"
    : '<div class="hae-sync-code" data-hae-sync-code>' +
      '<p class="widget-hint">Fitness AI creates your private sync code automatically when you tap a setup button.</p>' +
      "</div>";

  const statusLine =
    state === "connected"
      ? '<p class="inline-ok" data-hae-setup-state="connected">Connected. Your Apple Health data is arriving.</p>'
      : state === "waiting"
        ? '<p class="widget-hint" data-hae-setup-state="waiting"><strong>Waiting for data.</strong> After you finish in Health Auto Export and tap <strong>Run Now</strong> there, come back here. It can take about a minute.</p>'
        : "";

  const oldAutomationNote = setupLinkWasUsed()
    ? '<p class="widget-hint" data-hae-old-automation-note>If you set up a Health Metrics or Workouts automation by hand before, delete that older one in Health Auto Export so the same data isn\'t sent twice.</p>'
    : "";

  const manualValue = configured
    ? '<div class="copy-row"><span class="copy-label">Value</span><code data-hae-sync-code-display aria-label="Sync code hidden">••••••••••••</code><button type="button" class="btn small" data-action="hae-sync-code-copy" ' + disabled + ">Copy</button></div>"
    : '<p class="widget-hint">Create your sync code first (step 1 of manual setup).</p>';

  return '<section class="hae-relay" aria-labelledby="' + prefix + '-relay-title">' +
    '<h3 id="' + prefix + '-relay-title">Automatic Apple Health Sync</h3>' +
    "<p>Health Auto Export on your iPhone sends your Apple Health data to Fitness AI. Automatic sending needs Health Auto Export Premium, which is free to try for the first 7 days.</p>" +
    '<ol class="hae-steps" data-hae-quick-steps>' +
    "<li><strong>Install Health Auto Export.</strong> Get <a href=\"" + HAE_APP_STORE_URL + "\" target=\"_blank\" rel=\"noopener noreferrer\">Health Auto Export – JSON+CSV</a> from the App Store and open it. When it asks, allow access to Apple Health and turn on every category.</li>" +
    "<li><strong>Tap each setup button.</strong> Each one opens Health Auto Export with the settings filled in. Review them, make sure <em>Enabled</em> is on, tap <em>Save</em>, then tap <em>Run Now</em>." +
    '<div class="btn-row hae-setup-buttons" style="margin-top:8px">' +
    '<button type="button" class="btn primary" data-action="hae-setup-link" data-hae-setup="metrics" ' + disabled + ">Set up Health Metrics</button>" +
    '<button type="button" class="btn primary" data-action="hae-setup-link" data-hae-setup="workouts" ' + disabled + ">Set up Workouts</button>" +
    "</div>" +
    '<p class="widget-hint" data-hae-setup-hint hidden></p>' +
    oldAutomationNote +
    "</li>" +
    "<li><strong>Come back to Fitness AI.</strong> Fitness AI checks for your data when you return. If it still says waiting, tap <strong>Check for data</strong>.</li>" +
    "</ol>" +
    statusLine +
    '<form data-form="hae-relay" autocomplete="off">' +
    (configured
      ? '<div class="btn-row">' +
        '<button type="button" class="btn small primary" data-action="hae-relay-sync" ' + disabled + ">Check for data</button>" +
        '<button type="button" class="btn small danger" data-action="hae-relay-clear" ' + disabled + ">Disconnect</button>" +
        "</div>"
      : "") +
    '<details class="fold hae-manual-setup" data-persist-open="' + prefix + '-manual-setup" data-hae-manual-setup>' +
    "<summary>Set up manually</summary>" +
    '<ol class="hae-steps">' +
    "<li>" + (configured ? "Your sync code is saved." : "Tap <strong>Create my sync code</strong>.") +
    (configured ? "" : '<div class="btn-row"><button type="button" class="btn small" data-action="hae-create-sync-code" ' + disabled + ">Create my sync code</button></div>") +
    "</li>" +
    "<li>In Health Auto Export, open <em>Export → Automated</em> and tap <em>New Automation</em>. Enter a name, choose <em>REST API</em> and <em>JSON</em>, then tap <em>Continue</em>.</li>" +
    "<li>Paste this URL:" + copyRow("URL", exportUrl, prefix + "-copy-url-1") +
    "Under <em>HTTP Headers</em>, set Key to <code>Authorization</code> and paste your header value as the Value:" +
    manualValue +
    "</li>" +
    "<li><strong>Health Metrics automation.</strong> Data Type: <em>Health Metrics</em>. Under <em>Select Health Metrics</em>, choose only Weight &amp; Body Mass, Body Fat Percentage, Lean Body Mass, Sleep Analysis, Heart Rate Variability, and Resting Heart Rate. Export Version: <em>Version 2</em>. Date Range: <em>Default</em>. Turn <em>Summarize Data</em> on and set Time Grouping to <em>Days</em>.</li>" +
    "<li><strong>Workouts automation.</strong> Add a second automation the same way, with Data Type <em>Workouts</em>. Turn <em>Include Route Data</em> off and <em>Include Workout Metrics</em> off. URL:" +
    copyRow("URL", exportUrl, prefix + "-copy-url-2") +
    "</li>" +
    "<li>Set Sync Frequency to every 1 hour, turn on <em>Enabled</em>, tap <em>Save</em>, then tap <em>Run Now</em>.</li>" +
    "</ol>" +
    codeBlock +
    '<details class="fold hae-manual-code" data-persist-open="' + prefix + '-manual-code" data-hae-manual-code>' +
    "<summary>I already have a sync code</summary>" +
    manualForm +
    "</details>" +
    "</details>" +
    '<p class="widget-hint">If Health Auto Export shows an error 413 or says the upload is too large, the automation is sending too much. Use the setup buttons above, or in the manual automation select only the metrics listed, turn Summarize Data on with Time Grouping Days, and turn route data off.</p>' +
    '<details class="fold hae-advanced" data-persist-open="' + prefix + '-advanced" data-hae-advanced>' +
    "<summary>Advanced</summary>" +
    '<label for="' + prefix + '-relay-url">Sync Service URL</label>' +
    '<input id="' + prefix + '-relay-url" type="url" name="hae_relay_url" value="' + escapeHtml(ui.draftUrl ?? savedUrl) + '"' +
    ' inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off" ' + disabled + " />" +
    '<p class="widget-hint">Leave this as it is unless you were told to change it.</p>' +
    "</details>" +
    "</form>" +
    '<p class="hae-relay-status" data-hae-relay-status role="status" aria-live="polite">' + renderHealthRelayStatus(db, integrations) + "</p>" +
    "</section>";
}

import { DEFAULT_HAE_RELAY_URL } from "../data/healthAutoExportSync.ts";
import type { FitnessDb } from "../db/client.ts";
import type { IntegrationSettings } from "../data/settingsStore.ts";
import { escapeHtml } from "./state.ts";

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

/** Readable local date and time for sync status rows. */
export function formatLocalDateTime(value: string | null | undefined): string {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Apple Health counts as connected only after a saved token has passed a real test or sync.
 * A saved token alone is not enough.
 */
export function isAppleHealthSyncVerified(integrations: IntegrationSettings, hasToken: boolean): boolean {
  if (!hasToken) return false;
  const status = (integrations.hae_last_sync_status ?? "").trim();
  if (!status) return false;
  return /^(Connected|Synced|Up to date)/i.test(status);
}

/** Plain-language version of a stored sync status line. */
export function friendlySyncStatus(status: string): string {
  return status
    .replace(/^Relay connected\. Health data is available to sync\.$/i, "Connected. Your Apple Health data is ready to sync.")
    .replace(/^Relay connected\. Waiting for the first export from Health Auto Export\.$/i, "Connected. Waiting for the first upload from Health Auto Export.")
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
    ? `Last check: ${escapeHtml(formatLocalDateTime(last))} · ${escapeHtml(friendly)}`
    : escapeHtml(friendly);
}

function copyRow(label: string, value: string, id: string): string {
  return `
          <div class="copy-row">
            <span class="copy-label">${escapeHtml(label)}</span>
            <code id="${id}" data-copy-value>${escapeHtml(value)}</code>
            <button type="button" class="btn small" data-action="copy-text" data-copy-target="${id}">Copy</button>
          </div>`;
}

/**
 * Guided Apple Health setup for Health Auto Export, written for someone with no developer
 * background. Used by Settings → Integrations and by Onboarding step 4.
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
  const exportUrl = `${savedUrl}/sync`;

  return `
    <section class="hae-relay" aria-labelledby="${prefix}-relay-title">
      <h3 id="${prefix}-relay-title">Automatic Apple Health Sync</h3>
      <p>The free Health Auto Export app on your iPhone sends your Apple Health data to Fitness AI. Once it is set up, Fitness AI checks for new data whenever you open or return to the app.</p>
      <details class="hae-guide" data-hae-relay-help${options.openGuide ? " open" : ""}>
        <summary>Step-by-step setup</summary>
        <ol class="hae-steps">
          <li>
            <strong>Download Health Auto Export.</strong> On your iPhone, install <em>Health Auto Export – JSON+CSV</em> from the App Store and open it. When it asks, allow access to Apple Health and turn on every category it requests.
          </li>
          <li>
            <strong>Create Automation 1 — Health Metrics.</strong> In Health Auto Export, open the <em>Automations</em> tab, tap <em>New Automation</em> (or +), and choose <em>REST API</em>.
            <ul>
              <li>Name it <em>Health Metrics</em>.</li>
              <li>Data Type: <em>Health Metrics</em>. Select weight, body fat percentage, sleep, heart rate variability (HRV), resting heart rate, and steps.</li>
              <li>Paste this URL into the automation's URL field:${copyRow("URL", exportUrl, `${prefix}-copy-url-1`)}</li>
              <li>Add a header with Name <code>Authorization</code> and Value <code>Bearer </code> followed by your personal sync token (type the word Bearer, a space, then the token).</li>
              <li>Copy the header name:${copyRow("Header name", "Authorization", `${prefix}-copy-header-name`)}</li>
              <li>Export Format: <em>JSON</em>. Date Range: <em>Default</em>. Grouping / Summarize: <em>Days</em> (daily).</li>
              <li>Turn the automation on and save it.</li>
            </ul>
          </li>
          <li>
            <strong>Create Automation 2 — Workouts.</strong> Add a second, separate <em>REST API</em> automation.
            <ul>
              <li>Name it <em>Workouts</em> and set Data Type to <em>Workouts</em>.</li>
              <li>Use the same URL and the same <code>Authorization</code> header as Automation 1.</li>
              <li>URL:${copyRow("URL", exportUrl, `${prefix}-copy-url-2`)}</li>
              <li>Export Format: <em>JSON</em>. Turn it on and save it.</li>
            </ul>
          </li>
          <li>
            <strong>Connect Fitness AI.</strong> Come back here, paste your personal sync token in the box below, and tap <strong>Save &amp; Test</strong>. In Health Auto Export, open each automation and tap <em>Manual Export</em> / <em>Run</em> once. The first uploads can take about a minute to appear; then tap <strong>Sync Now</strong>.
          </li>
        </ol>
        <p class="widget-hint">Keep Background App Refresh on for Health Auto Export so uploads continue automatically.</p>
      </details>
      <form data-form="hae-relay" autocomplete="off">
        <label for="${prefix}-relay-token">Personal Sync Token</label>
        <input id="${prefix}-relay-token" type="password" name="hae_relay_token"
          placeholder="${hasToken ? "Sync token (saved)" : "Paste your personal sync token"}"
          autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="new-password" ${disabled} />
        <div class="btn-row">
          <button type="submit" class="btn small primary" ${disabled}>Save &amp; Test</button>
          <button type="button" class="btn small" data-action="hae-relay-sync" ${configured && !ui.busy ? "" : "disabled"}>Sync Now</button>
          ${configured ? `<button type="button" class="btn small danger" data-action="hae-relay-clear" ${disabled}>Disconnect</button>` : ""}
        </div>
        <details class="fold hae-advanced" data-hae-advanced>
          <summary>Advanced</summary>
          <label for="${prefix}-relay-url">Sync Service URL</label>
          <input id="${prefix}-relay-url" type="url" name="hae_relay_url" value="${escapeHtml(ui.draftUrl ?? savedUrl)}"
            inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off" ${disabled} />
          <p class="widget-hint">Leave this as it is unless you were told to change it.</p>
        </details>
      </form>
      <p class="hae-relay-status" data-hae-relay-status role="status" aria-live="polite">${renderHealthRelayStatus(db, integrations)}</p>
    </section>
  `;
}

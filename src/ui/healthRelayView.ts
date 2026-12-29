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

function displayTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function renderHealthRelayStatus(db: FitnessDb, integrations: IntegrationSettings): string {
  const ui = healthRelayUiState(db);
  if (ui.busy) return escapeHtml(ui.busy);
  const last = integrations.hae_last_checked_at || integrations.hae_last_synced_at;
  const status = integrations.hae_last_sync_status || (integrations.hae_relay_url ? "Ready to sync" : "Automatic sync is not set up.");
  return last
    ? `Last check: ${escapeHtml(displayTime(last))} · ${escapeHtml(status)}`
    : escapeHtml(status);
}

export function renderHealthRelaySettings(db: FitnessDb, integrations: IntegrationSettings, hasToken: boolean): string {
  const ui = healthRelayUiState(db);
  const savedUrl = integrations.hae_relay_url || DEFAULT_HAE_RELAY_URL;
  const configured = Boolean(integrations.hae_relay_url || hasToken);
  const connected = hasToken;
  const disabled = ui.busy ? "disabled" : "";
  const exportUrl = savedUrl
    ? `${savedUrl}/sync`
    : "https://fitness-ai-health-relay.<subdomain>.workers.dev/sync";

  return `
    <section class="hae-relay" aria-labelledby="hae-relay-title">
      <h3 id="hae-relay-title">Automatic Sync Relay</h3>
      <p>Health Auto Export sends your data to your private relay. Fitness AI checks for updates when you open or return to the app.</p>
      <form data-form="hae-relay" autocomplete="off">
        <label for="hae-relay-url">Relay URL</label>
        <input id="hae-relay-url" type="url" name="hae_relay_url" value="${escapeHtml(ui.draftUrl ?? savedUrl)}"
          placeholder="https://fitness-ai-health-relay.&lt;subdomain&gt;.workers.dev"
          inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="off" required ${disabled} />
        <label for="hae-relay-token">Sync Token</label>
        <input id="hae-relay-token" type="password" name="hae_relay_token"
          placeholder="${hasToken ? "Sync token (saved)" : "Paste your relay sync token"}"
          autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="new-password" ${disabled} />
        <div class="btn-row">
          <button type="submit" class="btn small primary" ${disabled}>Save &amp; Test</button>
          <button type="button" class="btn small" data-action="hae-relay-sync" ${connected && !ui.busy ? "" : "disabled"}>Sync Now</button>
          ${configured ? `<button type="button" class="btn small danger" data-action="hae-relay-clear" ${disabled}>Clear</button>` : ""}
        </div>
      </form>
      <p class="hae-relay-status" data-hae-relay-status role="status" aria-live="polite">${renderHealthRelayStatus(db, integrations)}</p>
      <details data-hae-relay-help>
        <summary>iPhone Health Auto Export setup</summary>
        <p>In Health Auto Export, open Export → Automated → New Automation and choose REST API.</p>
        <dl class="hae-relay-setup">
          <dt>URL</dt><dd><code>${escapeHtml(exportUrl)}</code></dd>
          <dt>Method</dt><dd><code>POST</code></dd>
          <dt>Format</dt><dd><code>JSON</code></dd>
          <dt>Header</dt><dd><code>Authorization: Bearer &lt;your-token&gt;</code></dd>
        </dl>
        <p>Enter <code>Authorization</code> as the HTTP Header key and <code>Bearer &lt;your-token&gt;</code> as its value. Use Export Version 2.</p>
        <p>Create one automation for Health Metrics (weight, body fat, sleep, HRV, resting heart rate, and steps) and a separate one for Workouts, using the same URL and header. Use the Default date range and hourly or daily grouping for metrics.</p>
        <p>Enable and save each automation, then tap Run Now. Enable Background App Refresh for Health Auto Export.</p>
        <p><a href="https://github.com/MilitantSF/ai-fitness-trainer/blob/main/cloudflare-worker/README.md" target="_blank" rel="noopener noreferrer">Relay deployment instructions</a></p>
      </details>
    </section>
  `;
}

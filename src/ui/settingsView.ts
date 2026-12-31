import { listBetaBundles, loadBetaAutoExportSettings } from "../beta/snapshots.ts";
import { listBackupSnapshots } from "../backup/backup.ts";
import { listDebugLogs } from "../debug-log/logger.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { getActivePrimaryGoal, listActiveEquipment } from "../onboarding/service.ts";
import {
  ADDITIONAL_GOAL_LABELS,
  AESTHETIC_PRESET_LABELS,
  COVERAGE_GROUP_LABELS,
  GOAL_LABELS,
  normalizeGoalRecord
} from "../onboarding/goals.ts";
import { listSecretNames } from "../secrets/store.ts";
import { DEFAULT_OURA_CLIENT_ID } from "../data/oura.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import { getDataQualityStatus } from "../data/trends.ts";
import { getLatestHumeEntry } from "../data/hume.ts";
import { renderHumeSummaryMetrics } from "./humeView.ts";
import { appleHealthConnectionState, formatLocalDateTime, renderHealthRelaySettings } from "./healthRelayView.ts";
import { renderXaiApiKeyGuide } from "./xaiKeyGuide.ts";
import { overflowMenu, statusChip } from "./components.ts";
import { icon, iconBadge, type IconName } from "./icons.ts";
import { escapeHtml, type AppState, type SettingsSubmenu } from "./state.ts";
import { formatHeightFeetInches, renderSplitFields, renderWeekLockNote } from "./profileForm.ts";
import { isWeekLocked, pendingScheduleChange } from "../plans/schedule.ts";
import { getSplitDefinition } from "../plans/splits.ts";
import { renderInjuriesView } from "./injuriesView.ts";
import { listInjuries } from "../injuries/injuries.ts";
import { renderParametersView } from "./parametersView.ts";
import { renderAddEquipmentForm, renderEquipmentList } from "./equipmentPresetControls.ts";

/**
 * Oura App ID field. When the shared public App ID is baked in, the field is tucked under
 * Advanced; otherwise the user enters the App ID they were given.
 */
export function renderOuraClientIdField(savedClientId: string): string {
  const value = savedClientId || DEFAULT_OURA_CLIENT_ID;
  const field = `
        <label class="field-block">Oura App ID
          <input type="text" name="oura_client_id" value="${escapeHtml(value)}" placeholder="Paste your Oura App ID" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" />
        </label>`;
  if (!DEFAULT_OURA_CLIENT_ID) return field;
  return `
        <details class="fold" data-oura-advanced>
          <summary>Advanced</summary>${field}
        </details>`;
}

interface SettingsMenuEntry {
  id: Exclude<SettingsSubmenu, "menu">;
  icon: IconName;
  title: string;
  subtitle: string;
  badge: string;
}

/** P36: one connected / not connected chip per data source. */
function appleHealthChip(state: "connected" | "waiting" | "none"): string {
  if (state === "waiting") return statusChip("Waiting for data", "muted", 'data-connection="apple-health"');
  return connectionChip("apple-health", state === "connected");
}

function connectionChip(source: string, connected: boolean): string {
  return statusChip(connected ? "Connected" : "Not Connected", connected ? "ok" : "muted", `data-connection="${source}"`);
}

function renderSubmenuHeader(title: string): string {
  return `
    <div class="settings-submenu-head">
      <button type="button" class="btn small settings-back" data-action="settings-back" aria-label="Back to Settings">← Settings</button>
      <h2 class="settings-submenu-title">${escapeHtml(title)}</h2>
    </div>
  `;
}

function renderSettingsMenu(entries: SettingsMenuEntry[]): string {
  return `
    <div class="card settings-menu-card">
      <h2>Settings</h2>
      <nav class="settings-menu" aria-label="Settings sections">
        ${entries
          .map(
            (e) => `
          <button type="button" class="settings-menu-row" data-action="open-settings-submenu" data-submenu="${e.id}">
            ${iconBadge(e.icon)}
            <span class="settings-menu-text">
              <span class="settings-menu-title">${escapeHtml(e.title)}</span>
              <span class="settings-menu-sub">${escapeHtml(e.subtitle)}</span>
            </span>
            <span class="settings-menu-badge">${escapeHtml(e.badge)}</span>
            ${icon("chevron", "row-chevron")}
          </button>
        `
          )
          .join("")}
      </nav>
    </div>
  `;
}


export async function renderSettingsView(state: AppState): Promise<string> {
  const [snapshots, storedSecrets, debugLogs, profiles, goal, equipment, dayStatus, integrations, dataQuality, latestHume] =
    await Promise.all([
      listBackupSnapshots(state.db),
      listSecretNames(state.db),
      listDebugLogs(state.db),
      state.db.getAll("profile"),
      getActivePrimaryGoal(state.db),
      listActiveEquipment(state.db),
      getDayBoundaryStatus(state.db),
      loadIntegrationSettings(state.db),
      getDataQualityStatus(state.db),
      getLatestHumeEntry(state.db)
    ]);

  const profile = profiles[0];
  const normalizedGoal = goal ? normalizeGoalRecord(goal) : null;
  const [weekLocked, weekChange] = await Promise.all([
    isWeekLocked(state.db, dayStatus.currentTrainingDay),
    pendingScheduleChange(state.db, dayStatus.currentTrainingDay)
  ]);
  const splitTargets = normalizedGoal?.target_muscle_groups ?? [];
  const activeSplit = getSplitDefinition(profile?.available_days_per_week, profile?.preferred_split, {
    targets: splitTargets,
    layout: profile?.weekday_layout
  });
  const dailySnapshots = snapshots.filter((s) => s.kind === "daily");
  const [betaBundles, betaAuto] = await Promise.all([listBetaBundles(state.db), loadBetaAutoExportSettings(state.db)]);
  const betaBundleRows =
    betaBundles.length === 0
      ? '<p class="muted">No saved beta reports yet.</p>'
      : '<ul class="beta-bundle-list">' +
        betaBundles
          .map((b) => {
            const label = b.trigger === "midnight" ? "Daily midnight" : b.trigger === "post_workout" ? "After workout" : "Manual";
            const counts = b.summary ?? {};
            return (
              '<li class="beta-bundle-row"><div><strong>' + escapeHtml(b.date) + '</strong> · ' + label +
              '<br><span class="muted">' + escapeHtml(b.created_at) + ' · ' + String(counts.grok_workout_captures ?? 0) + ' Grok captures · ' +
              String(counts.beta_session_events ?? 0) + ' events</span></div>' +
              '<button type="button" class="btn small" data-action="share-beta-bundle" data-bundle-id="' + escapeHtml(b.id) + '">Share / Download</button></li>'
            );
          })
          .join("") +
        "</ul>";
  const betaToggle = (which: string, label: string, on: boolean) =>
    '<label class="beta-toggle"><input type="checkbox" data-action="toggle-beta-auto" data-beta-toggle="' + which + '"' + (on ? " checked" : "") + '> <span>' + label + '</span></label>';
  const secretSet = new Set(storedSecrets);


  const snapshotLines =
    snapshots.length === 0
      ? "No snapshots yet."
      : snapshots
          .slice(0, 20)
          .map((s) => `[${s.kind}] ${s.created_at} · ${s.size_bytes} bytes`)
          .join("\n");

  const logLines =
    debugLogs.length === 0
      ? "No debug log entries."
      : debugLogs
          .slice(0, 30)
          .map(
            (l) =>
              `[${l.timestamp}] ${l.service} ${l.endpoint} status=${String(l.http_status)} latency=${String(l.latency_ms)}ms zdr=${String(l.zdr_header)} body=${l.raw_response}`
          )
          .join("\n");

  const pendingRestoreBox = state.pendingRestoreJson
    ? `
      <div class="banner warn" style="margin-top:10px">
        <strong>Confirm Restore: ${escapeHtml(state.pendingRestoreFilename ?? "backup.json")}</strong>
        <p>
          This replaces the data on this phone with the data in the backup file.
          A copy of your current data is saved on this phone first, and your saved keys stay as they are.
        </p>
        <div class="btn-row">
          <button class="btn danger" data-action="confirm-restore">Replace Data & Restore</button>
          <button class="btn" data-action="cancel-restore">Cancel</button>
        </div>
      </div>
    `
    : "";

  const equipmentListHtml = renderEquipmentList(
    equipment,
    "settings-remove-equip",
    "No equipment added yet. Add your gear below, or choose a set from Load Preset."
  );


  const metrics = await state.db.getAll("body_metrics");
  const latestWeight = [...metrics].sort(
    (a, b) => Date.parse(b.measured_at) - Date.parse(a.measured_at)
  )[0]?.weight_lb;

  // Live mode is only reached by a passing connection test, so a saved key alone is not "connected".
  const xaiConnected =
    secretSet.has("xai_api_key") && integrations.xai_last_test_at !== null && integrations.xai_last_error === null;

  const submenu: SettingsSubmenu = state.settingsSubmenu ?? "menu";

  if (submenu === "menu") {
    const days = profile?.available_days_per_week;
    const openInjuries = (await listInjuries(state.db)).filter((inj) => inj.status !== "resolved").length;
    return renderSettingsMenu([
      {
        id: "profile",
        icon: "user",
        title: "Profile & Goals",
        subtitle: "Body stats, schedule & priorities",
        badge: days ? `${days} days/week` : "Not set"
      },
      {
        id: "equipment",
        icon: "dumbbell",
        title: "Home Equipment",
        subtitle: "Your gear & presets",
        badge: `${equipment.length} item${equipment.length === 1 ? "" : "s"}`
      },
      {
        id: "injuries",
        icon: "bandage",
        title: "Injuries",
        subtitle: "Ratings, recovery & pain history",
        badge: openInjuries > 0 ? `${openInjuries} active` : "None active"
      },
      {
        id: "parameters",
        icon: "target",
        title: "Training Parameters",
        subtitle: "Limits, targets & change history",
        badge: `v${state.parametersVersion}`
      },
      {
        id: "integrations",
        icon: "link",
        title: "Integrations & Private Keys",
        subtitle: "xAI, Oura, Apple Health & Hume Pod",
        badge: secretSet.has("xai_api_key") ? "Key saved" : "No key"
      },
      {
        id: "data",
        icon: "archive",
        title: "Backup, Export & Data",
        subtitle: "Beta report, backups & reset",
        badge: ""
      }
    ]);
  }

  switch (submenu) {
    case "profile":
      return renderSubmenuHeader("Profile & Goals") + `
    <div class="card">
      <dl class="kv-grid">
        <dt>Profile</dt>
        <dd>${escapeHtml(profile?.name || "Not set")}</dd>
        <dt>Height</dt>
        <dd>${profile?.height_in ? escapeHtml(formatHeightFeetInches(profile.height_in)) : "Not set"}</dd>
        <dt>Weight</dt>
        <dd>${latestWeight ? `${latestWeight} lb` : "Not set"}</dd>
        <dt>Target Weight</dt>
        <dd data-settings-target-weight>${profile?.target_weight_lb ? `${profile.target_weight_lb} lb` : "Not set"}</dd>
        <dt>Sex</dt>
        <dd>${profile?.sex === "male" ? "Male" : profile?.sex === "female" ? "Female" : "Not set"}</dd>
        <dt>Training Days per Week</dt>
        <dd>${profile?.available_days_per_week ?? "Not set"}</dd>
        <dt>Training Split</dt>
        <dd data-active-split>${escapeHtml(activeSplit.label)}</dd>
        <dt>Training Weekdays</dt>
        <dd data-active-weekdays>${escapeHtml(activeSplit.description)}</dd>
        <dt>Training Priorities</dt>
        <dd>${
          normalizedGoal
            ? escapeHtml(
                normalizedGoal.priority_order
                  .map((g, i) => i + 1 + ". " + GOAL_LABELS[g])
                  .join(" · ")
              )
            : "Not set"
        }</dd>
        <dt>Additional Goals</dt>
        <dd>${
          normalizedGoal && normalizedGoal.additional_goals.length > 0
            ? escapeHtml(
                normalizedGoal.additional_goals.map((g) => ADDITIONAL_GOAL_LABELS[g]).join(", ")
              )
            : "None"
        }</dd>
        <dt>Physique Goal</dt>
        <dd>${
          normalizedGoal && normalizedGoal.aesthetic_preset
            ? escapeHtml(AESTHETIC_PRESET_LABELS[normalizedGoal.aesthetic_preset])
            : "None"
        }${
          goal?.target_description ? " — " + escapeHtml(goal.target_description) : ""
        }</dd>
        <dt>Target Muscle Groups</dt>
        <dd>${
          normalizedGoal && normalizedGoal.target_muscle_groups.length > 0
            ? escapeHtml(
                normalizedGoal.target_muscle_groups
                  .map((m) => COVERAGE_GROUP_LABELS[m])
                  .join(", ")
              )
            : "None"
        }</dd>
      </dl>
      <p class="muscle-helper" data-target-muscle-helper>Target Muscle Focus: each selected target muscle group is scheduled for <strong>2× per week</strong> (spaced by the rest rule, whenever recovery and injuries allow). On 3 days a week, automatic weekdays shift to make room for both sessions. No muscle group is trained hard more than 2× per week. Change targets with Edit Priorities.</p>
      <dl class="kv-grid">
                <dt>Training Day</dt>
        <dd>${escapeHtml(dayStatus.currentTrainingDay)}</dd>
      </dl>
      <form data-form="settings-target-weight" class="form-grid" style="margin-top:10px">
        <label>Target Weight (lb, optional)<input type="number" inputmode="decimal" step="0.1" min="50" max="600" name="target_weight_lb" value="${profile?.target_weight_lb ?? ""}" placeholder="Leave blank for no target" /></label>
        <div class="btn-row">
          <button type="submit" class="btn small primary">Save Target Weight</button>
          ${profile?.target_weight_lb ? '<button type="button" class="btn small" data-action="clear-target-weight">Clear Target</button>' : ""}
        </div>
      </form>
      <form data-form="settings-schedule" class="form-grid" style="margin-top:10px">
        ${renderSplitFields({
          days: profile?.available_days_per_week,
          split: profile?.preferred_split,
          layout: profile?.weekday_layout,
          targets: splitTargets
        })}
        ${renderWeekLockNote(weekChange, weekLocked)}
        <button type="submit" class="btn small primary">Save Schedule</button>
      </form>
      <div class="btn-row">
        <button class="btn small" data-action="revisit-onb" data-step="2">Edit Profile</button>
        <button class="btn small" data-action="revisit-onb" data-step="3">Edit Priorities</button>
        <button class="btn small" data-action="revisit-onb" data-step="5">Edit Equipment</button>
        <button class="btn small" data-action="revisit-onb" data-step="7">Run Calibration</button>
      </div>
    </div>
  `;
    case "equipment":
      return renderSubmenuHeader("Home Equipment") + `
    <div class="card">
      <p>Add your home gym gear by brand, item name, and model number, or load a preconfigured set from the Load Preset menu.</p>
      ${renderAddEquipmentForm(state, "settings-add-equip")}
      ${equipmentListHtml}
    </div>
  `;
    case "injuries":
      return renderSubmenuHeader("Injuries") + (await renderInjuriesView(state));
    case "parameters":
      return renderSubmenuHeader("Training Parameters") + (await renderParametersView(state));
    case "integrations":
      return renderSubmenuHeader("Integrations & Private Keys") + `
    <div class="card">
      <div class="card-head">
        <h2>xAI API Key</h2>
        <div class="notice-actions">
          ${state.grokBusy ? statusChip("Testing…", "muted", 'role="status"') : connectionChip("xai", xaiConnected)}
          ${secretSet.has("xai_api_key")
            ? overflowMenu("xai", "xAI options", [
                {
                  label: "Test Connection",
                  action: "test-xai-connection",
                  disabled: Boolean(state.grokBusy)
                }
              ])
            : ""}
        </div>
      </div>
      <p>Add your xAI API key to get AI-planned workouts. Without a verified key, Fitness AI uses Built-in workouts. Your key is stored encrypted on this phone and is never shown on screen or included in backups.</p>
      ${renderXaiApiKeyGuide()}
      ${
        integrations.xai_last_error
          ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.xai_last_error)}</div>`
          : ""
      }
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Workout Planning</dt>
        <dd data-xai-mode>${integrations.app_mode === "live" && xaiConnected ? "Live AI" : "Built-in workouts"}</dd>
        <dt>xAI Key</dt>
        <dd>${secretSet.has("xai_api_key") ? (xaiConnected ? "Saved and verified" : "Saved, not verified yet") : "Not set"}</dd>
      </dl>
      <form data-form="settings-xai-key" class="btn-row" style="margin-top:10px">
        <input type="password" name="xai_api_key" placeholder="Paste or replace xAI API key…" autocomplete="off" style="flex:1" />
        <button type="submit" class="btn small primary" ${state.grokBusy ? "disabled" : ""}>${state.grokBusy ? "Testing…" : "Save &amp; Test"}</button>
        ${
          secretSet.has("xai_api_key")
            ? '<button type="button" class="btn small danger" data-action="delete-xai-key">Remove</button>'
            : ""
        }
      </form>
      <div class="btn-row">
        ${
          integrations.app_mode === "live"
            ? '<button type="button" class="btn small" data-action="toggle-app-mode" data-next-mode="fixture">Use Built-in Workouts</button>'
            : `<button type="button" class="btn small" data-action="toggle-app-mode" data-next-mode="live" ${xaiConnected ? "" : "disabled"}>Switch to Live AI</button>`
        }
      </div>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>Oura Ring</h2>
        <div class="notice-actions">
          ${state.ouraSyncing ? statusChip("Syncing…", "muted", 'role="status"') : connectionChip("oura", integrations.oura_status === "connected")}
          ${
            secretSet.has("oura_access_token")
              ? overflowMenu("oura", "Oura Ring options", [
                  { label: "Disconnect Oura", action: "disconnect-oura", danger: true }
                ])
              : ""
          }
        </div>
      </div>
      <p>Connect your Oura Ring to sync Readiness, Sleep, and HRV automatically. Tap Connect Oura Ring, sign in with your Oura account, and tap Allow.</p>
      ${integrations.oura_last_error ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.oura_last_error)}</div>` : ""}
      ${
        dataQuality.suspect_night.is_suspect
          ? `<div class="banner warn" style="margin-top:8px"><strong>Suspect night (${escapeHtml(dataQuality.suspect_night.day ?? "")}):</strong> ${escapeHtml(dataQuality.suspect_night.reasons.join("; "))}</div>`
          : ""
      }
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Last Sync</dt>
        <dd>${integrations.oura_last_sync_at ? escapeHtml(formatLocalDateTime(integrations.oura_last_sync_at)) : "Never"}</dd>
        <dt>Data Quality</dt>
        <dd>${dataQuality.oura_stale ? "Stale / missing" : "Fresh"}</dd>
      </dl>
      <form data-form="oura-connect" style="margin-top:10px">
        ${renderOuraClientIdField(integrations.oura_client_id)}
        <div class="btn-row" style="margin-top:8px">
          <button type="submit" class="btn small primary">${secretSet.has("oura_access_token") ? "Reconnect Oura" : "Connect Oura Ring"}</button>
          ${
            secretSet.has("oura_access_token")
              ? `<button type="button" class="btn small" data-action="sync-oura" ${state.ouraSyncing ? "disabled" : ""}>${state.ouraSyncing ? "Syncing…" : "Sync Now"}</button>`
              : ""
          }
        </div>
      </form>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>Apple Health</h2>
        ${appleHealthChip(appleHealthConnectionState(integrations, secretSet.has("hae_relay_token")))}
      </div>
      <p>Sync weight, sleep, HRV, resting HR, and workouts from Health Auto Export automatically, or import a JSON file.</p>
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Last Import</dt>
        <dd>${integrations.hae_last_import ? escapeHtml(formatLocalDateTime(integrations.hae_last_import.imported_at)) : "Never"}</dd>
        <dt>Data Quality</dt>
        <dd>${dataQuality.healthkit_stale ? "Stale / missing" : "Fresh"}</dd>
        <dt>Summary</dt>
        <dd>${
          integrations.hae_last_import
            ? `${integrations.hae_last_import.metrics_added} metrics, ${integrations.hae_last_import.workouts_added} workouts (${integrations.hae_last_import.metrics_skipped + integrations.hae_last_import.workouts_skipped} dupes skipped)`
            : "No health data imported yet"
        }</dd>
      </dl>
      ${renderHealthRelaySettings(state.db, integrations, secretSet.has("hae_relay_token"))}
      <details class="fold" data-persist-open="hae-manual-import" style="margin-top:10px">
        <summary>Import a Health Auto Export JSON file instead</summary>
      <div class="btn-row" style="margin-top:10px">
        <label class="btn small" for="settings-hae-file-input">Import Health Auto Export JSON…</label>
        <input id="settings-hae-file-input" class="hidden-file" type="file" accept="application/json,.json" data-hae-input="1" />
      </div>
      </details>
    </div>
    <div class="card">
      <div class="card-head">
        <h2>Hume Pod</h2>
        ${connectionChip("hume", latestHume !== null)}
      </div>
      ${latestHume ? renderHumeSummaryMetrics(latestHume) : "<p>No Hume Pod entry saved yet.</p>"}
      <div class="btn-row">
        <button type="button" class="btn small primary" data-action="open-hume-editor">${latestHume ? "Log New Entry" : "Log First Entry"}</button>
      </div>
    </div>

  `;
    case "data":
      return renderSubmenuHeader("Backup, Export & Data") + `
    <div class="card" data-beta-report>
      <h2>Beta Report</h2>
      <p>Shares one file with Grok workout outputs, the session replay, activity logs, errors, and workout feedback for review. Private keys and tokens are removed. Everything stays on this phone until you share it.</p>
      <div class="btn-row">
        <button type="button" class="btn primary" data-action="export-beta-report">Export Beta Report</button>
      </div>
      <div class="beta-toggles">
        ${betaToggle("midnight", "Daily midnight auto-export", betaAuto.midnight)}
        ${betaToggle("post_workout", "Post-workout auto-export", betaAuto.postWorkout)}
      </div>
      <details class="fold" data-persist-open="beta-bundles">
        <summary><span>Saved Beta Reports</span><span class="fold-count">${betaBundles.length}</span></summary>
        ${betaBundleRows}
      </details>
    </div>
    <div class="card">
      <h2>Backup &amp; Restore</h2>
      <p>Saves all of your data, except private keys, as one backup file you can keep in Files or share.</p>
      <div class="btn-row">
        <button class="btn primary" data-action="export-backup">Export Backup JSON</button>
        <label class="btn" for="restore-file-input">Restore from Backup…</label>
        <input id="restore-file-input" class="hidden-file" type="file" accept="application/json,.json" />
      </div>
      ${pendingRestoreBox}
    </div>
    <details class="card fold advanced-diagnostics" data-advanced-diagnostics>
      <summary><span>Advanced Diagnostics</span></summary>
      <details class="fold" data-persist-open="snapshots">
        <summary><span>Local Snapshots</span><span class="fold-count">${dailySnapshots.length} of 14 daily · ${snapshots.length} total</span></summary>
        <div class="mono-list">${escapeHtml(snapshotLines)}</div>
      </details>
    <div class="card">
      <div class="card-head">
        <h2>Activity Log</h2>
        ${overflowMenu("activity-log", "Activity Log options", [
          { label: "Remove Entries Over 30 Days", action: "prune-logs" }
        ])}
      </div>
      <p>A 30-day record of app activity for troubleshooting. Private keys are never recorded.</p>
      <div class="btn-row">
        <button class="btn small" data-action="export-logs">Export Log</button>
      </div>
      <details class="fold" data-persist-open="debug-log">
        <summary><span>Recent Entries</span><span class="fold-count">${debugLogs.length}</span></summary>
        <div class="mono-list">${escapeHtml(logLines)}</div>
      </details>
    </div>
    <div class="card" data-app-status>
      <h2>App & Offline Status</h2>
      <div class="status-pills" aria-label="App status">
        <span class="pill ${state.online ? "ok" : "warn"}">${state.online ? "Online" : "Offline"}</span>
        <span class="pill ${state.standalone ? "ok" : "warn"}">${state.standalone ? "Home Screen" : "Browser"}</span>
        <span class="pill ${state.persistence.persisted ? "ok" : "danger"}">${
          state.persistence.persisted ? "Persisted" : "Unpersisted"
        }</span>
      </div>
      <dl class="kv-grid">
        <dt>Service Worker</dt>
        <dd>${escapeHtml(state.swStatus.state)}</dd>
        <dt>Detail</dt>
        <dd>${escapeHtml(state.swStatus.message)}</dd>
        <dt>Storage</dt>
        <dd>${escapeHtml(state.persistence.status)}</dd>
      </dl>
    </div>
    </details>
    <details class="card fold reset-card" data-reset-section${state.resetConfirmOpen ? " open" : ""}>
      <summary><span>Reset App Data</span></summary>
      <h2>Reset / Clear All App Data</h2>
      <p>
        Erases all Fitness AI data stored on this device — profile, goals, equipment, injuries, workouts,
        history, settings, saved keys, and local backups — and returns you to the start of onboarding.
        Export a backup first if you want to keep a copy.
      </p>
      ${
        state.resetConfirmOpen
          ? `
        <div class="banner danger" role="alertdialog" aria-label="Confirm reset">
          <strong>Are you sure? This cannot be undone.</strong>
          <p>All on-device data, including saved API keys, will be permanently deleted.</p>
          <div class="btn-row">
            <button class="btn danger" data-action="confirm-reset">Yes, Clear All App Data</button>
            <button class="btn" data-action="cancel-reset">Cancel</button>
          </div>
        </div>
      `
          : `
        <div class="btn-row">
          <button class="btn danger" data-action="open-reset-confirm">Reset / Clear All App Data</button>
        </div>
      `
      }
    </details>
    <p class="settings-legal" data-legal-links><a href="./privacy.html">Privacy Policy</a> · <a href="./terms.html">Terms of Service</a></p>
  `;
  }
}

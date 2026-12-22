import { listBackupSnapshots } from "../backup/backup.ts";
import { SECRET_NAMES } from "../db/enums.ts";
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
import { getOuraRedirectUri } from "../data/oura.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import { getDataQualityStatus } from "../data/trends.ts";
import { getLatestHumeEntry } from "../data/hume.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { renderXaiApiKeyGuide } from "./xaiKeyGuide.ts";
import { escapeHtml, type AppState, type SettingsSubmenu } from "./state.ts";
import { formatHeightFeetInches, renderSplitFields, renderWeekLockNote } from "./profileForm.ts";
import { isWeekLocked, pendingScheduleChange } from "../plans/schedule.ts";
import { getSplitDefinition } from "../plans/splits.ts";
import { renderParametersView } from "./parametersView.ts";
import { renderAddEquipmentForm, renderEquipmentList } from "./equipmentPresetControls.ts";

interface SettingsMenuEntry {
  id: Exclude<SettingsSubmenu, "menu">;
  title: string;
  subtitle: string;
  badge: string;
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
            <span class="settings-menu-text">
              <span class="settings-menu-title">${escapeHtml(e.title)}</span>
              <span class="settings-menu-sub">${escapeHtml(e.subtitle)}</span>
            </span>
            <span class="settings-menu-badge">${escapeHtml(e.badge)}</span>
            <span class="settings-menu-chevron" aria-hidden="true">›</span>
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
  const secretSet = new Set(storedSecrets);

  const secretRows = SECRET_NAMES.map(
    (name) => `<dt>${name}</dt><dd>${secretSet.has(name) ? "Saved (encrypted)" : "Not set"}</dd>`
  ).join("");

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
          Restoring writes a pre_restore snapshot first, then replaces all non-secret stores.
          Existing on-device secrets remain intact on this phone.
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

  const submenu: SettingsSubmenu = state.settingsSubmenu ?? "menu";

  if (submenu === "menu") {
    const days = profile?.available_days_per_week;
    return renderSettingsMenu([
      {
        id: "profile",
        title: "Profile & Goals",
        subtitle: "Height, weight, sex, training days, priorities, physique goal & target muscles",
        badge: days ? `${days} days/week` : "Not set"
      },
      {
        id: "equipment",
        title: "Home Equipment",
        subtitle: "Brand, item name & model number, Load Preset, your equipment list",
        badge: `${equipment.length} item${equipment.length === 1 ? "" : "s"}`
      },
      {
        id: "parameters",
        title: "Training Parameters",
        subtitle: "Training preferences, group filter, edits, resets & change history",
        badge: `v${state.parametersVersion}`
      },
      {
        id: "integrations",
        title: "Integrations & Private Keys",
        subtitle: "xAI API key, Oura Ring & Apple Health",
        badge: secretSet.has("xai_api_key") ? "Key saved" : "No key"
      },
      {
        id: "data",
        title: "Backup, Export & Data",
        subtitle: "Export & restore backups, debug log export, reset app data",
        badge: `${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}`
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
                <dt>Open Training Day</dt>
        <dd>${escapeHtml(dayStatus.currentTrainingDay)} (${dayStatus.hoursElapsed}h)</dd>
      </dl>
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
        <button class="btn small" data-action="revisit-onb" data-step="7">Edit Equipment</button>
        <button class="btn small" data-action="revisit-onb" data-step="9">Run Calibration</button>
        <button class="btn small" data-action="rollover-day" data-confirm="0">Start New Day</button>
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
    case "parameters":
      return renderSubmenuHeader("Training Parameters") + (await renderParametersView(state));
    case "integrations":
      return renderSubmenuHeader("Integrations & Private Keys") + `
    <div class="card">
      <div class="row-between">
        <h2>xAI API Key</h2>
        <span class="badge ${integrations.app_mode === "live" ? "soft" : ""}">${
          integrations.app_mode === "live" ? "Live AI Mode" : "Fixture Mode"
        }</span>
      </div>
      <p>Your keys are stored encrypted on this phone. They are never shown on screen or included in backups.</p>
      ${renderXaiApiKeyGuide()}
      ${
        integrations.xai_last_error
          ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.xai_last_error)}</div>`
          : ""
      }
      <dl class="kv-grid" style="margin-top:8px">
        ${secretRows}
        <dt>Zero Data Retention</dt>
        <dd>${
          integrations.zdr_confirmed === true
            ? "Confirmed (header verified)"
            : integrations.zdr_confirmed === false
              ? "Not confirmed"
              : "Not yet checked"
        }</dd>
      </dl>
      <form data-form="settings-xai-key" class="btn-row" style="margin-top:10px">
        <input type="password" name="xai_api_key" placeholder="Paste or replace xAI API key…" autocomplete="off" style="flex:1" />
        <button type="submit" class="btn small primary">Save Key</button>
        ${
          secretSet.has("xai_api_key")
            ? '<button type="button" class="btn small danger" data-action="delete-xai-key">Remove</button>'
            : ""
        }
      </form>
      <div class="btn-row">
        <button type="button" class="btn small primary" data-action="test-xai-connection" ${
          !secretSet.has("xai_api_key") || state.grokBusy ? "disabled" : ""
        }>${state.grokBusy ? "Testing…" : "Test Connection"}</button>
        <button type="button" class="btn small" data-action="toggle-app-mode" data-next-mode="${
          integrations.app_mode === "live" ? "fixture" : "live"
        }">${integrations.app_mode === "live" ? "Switch to Fixture Mode" : "Switch to Live Mode"}</button>
        <button type="button" class="btn small" data-action="selftest-crypto">Check Key Security</button>
      </div>
    </div>
    <div class="card">
      <div class="row-between">
        <h2>Oura Ring</h2>
        <span class="badge ${integrations.oura_status === "connected" ? "soft" : integrations.oura_status === "needs_reauth" || integrations.oura_status === "permission_error" ? "rigid" : ""}">${escapeHtml(integrations.oura_status)}</span>
      </div>
      <p>Direct OAuth2 PKCE connection from this phone for readiness, sleep stages, HRV, lowest HR, and temperature deviation.</p>
      ${integrations.oura_last_error ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.oura_last_error)}</div>` : ""}
      ${
        dataQuality.suspect_night.is_suspect
          ? `<div class="banner warn" style="margin-top:8px"><strong>Suspect night (${escapeHtml(dataQuality.suspect_night.day ?? "")}):</strong> ${escapeHtml(dataQuality.suspect_night.reasons.join("; "))}</div>`
          : ""
      }
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Last Sync</dt>
        <dd>${integrations.oura_last_sync_at ? escapeHtml(integrations.oura_last_sync_at.slice(0, 16).replace("T", " ")) : "Never"}</dd>
        <dt>Data Quality</dt>
        <dd>${dataQuality.oura_stale ? "Stale / missing" : "Fresh"}</dd>
        <dt>Redirect URI</dt>
        <dd style="word-break:break-all"><code>${escapeHtml(getOuraRedirectUri())}</code></dd>
      </dl>
      <form data-form="oura-connect" style="margin-top:10px">
        <label style="display:block">Oura Client ID
          <input type="text" name="oura_client_id" value="${escapeHtml(integrations.oura_client_id)}" placeholder="Oura developer app Client ID" autocomplete="off" />
        </label>
        <div class="btn-row" style="margin-top:8px">
          <button type="submit" class="btn small primary">${secretSet.has("oura_access_token") ? "Reconnect Oura" : "Connect Oura Ring"}</button>
          ${
            secretSet.has("oura_access_token")
              ? `<button type="button" class="btn small" data-action="sync-oura" ${state.ouraSyncing ? "disabled" : ""}>${state.ouraSyncing ? "Syncing…" : "Refresh Now"}</button>
                 <button type="button" class="btn small danger" data-action="disconnect-oura">Disconnect Oura</button>`
              : ""
          }
        </div>
      </form>
    </div>
    <div class="card">
      <div class="row-between">
        <h2>Apple Health</h2>
        <span class="badge ${dataQuality.healthkit_stale ? "rigid" : "soft"}">${dataQuality.healthkit_stale ? "Stale / missing" : "Fresh"}</span>
      </div>
      <p>Import Health Auto Export JSON files to sync weight, sleep, HRV, resting HR, and workouts.</p>
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Last Import</dt>
        <dd>${integrations.hae_last_import ? escapeHtml(integrations.hae_last_import.imported_at.slice(0, 16).replace("T", " ")) : "Never"}</dd>
        <dt>Summary</dt>
        <dd>${
          integrations.hae_last_import
            ? `${integrations.hae_last_import.metrics_added} metrics, ${integrations.hae_last_import.workouts_added} workouts (${integrations.hae_last_import.metrics_skipped + integrations.hae_last_import.workouts_skipped} dupes skipped)`
            : "No file imported yet"
        }</dd>
      </dl>
      <div class="btn-row" style="margin-top:10px">
        <label class="btn small primary" for="settings-hae-file-input">Import Health Auto Export JSON…</label>
        <input id="settings-hae-file-input" class="hidden-file" type="file" accept="application/json,.json" data-hae-input="1" />
      </div>
    </div>
    <div class="card">
      <div class="row-between">
        <h2>Hume Pod Body Composition</h2>
        <button type="button" class="btn small" data-action="open-hume-editor">${latestHume ? "Log New Entry" : "Log First Entry"}</button>
      </div>
      ${latestHume ? renderHumeSummaryMetrics(latestHume) : "<p>No Hume Pod entry saved yet.</p>"}
    </div>
    ${state.humeEditorOpen ? renderHumeEntryForm(null) : ""}
  `;
    case "data":
      return renderSubmenuHeader("Backup, Export & Data") + `
    <div class="card">
      <h2>Backup Export & Restore</h2>
      <p>Saves all of your data, except private keys, as one backup file you can keep in Files or share.</p>
      <div class="btn-row">
        <button class="btn primary" data-action="export-backup">Export Backup JSON</button>
        <label class="btn" for="restore-file-input">Restore from Backup…</label>
        <input id="restore-file-input" class="hidden-file" type="file" accept="application/json,.json" />
      </div>
      ${pendingRestoreBox}
      <details>
        <summary>Local Snapshots (Daily: ${dailySnapshots.length}/14 · Total: ${snapshots.length})</summary>
        <div class="mono-list">${escapeHtml(snapshotLines)}</div>
      </details>
    </div>
    <div class="card">
      <h2>Activity Log</h2>
      <p>Last 30 days · ${debugLogs.length} entries. Keeps a short record of app activity to help troubleshoot problems. Private keys are never recorded.</p>
      <div class="btn-row">
        <button class="btn small" data-action="prune-logs">Prune &gt; 30 Days</button>
        <button class="btn small" data-action="selftest-log">Write Redaction Test Entry</button>
        <button class="btn small" data-action="export-logs">Export Debug Log JSON</button>
      </div>
      <details>
        <summary>Recent Entries</summary>
        <div class="mono-list">${escapeHtml(logLines)}</div>
      </details>
    </div>
    <div class="card">
      <h2>App & Offline Status</h2>
      <dl class="kv-grid">
        <dt>Service Worker</dt>
        <dd>${escapeHtml(state.swStatus.state)}</dd>
        <dt>Detail</dt>
        <dd>${escapeHtml(state.swStatus.message)}</dd>
        <dt>Display Mode</dt>
        <dd>${state.standalone ? "standalone" : "browser"}</dd>
        <dt>Storage Persisted</dt>
        <dd>${state.persistence.persisted ? "true" : "false (" + state.persistence.status + ")"}</dd>
      </dl>
    </div>
    <div class="card">
      <h2>Reset / Clear All App Data</h2>
      <p>
        Erases everything saved on this phone — profile, goals, equipment, injuries, workouts,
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
    </div>
  
  `;
  }
}

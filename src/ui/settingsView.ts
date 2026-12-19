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
import { escapeHtml, type AppState, type SettingsSubmenu } from "./state.ts";
import { formatHeightFeetInches } from "./profileForm.ts";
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
  const [snapshots, storedSecrets, debugLogs, profiles, goal, equipment, dayStatus] =
    await Promise.all([
      listBackupSnapshots(state.db),
      listSecretNames(state.db),
      listDebugLogs(state.db),
      state.db.getAll("profile"),
      getActivePrimaryGoal(state.db),
      listActiveEquipment(state.db),
      getDayBoundaryStatus(state.db)
    ]);

  const profile = profiles[0];
  const normalizedGoal = goal ? normalizeGoalRecord(goal) : null;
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
                <dt>Open Training Day</dt>
        <dd>${escapeHtml(dayStatus.currentTrainingDay)} (${dayStatus.hoursElapsed}h)</dd>
      </dl>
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
      <h2>xAI API Key</h2>
      <p>Your keys are stored encrypted on this phone. They are never shown on screen or included in backups.</p>
      <dl class="kv-grid">${secretRows}</dl>
      <form data-form="settings-xai-key" class="btn-row" style="margin-top:10px">
        <input type="password" name="xai_api_key" placeholder="Replace xAI API key…" autocomplete="off" style="flex:1" />
        <button type="submit" class="btn small primary">Save Key</button>
        ${
          secretSet.has("xai_api_key")
            ? '<button type="button" class="btn small danger" data-action="delete-xai-key">Remove</button>'
            : ""
        }
      </form>
      <div class="btn-row">
        <button class="btn small" data-action="selftest-crypto">Check Key Security</button>
      </div>
    </div>
    <div class="card">
      <h2>Wearables</h2>
      <dl class="kv-grid">
        <dt>Oura Ring</dt>
        <dd>Coming in a later phase</dd>
        <dt>Apple Health</dt>
        <dd>Coming in a later phase</dd>
      </dl>
    </div>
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

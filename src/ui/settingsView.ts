import { listBackupSnapshots } from "../backup/backup.ts";
import { SECRET_NAMES } from "../db/enums.ts";
import { listDebugLogs } from "../debug-log/logger.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { getActivePrimaryGoal, listActiveEquipment } from "../onboarding/service.ts";
import {
  ADDITIONAL_GOAL_LABELS,
  AESTHETIC_PRESET_LABELS,
  GOAL_LABELS,
  normalizeGoalRecord
} from "../onboarding/goals.ts";
import { listSecretNames } from "../secrets/store.ts";
import { escapeHtml, type AppState } from "./state.ts";
import { renderHomeGymPresetControls } from "./equipmentPresetControls.ts";
import { formatLoadModesSummary, getLoadModes } from "../equipment/homeGymPreset.ts";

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
          <button class="btn danger" data-action="confirm-restore">Replace Data &amp; Restore</button>
          <button class="btn" data-action="cancel-restore">Cancel</button>
        </div>
      </div>
    `
    : "";

  return `
    <div class="card">
      <h2>Profile, Goal &amp; Equipment</h2>
      <dl class="kv-grid">
        <dt>Profile</dt>
        <dd>${escapeHtml(profile?.name || "Not set")}</dd>
        <dt>Training Priorities</dt>
        <dd>${
          goal
            ? escapeHtml(
                normalizeGoalRecord(goal)
                  .priority_order.map((g, i) => i + 1 + ". " + GOAL_LABELS[g])
                  .join(" · ")
              )
            : "Not set"
        }</dd>
        <dt>Additional Goals</dt>
        <dd>${
          goal && normalizeGoalRecord(goal).additional_goals.length > 0
            ? escapeHtml(
                normalizeGoalRecord(goal)
                  .additional_goals.map((g) => ADDITIONAL_GOAL_LABELS[g])
                  .join(", ")
              )
            : "None"
        }</dd>
        <dt>Physique Goal</dt>
        <dd>${
          goal && normalizeGoalRecord(goal).aesthetic_preset
            ? escapeHtml(AESTHETIC_PRESET_LABELS[normalizeGoalRecord(goal).aesthetic_preset!])
            : "None"
        }${
          goal?.target_description ? " — " + escapeHtml(goal.target_description) : ""
        }</dd>
        <dt>Owned Equipment</dt>
        <dd>${equipment.length} item${equipment.length === 1 ? "" : "s"}</dd>
        <dt>Open Training Day</dt>
        <dd>${escapeHtml(dayStatus.currentTrainingDay)} (${dayStatus.hoursElapsed}h)</dd>
      </dl>
      ${
        equipment.length > 0
          ? '<ul class="plain-list equipment-summary">' + equipment
              .map(
                (eq) =>
                  "<li>" + escapeHtml(eq.name) +
                    (eq.profile?.type ? ' <span class="param-key">· ' + escapeHtml(eq.profile.type) + "</span>" : "") +
                    (getLoadModes(eq)
                      ? '<div class="param-key equipment-load-modes" data-load-modes="' + escapeHtml(getLoadModes(eq)!.map((m) => m.id).join(" ")) + '">' +
                        escapeHtml(formatLoadModesSummary(getLoadModes(eq)!)) +
                        "</div>"
                      : "") +
                  "</li>"
              )
              .join("") + "</ul>"
          : ""
      }
      ${renderHomeGymPresetControls(state)}
      <div class="btn-row">
        <button class="btn small" data-action="revisit-onb" data-step="2">Edit Profile</button>
        <button class="btn small" data-action="revisit-onb" data-step="3">Edit Priorities</button>
        <button class="btn small" data-action="revisit-onb" data-step="7">Edit Equipment</button>
        <button class="btn small" data-action="revisit-onb" data-step="9">Run Calibration</button>
        <button class="btn small" data-action="rollover-day" data-confirm="0">Start New Day</button>
      </div>
    </div>

    <div class="card">
      <h2>Private Keys</h2>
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
      <h2>Backup Export &amp; Restore</h2>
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
      <h2>Activity Log (Last 30 Days · ${debugLogs.length} entries)</h2>
      <p>Keeps a short record of app activity to help troubleshoot problems. Private keys are never recorded.</p>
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
      <h2>App &amp; Offline Status</h2>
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
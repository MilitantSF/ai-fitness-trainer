import {
  ADDITIONAL_GOAL_TYPES,
  AESTHETIC_PRESETS,
  BODY_AREAS,
  COVERAGE_GROUPS,
  INJURY_SEVERITIES
} from "../db/enums.ts";
import { BODY_AREA_LABELS, listInjuries } from "../injuries/injuries.ts";
import { getActivePrimaryGoal, listActiveEquipment } from "../onboarding/service.ts";
import {
  ADDITIONAL_GOAL_LABELS,
  AESTHETIC_PRESET_LABELS,
  COVERAGE_GROUP_LABELS,
  GOAL_LABELS,
  MAX_TARGET_MUSCLE_GROUPS,
  normalizeGoalRecord
} from "../onboarding/goals.ts";
import { defaultProfileDraft, renderHeightWheel, parseLayout, renderSplitFields, renderWeekLockNote } from "./profileForm.ts";
import { hasSecret } from "../secrets/store.ts";
import { isWeekLocked, pendingScheduleChange } from "../plans/schedule.ts";
import { getOuraRedirectUri } from "../data/oura.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import { renderXaiApiKeyGuide } from "./xaiKeyGuide.ts";
import { brandMark, statusChip } from "./components.ts";
import { icon, iconBadge } from "./icons.ts";
import { escapeHtml, type AppState } from "./state.ts";
import { renderAddEquipmentForm, renderEquipmentList } from "./equipmentPresetControls.ts";

const STEP_TITLES: Record<number, string> = {
  1: "Welcome & Install Check",
  2: "Profile",
  3: "Primary Training Priorities",
  4: "Connections",
  5: "Home Equipment",
  6: "Existing Injuries",
  7: "Calibration Workout",
  8: "Ready to Train"
};

export function renderOnboardingProgress(state: AppState): string {
  const step = state.onboardingStep;
  const title = STEP_TITLES[step] ?? "Onboarding";
  return `
    <div class="onboarding-progress">
      <div class="onboarding-progress-head ${state.onboardingCompleted ? "has-action" : ""}">
        <strong class="onboarding-progress-title">Step ${step} of 8 · ${escapeHtml(title)}</strong>
        ${
          state.onboardingCompleted
            ? '<button class="btn small" data-nav="home">Back to Home</button>'
            : ""
        }
      </div>
      <div class="progress-track" role="progressbar" aria-label="Onboarding progress" aria-valuemin="0" aria-valuemax="8" aria-valuenow="${step}">
        <div class="progress-fill" style="width:${step * 12.5}%"></div>
      </div>
    </div>
  `;
}

export async function renderOnboardingView(state: AppState): Promise<string> {
  const step = state.onboardingStep;

  let body = "";

  if (step === 1) {
    const installBlock = state.standalone
      ? '<div class="inline-ok">You are running the app from your Home Screen.</div>'
      : `
        <p>For the best experience, open this page in <strong>Safari</strong>${state.iosSafari ? " (detected)" : ""}, tap <strong>Share → Add to Home Screen</strong>, then open the app from the <strong>Fitness AI</strong> icon.</p>
      `;

    const gateBlock = state.persistence.persisted
      ? `
        <div class="inline-ok">Your training data is protected and will stay saved on this phone.</div>
        <div class="card" style="margin-top:12px;margin-bottom:0">
          <h3>Save Your First Backup</h3>
          <p>Save a backup copy somewhere safe, like the Files app, before you begin. Your private keys are never included.</p>
          ${state.firstRunExportDone ? '<div class="inline-ok">First-run backup exported.</div>' : ""}
          <div class="btn-row nav-actions">
            <button class="btn" data-action="first-run-export">Save First Backup</button>
            <button class="btn primary" data-action="onb-goto" data-step="2">Continue →</button>
          </div>
        </div>
      `
      : `
        <div class="inline-error">
          ${
            state.persistence.status === "unsupported"
              ? "This browser cannot guarantee your data stays saved. Please open the app in Safari and add it to your Home Screen."
              : "To keep your data safe, add the app to your Home Screen first, then tap Protect My Data. You can continue once your data is protected."
          }
        </div>
        <div class="btn-row">
          <button class="btn primary" data-action="request-persist">Protect My Data</button>
        </div>
      `;

    body = `
      <div class="card">
        ${brandMark()}
        <h2>Welcome to Fitness AI</h2>
        <p>Your personal trainer, right on your phone. Everything you enter stays on your device.</p>
        ${installBlock}
        <div style="margin-top:12px">${gateBlock}</div>
      </div>
    `;
  } else if (step === 2) {
    const profiles = await state.db.getAll("profile");
    const profile = profiles[0];
    const metrics = await state.db.getAll("body_metrics");
    const latestWeight = [...metrics].sort((a, b) => Date.parse(b.measured_at) - Date.parse(a.measured_at))[0]?.weight_lb;
    // CL-13: after a validation error, re-show exactly what the user typed.
    const draft =
      state.profileDraft ??
      defaultProfileDraft({
        name: profile?.name,
        birth_date: profile?.birth_date,
        height_in: profile?.height_in,
        weight_lb: latestWeight,
        sex: profile?.sex,
        available_days_per_week: profile?.available_days_per_week,
        preferred_split: profile?.preferred_split,
        weekday_layout: profile?.weekday_layout
      });
    const splitTargets = normalizeGoalRecord(await getActivePrimaryGoal(state.db)).target_muscle_groups;
    const weekChange = profile ? await pendingScheduleChange(state.db, profile.current_training_day) : null;
    const err = state.profileError;

    body = `
      <form class="card" data-form="onb-profile" novalidate>
        <h2>Your Profile</h2>
        <p>Tell us a little about yourself. Name, birth date (age 18–100), height, and sex are required.</p>
        ${
          err
            ? `<div class="inline-error" role="alert" data-profile-error>${escapeHtml(err)}</div>`
            : ""
        }
        <div class="form-grid">
          <label>Name *
            <input type="text" name="name" required value="${escapeHtml(draft.name)}" placeholder="First name" />
          </label>
          <label>Birth date *
            <input type="date" name="birth_date" required value="${escapeHtml(draft.birth_date)}" />
          </label>
          ${renderHeightWheel(draft.height_ft, draft.height_inch)}
          <label>Current weight (lb)
            <input type="number" name="weight_lb" step="0.5" value="${escapeHtml(draft.weight_lb)}" placeholder="180" />
          </label>
          <label>Sex *
            <select name="sex" required>
              <option value="" disabled ${draft.sex === "" ? "selected" : ""}>Unselected</option>
              <option value="male" ${draft.sex === "male" ? "selected" : ""}>Male</option>
              <option value="female" ${draft.sex === "female" ? "selected" : ""}>Female</option>
            </select>
          </label>
          <label>Available training days / week (3–6)
            <input type="number" name="available_days_per_week" min="3" max="6" step="1" value="${escapeHtml(draft.available_days_per_week)}" />
          </label>${renderSplitFields({
            days: draft.available_days_per_week,
            split: draft.preferred_split,
            layout: parseLayout(draft.weekday_layout),
            targets: splitTargets
          })}
        </div>
        ${state.onboardingCompleted ? renderWeekLockNote(weekChange, await isWeekLocked(state.db, profile!.current_training_day)) : ""}
        <div class="btn-row nav-actions">
          <button type="button" class="btn" data-action="onb-goto" data-step="1">← Back</button>
          <button type="submit" class="btn primary">Save &amp; Continue →</button>
        </div>
      </form>
    `;
  } else if (step === 3) {
    const activeGoal = await getActivePrimaryGoal(state.db);
    const goals = normalizeGoalRecord(activeGoal);
    const descriptors: Record<string, string> = {
      strength: "Heavier loads, lower reps, longer rest",
      hypertrophy: "Muscle growth with moderate reps and volume",
      endurance_general: "Higher reps and conditioning"
    };
    const additionalDescriptors: Record<string, string> = {
      mobility: "Move better and feel less stiff",
      calisthenics: "Bodyweight strength and control",
      plyometrics: "Explosive jumps and power"
    };
    const selectedMuscles = new Set(goals.target_muscle_groups);
    const atMuscleMax = selectedMuscles.size >= MAX_TARGET_MUSCLE_GROUPS;
    const muscleCounterText = atMuscleMax
      ? `${selectedMuscles.size}/${MAX_TARGET_MUSCLE_GROUPS} max`
      : `${selectedMuscles.size}/${MAX_TARGET_MUSCLE_GROUPS} selected`;

    body = `
      <form data-form="onb-goal">
        <div class="card">
          <h2>Primary Training Priorities</h2>
          <p class="card-helper">Drag to rank your priorities from 1 to 3.</p>
          <ol class="priority-bricks" data-priority-list aria-label="Primary training priorities, ranked 1 to 3">
            ${goals.priority_order
              .map(
                (g, i) => `
              <li class="priority-brick" data-goal="${g}" tabindex="0" aria-label="${GOAL_LABELS[g]}, rank ${i + 1} of 3">
                <span class="rank-badge" aria-hidden="true">${i + 1}</span>
                <span class="brick-text">
                  <span class="brick-name">${GOAL_LABELS[g]}</span>
                  <span class="brick-desc">${descriptors[g]}</span>
                </span>
                <span class="brick-handle" aria-hidden="true">⋮⋮</span>
              </li>`
              )
              .join("")}
          </ol>
          <input type="hidden" name="priority_order" value="${goals.priority_order.join(",")}" />
        </div>

        <div class="card">
          <h2>Additional Training Goals</h2>
          <div class="check-stack">
            ${ADDITIONAL_GOAL_TYPES.map(
              (g) => `
              <label class="check-card">
                <input type="checkbox" name="additional_goals" value="${g}" ${
                  goals.additional_goals.includes(g) ? "checked" : ""
                } />
                <span class="check-box" aria-hidden="true"></span>
                <span class="brick-text">
                  <span class="check-name">${ADDITIONAL_GOAL_LABELS[g]}</span>
                  <span class="brick-desc">${additionalDescriptors[g]}</span>
                </span>
              </label>`
            ).join("")}
          </div>
        </div>

        <div class="card">
          <h2>Physique Goal</h2>
          <label class="stacked-field">Choose a physique goal
            <select name="aesthetic_preset">
              <option value="" ${goals.aesthetic_preset === null ? "selected" : ""}>None / select a physique goal</option>
              ${AESTHETIC_PRESETS.map(
                (p) =>
                  `<option value="${p}" ${goals.aesthetic_preset === p ? "selected" : ""}>${AESTHETIC_PRESET_LABELS[p]}</option>`
              ).join("")}
            </select>
          </label>
          <fieldset class="muscle-picker" data-muscle-picker data-max="${MAX_TARGET_MUSCLE_GROUPS}">
            <div class="muscle-picker-head">
              <legend>Target muscle groups</legend>
              <span class="muscle-counter" data-muscle-counter>${muscleCounterText}</span>
            </div>
            <p class="muscle-helper">Pick up to ${MAX_TARGET_MUSCLE_GROUPS} areas to emphasize, or leave blank. Each selected target muscle group is scheduled for <strong>2× per week</strong> (spaced by the rest rule, whenever recovery and injuries allow). No muscle group is trained hard more than 2× per week.</p>
            <div class="muscle-chips">
              ${COVERAGE_GROUPS.map((group) => {
                const checked = selectedMuscles.has(group);
                const disabled = atMuscleMax && !checked;
                return `
                  <label class="muscle-chip ${checked ? "is-selected" : ""} ${disabled ? "is-disabled" : ""}">
                    <input
                      type="checkbox"
                      name="target_muscle_groups"
                      value="${group}"
                      ${checked ? "checked" : ""}
                      ${disabled ? "disabled" : ""}
                    />
                    <span>${escapeHtml(COVERAGE_GROUP_LABELS[group])}</span>
                  </label>
                `;
              }).join("")}
            </div>
          </fieldset>
          <label class="stacked-field">Add any custom detail
            <input type="text" name="target_description" value="${escapeHtml(
              goals.target_description ?? ""
            )}" placeholder="e.g. Leaner arms and a stronger core" />
          </label>
          <div class="btn-row nav-actions">
            <button type="button" class="btn" data-action="onb-goto" data-step="2">← Back</button>
            <button type="submit" class="btn primary">Save &amp; Continue →</button>
          </div>
        </div>
      </form>
    `;
  } else if (step === 4) {
    // Review Item 2: one compact "Connections" step (xAI, then Apple Health auto-export, then Oura).
    // Each connection is a collapsed glass row; only the row being configured expands.
    const [hasKey, hasOura, integrations] = await Promise.all([
      hasSecret(state.db, "xai_api_key"),
      hasSecret(state.db, "oura_access_token"),
      loadIntegrationSettings(state.db)
    ]);
    const lastHae = integrations.hae_last_import;
    const redirectUri = getOuraRedirectUri();
    body = `
      <div class="card connections-card" data-connections>
        <h2>Connections</h2>
        <p class="connections-intro">All optional. You can connect any of these later in Settings.</p>

        <details class="conn-row" data-conn="xai">
          <summary>
            ${iconBadge("link")}
            <span class="conn-text"><strong>xAI API Key</strong><span>Live AI coaching</span></span>
            ${statusChip(hasKey ? (integrations.app_mode === "live" ? "Live AI" : "Saved") : "Optional", hasKey ? "ok" : "muted", 'data-conn-status="xai"')}
            ${icon("chevron", "conn-chevron")}
          </summary>
          <form class="conn-body" data-form="onb-xai-key">
            <p>Paste your xAI API key to enable live AI coaching. It is stored encrypted on this phone. Without a key, training runs in Fixture mode.</p>
            ${renderXaiApiKeyGuide()}
            ${
              integrations.xai_last_error
                ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.xai_last_error)}</div>`
                : ""
            }
            <label class="field-block">xAI API Key
              <input type="password" name="xai_api_key" autocomplete="off" placeholder="xai-…" />
            </label>
            <div class="btn-row" style="margin-top:8px">
              <button type="submit" class="btn small primary">${hasKey ? "Replace Key" : "Save Key"}</button>
              ${
                hasKey
                  ? `<button type="button" class="btn small" data-action="test-xai-connection" ${state.grokBusy ? "disabled" : ""}>${
                      state.grokBusy ? "Testing…" : "Test Connection"
                    }</button>`
                  : ""
              }
            </div>
          </form>
        </details>

        <details class="conn-row" data-conn="apple-health">
          <summary>
            ${iconBadge("heart")}
            <span class="conn-text"><strong>Apple Health</strong><span>Auto-export placeholder</span></span>
            ${statusChip(lastHae ? "Imported" : "Optional", lastHae ? "ok" : "muted", 'data-conn-status="apple-health"')}
            ${icon("chevron", "conn-chevron")}
          </summary>
          <div class="conn-body">
            <p>
              Import your Apple Health metrics and workouts from a Health Auto Export JSON file.
              Records are converted to canonical units and de-duplicated automatically.
            </p>
            ${
              lastHae
                ? `<div class="inline-ok">Imported ${lastHae.metrics_added} metrics and ${lastHae.workouts_added} workouts from ${escapeHtml(lastHae.filename)}.</div>`
                : ""
            }
            <div class="btn-row" style="margin-top:10px">
              <label class="btn small primary" for="onb-hae-file-input">Import Health Auto Export JSON…</label>
              <input id="onb-hae-file-input" class="hidden-file" type="file" accept="application/json,.json" data-hae-input="1" />
            </div>
          </div>
        </details>

        <details class="conn-row" data-conn="oura">
          <summary>
            ${iconBadge("flame")}
            <span class="conn-text"><strong>Oura Ring</strong><span>Readiness, sleep and HRV</span></span>
            ${statusChip(hasOura ? "Connected" : "Optional", hasOura ? "ok" : "muted", 'data-conn-status="oura"')}
            ${icon("chevron", "conn-chevron")}
          </summary>
          <form class="conn-body" data-form="oura-connect">
            <p>
              Connect your Oura Ring directly from this phone using OAuth2 PKCE for daily readiness,
              sleep stages, HRV, lowest heart rate, and temperature deviation.
            </p>
            ${integrations.oura_last_error ? `<div class="banner warn" style="margin-top:8px">${escapeHtml(integrations.oura_last_error)}</div>` : ""}
            <label class="field-block">Oura Developer Client ID
              <input type="text" name="oura_client_id" value="${escapeHtml(integrations.oura_client_id)}" placeholder="Paste your Oura Client ID" autocomplete="off" />
            </label>
            <div class="param-key" style="margin-top:6px;word-break:break-all">
              Redirect URI (register exactly in Oura): <code>${escapeHtml(redirectUri)}</code>
            </div>
            <div class="btn-row" style="margin-top:10px">
              <button type="submit" class="btn small primary">${hasOura ? "Reconnect Oura Ring" : "Connect Oura Ring"}</button>
              ${hasOura ? '<button type="button" class="btn small" data-action="sync-oura">Sync Now</button>' : ""}
            </div>
          </form>
        </details>

        <div class="btn-row nav-actions">
          <button type="button" class="btn" data-action="onb-goto" data-step="3">← Back</button>
          <div class="nav-forward">
            <button type="button" class="btn" data-action="onb-goto" data-step="5">Skip</button>
            <button type="button" class="btn primary" data-action="onb-goto" data-step="5">Continue →</button>
          </div>
        </div>
      </div>
    `;
  } else if (step === 5) {
    const activeEquipment = await listActiveEquipment(state.db);
    const listHtml = renderEquipmentList(
      activeEquipment,
      "onb-remove-equip",
      "No equipment added yet. Add your gear below, or choose a set from Load Preset."
    );

    body = `
      <div class="card">
        <h2>Home Equipment</h2>
        <p>Add your home gym gear by brand, item name, and model number, or load a preconfigured set from the Load Preset menu.</p>
        ${renderAddEquipmentForm(state, "onb-add-equip")}
        ${listHtml}
        <div class="btn-row nav-actions">
          <button class="btn" data-action="onb-goto" data-step="4">← Back</button>
          <button class="btn primary" data-action="onb-goto" data-step="6">Continue →</button>
        </div>
      </div>
    `;
  } else if (step === 6) {
    const injuries = await listInjuries(state.db);
    const injHtml =
      injuries.length === 0
        ? '<p class="muted">No existing injuries added.</p>'
        : injuries
            .map(
              (inj) => `
              <div class="list-row">
                <div>
                  <strong>${escapeHtml(BODY_AREA_LABELS[inj.body_area])}</strong>
                  <span class="badge">${inj.severity}</span>
                  <span class="badge">${inj.status}</span>
                  ${inj.description ? `<div class="param-key">${escapeHtml(inj.description)}</div>` : ""}
                </div>
              </div>
            `
            )
            .join("");

    body = `
      <div class="card">
        <h2>Existing Injuries</h2>
        <p>Add any current or recovering injuries. Injury notes are only suggestions and never stop you from working out.</p>
        <form data-form="onb-add-injury" class="form-grid" style="margin-bottom:14px">
          <label>Body area *
            <select name="body_area" required>
              ${BODY_AREAS.map((a) => `<option value="${a}">${escapeHtml(BODY_AREA_LABELS[a])}</option>`).join("")}
            </select>
          </label>
          <label>Severity *
            <select name="severity" required>
              ${INJURY_SEVERITIES.map((s) => `<option value="${s}">${s}</option>`).join("")}
            </select>
          </label>
          <label style="grid-column:1/-1">Description
            <input type="text" name="description" placeholder="Optional, e.g. mild discomfort on overhead pressing" />
          </label>
          <label style="grid-column:1/-1">Restrictions
            <input type="text" name="restrictions" placeholder="Optional, separated by commas" />
          </label>
          <div class="btn-row" style="grid-column:1/-1">
            <button type="submit" class="btn">Add Injury</button>
          </div>
        </form>
        <div class="list-stack">${injHtml}</div>
        <div class="btn-row nav-actions">
          <button class="btn" data-action="onb-goto" data-step="5">← Back</button>
          <button class="btn primary" data-action="onb-goto" data-step="7">Continue →</button>
        </div>
      </div>
    `;
  } else if (step === 7) {
    const calCount = await state.db.count("calibration_results");
    body = `
      <div class="card">
        <h2>Calibration Workout</h2>
        <p>
          This is a short, one-time workout that helps your trainer learn where to start you.
          You'll do about 7 lighter movements using your own equipment, covering pushing, pulling,
          hinging, squatting, and core. Keep every set comfortable, stopping well before failure.
        </p>
        <p>
          Your results set your starting weights, so future workouts begin at the right level for you.
          You can skip it and calibrate later from Settings.
        </p>
        ${
          calCount > 0
            ? `<div class="inline-ok">Calibration complete. Your starting weights are saved.</div>`
            : ""
        }
        <div class="btn-row nav-actions">
          <button class="btn" data-action="onb-goto" data-step="6">← Back</button>
          <div class="nav-forward">
            <button class="btn" data-action="onb-goto" data-step="8">${
              calCount > 0 ? "Continue →" : "Skip"
            }</button>
            <button class="btn primary" data-action="start-calibration">Start Calibration</button>
          </div>
        </div>
      </div>
    `;
  } else {
    body = `
      <div class="card">
        <div class="finish-mark" data-finish-check>${brandMark()}<span class="finish-check">${icon("check")}</span></div>
        <h2>You're All Set!</h2>
        <p>
          Your profile, training priorities, equipment, and injury notes are saved on your phone.
          Your trainer will use them to build workouts that fit you.
        </p>
        <p>
          Next, you'll see today's workout on the Home screen. Log each set as you go, and your
          progress is saved automatically, even without internet.
        </p>
        <details class="fold">
          <summary>Want to change something?</summary>
          <p>
            You can update your profile, priorities, equipment, or injuries, or run the calibration
            workout, anytime from Settings. Fine-tune your training preferences in
            <strong>Settings → Training Parameters</strong>.
          </p>
        </details>
        <div class="btn-row nav-actions">
          <button class="btn" data-action="onb-goto" data-step="7">← Back</button>
          <button class="btn primary" data-action="complete-onboarding">Finish &amp; Go to Home Screen</button>
        </div>
      </div>
    `;
  }

  return body;
}

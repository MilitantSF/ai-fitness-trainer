import { getLastMovementRecord } from "../catalog/catalog.ts";
import { getSessionCardio, getSessionWarmup } from "../logging/logger.ts";
import { BODY_AREAS, LOAD_BASES, STOP_REASONS } from "../db/enums.ts";
import { BODY_AREA_LABELS } from "../injuries/injuries.ts";
import { escapeHtml, formatRestTime, type AppState } from "./state.ts";
import { formatRpe, renderRpeOptions } from "../rpe.ts";
import { loadPrBadgeIndex } from "../services/personalRecords.ts";
import {
  isMovementComplete,
  movementProgress,
  nextIncompleteMovementId,
  resolveExpandedMovementId
} from "./workoutAccordion.ts";

export async function renderWorkoutView(state: AppState): Promise<string> {
  const session = state.activeSession;
  if (!session) {
    return `
      <div class="card">
        <h2>No Active Workout</h2>
        <p>Start today's workout, a fallback workout, or an unplanned workout from Home.</p>
        <div class="btn-row">
          <button class="btn primary" data-nav="home">Go to Home</button>
        </div>
      </div>
    `;
  }

  const expandedId = resolveExpandedMovementId(state.workoutAccordion, session);
  // CL-62: prior-session PR baselines, so completed working sets that beat a previous best get a subtle PR pill.
  const prBadges = await loadPrBadgeIndex(state.db);
  // CL-58: planned initial warm-up opener shown above Exercise 1.
  const warmupState = session.log.id !== undefined ? await getSessionWarmup(state.db, session.log.id) : null;
  const warmupCard =
    warmupState?.warmup
      ? `
      <div class="card warmup-opener" data-workout-warmup>
        <div class="row-between">
          <div>
            <span class="badge soft">Warm-up · before Exercise 1</span>
            <h3 style="margin-top:6px">${escapeHtml(warmupState.warmup.equipment_name)} · ${warmupState.warmup.minutes} min</h3>
            <div class="param-key">Easy pace to raise your heart rate and loosen up. Not counted as cardio.</div>
          </div>
          ${
            warmupState.done
              ? '<span class="badge ok" data-warmup-done>✓ Warm-up done</span>'
              : `<button class="btn small primary" data-action="complete-warmup" data-log-id="${session.log.id}">Mark Warm-up Done</button>`
          }
        </div>
      </div>
    `
      : "";

  const cardioState = session.log.id !== undefined ? await getSessionCardio(state.db, session.log.id) : null;
  const cardioCard = cardioState?.cardio
    ? `
      <div class="card" data-workout-cardio>
        <div class="row-between">
          <div>
            <span class="badge soft">Cardio</span>
            <h3 style="margin-top:6px">${escapeHtml(cardioState.cardio.equipment_name)} · ${cardioState.cardio.minutes} min</h3>
            <div class="param-key">${escapeHtml(cardioState.cardio.effort)} effort</div>
          </div>
          ${
            cardioState.done
              ? '<span class="badge ok">✓ Cardio done</span>'
              : `<button class="btn small primary" data-action="complete-cardio" data-log-id="${session.log.id}">Mark Cardio Done</button>`
          }
        </div>
      </div>
    `
    : "";

  const movementCards: string[] = [];
  for (const item of session.movements) {
    const { movement, sets, prescribed } = item;
    const lastRec = await getLastMovementRecord(state.db, movement.movement_key);
    const lastHint = lastRec
      ? `Last time (${lastRec.date}): ${lastRec.load_basis === "bodyweight" ? "BW" : `${lastRec.top_load} lb`}`
      : "No prior history";

    const setsHtml = sets
      .map((s) => {
        const painSection = s.pain_flag
          ? `
          <div class="pain-row">
            <span class="badge rigid">Pain Flagged (Sticky)</span>
            <label class="param-key">1–10 Feel-Good (9–10 clears):
              <input type="number" min="1" max="10" step="1" value="${s.pain_rating ?? 5}" data-set-pain-rating="${s.client_uuid}" style="width:68px;min-height:36px" />
            </label>
          </div>
        `
          : "";

        return `
          <div class="set-row ${s.completed ? "set-done" : ""}" data-set-uuid="${s.client_uuid}">
            <div class="set-top">
              <strong>Set ${s.set_number}</strong>
              ${
                s.set_type === "warmup"
                  ? `<span class="badge soft" data-set-type="warmup">Warm-up</span> <span class="param-key">${s.load_basis}</span>`
                  : `<span class="param-key" data-set-type="${s.set_type}">${s.set_type === "working" ? "Working" : s.set_type === "backoff" ? "Back-off" : escapeHtml(s.set_type)} · ${s.load_basis}</span>`
              }
              ${prBadges.prSetUuids.has(s.client_uuid) ? '<span class="pr-pill" data-pr-badge title="Beat a previous best">PR</span>' : ""}
              <button class="btn small ${s.completed ? "" : "primary"}" data-action="save-set" data-uuid="${s.client_uuid}" data-mov-id="${movement.id}">
                ${s.completed ? "✓ Update" : "Done"}
              </button>
            </div>
            <div class="set-inputs">
              <label>Load
                <input type="number" step="0.5" min="0" value="${s.load}" data-set-load="${s.client_uuid}" />
              </label>
              <label>Reps
                <input type="number" step="1" min="0" max="100" value="${s.reps}" data-set-reps="${s.client_uuid}" />
              </label>
              <label>RPE
                <select data-set-rpe="${s.client_uuid}" aria-label="RPE (1-10)">${renderRpeOptions(s.rpe)}</select>
              </label>
              <label class="toggle-wrap">
                <input type="checkbox" ${s.pain_flag ? "checked" : ""} data-set-pain="${s.client_uuid}" />
                <span>Pain</span>
              </label>
            </div>
            ${painSection}
          </div>
        `;
      })
      .join("");

    const expanded = movement.id === expandedId;
    const progress = movementProgress(item);
    const targetSummary = `${sets.length} set${sets.length === 1 ? "" : "s"}${
      prescribed ? ` · ${prescribed.rep_min}–${prescribed.rep_max} reps @ RPE ${formatRpe(prescribed.rpe_target)}` : ""
    }`;
    const nextId = expanded && isMovementComplete(item) ? nextIncompleteMovementId(session, movement.id ?? null) : null;
    const nextEntry = nextId !== null ? session.movements.find((m) => m.movement.id === nextId) : undefined;
    const nextHtml = nextEntry
      ? `<div class="accordion-next">
          <span>${movement.skipped ? "Movement skipped." : "All sets logged."}</span>
          <button type="button" class="btn small primary" data-action="accordion-next" data-mov-id="${nextEntry.movement.id}">
            Next: ${escapeHtml(nextEntry.movement.movement_name)} →
          </button>
        </div>`
      : "";
    const panelId = `movement-panel-${movement.id}`;
    const headerId = `movement-header-${movement.id}`;

    movementCards.push(`
      <article class="card movement-accordion ${expanded ? "is-expanded" : "is-collapsed"} ${
        movement.skipped ? "skipped-card" : ""
      }" data-movement-card="${movement.id}">
        <h3 class="accordion-heading">
          <button type="button" class="accordion-header" id="${headerId}" data-action="toggle-movement"
            data-mov-id="${movement.id}" aria-expanded="${expanded ? "true" : "false"}" aria-controls="${panelId}">
            <span class="accordion-title">
              <span class="accordion-name">${movement.exercise_order}. ${escapeHtml(movement.movement_name)}</span>
              <span class="param-key accordion-target">${escapeHtml(targetSummary)}</span>
            </span>
            <span class="accordion-status">
              <span class="badge ${progress.done && !movement.skipped ? "ok" : "soft"}" data-sets-progress>${escapeHtml(
                progress.label
              )}</span>
              ${movement.too_easy ? '<span class="badge override">Too Easy</span>' : ""}
              <span class="accordion-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
            </span>
          </button>
        </h3>
        <div class="accordion-panel" id="${panelId}" role="region" aria-labelledby="${headerId}" ${expanded ? "" : "hidden"}>
        <div class="row-between accordion-detail">
          <div>
            <div class="param-key">${escapeHtml(lastHint)}${
              prescribed
                ? ` · Target: ${prescribed.rep_min}–${prescribed.rep_max} reps @ RPE ${formatRpe(prescribed.rpe_target)}`
                : ""
            }</div>
            ${
              movement.substituted_for_key
                ? `<div class="param-key">Substituted for: ${escapeHtml(movement.substituted_for_key)}</div>`
                : ""
            }
          </div>
          <div class="badges">
            ${movement.skipped ? '<span class="badge">Skipped</span>' : ""}
          </div>
        </div>

        <div class="sets-stack">${setsHtml}</div>

        <div class="btn-row" style="margin-top:10px">
          <button class="btn small" data-action="toggle-too-easy" data-mov-id="${movement.id}">${
            movement.too_easy ? "Unmark Too Easy" : "Too Easy"
          }</button>
          <button class="btn small" data-action="toggle-skip" data-mov-id="${movement.id}">${
            movement.skipped ? "Unskip" : "Skip"
          }</button>
        </div>

        <details>
          <summary>Substitute / Movement Pain Area</summary>
          <form data-form="substitute-mov" data-mov-id="${movement.id}" class="btn-row" style="margin-top:8px">
            <input type="text" name="substitute_name" placeholder="Replacement movement name" style="flex:1" />
            <button type="submit" class="btn small">Substitute</button>
          </form>
          <form data-form="mov-pain" data-mov-id="${movement.id}" class="btn-row" style="margin-top:8px">
            <select name="pain_flag_area">
              <option value="">Body area…</option>
              ${BODY_AREAS.map(
                (a) =>
                  `<option value="${a}" ${movement.pain_flag_area === a ? "selected" : ""}>${escapeHtml(
                    BODY_AREA_LABELS[a]
                  )}</option>`
              ).join("")}
            </select>
            <input type="number" name="pain_rating" min="1" max="10" step="1" value="${movement.pain_rating ?? ""}" placeholder="1-10" style="width:84px" />
            <button type="submit" class="btn small">Save Pain</button>
          </form>
        </details>
        ${nextHtml}
        </div>
      </article>
    `);
  }

  const addMovementForm = `
    <details class="card">
      <summary>+ Add Movement</summary>
      <form data-form="add-session-movement" class="form-grid" style="margin-top:10px">
        <label>Movement name *
          <input type="text" name="movement_name" required placeholder="e.g. Dumbbell Curl" />
        </label>
        <label>Load basis
          <select name="load_basis">
            ${LOAD_BASES.map((b) => `<option value="${b}">${b}</option>`).join("")}
          </select>
        </label>
        <label>Sets
          <input type="number" name="sets_count" min="1" max="10" value="3" />
        </label>
        <label>Load (lb)
          <input type="number" name="load" min="0" step="0.5" value="20" />
        </label>
        <label>Target reps
          <input type="number" name="reps" min="1" max="100" value="10" />
        </label>
        <div class="btn-row" style="grid-column:1/-1">
          <button type="submit" class="btn primary">Add to Session</button>
        </div>
      </form>
    </details>
  `;

  const finishCard = state.showStopEarlyForm
    ? `
      <form class="card" data-form="finish-workout" data-early="1">
        <h2>Stop Workout Early</h2>
        <p>Choose why you are stopping early. If you stop because of pain or symptoms, that note stays flagged until the area feels good again.</p>
        <div class="form-grid">
          <label>Stop reason *
            <select name="stop_reason" required>
              ${STOP_REASONS.map((r) => `<option value="${r}">${r}</option>`).join("")}
            </select>
          </label>
          <label>Session RPE (1–10, optional)
            <select name="session_rpe" aria-label="Session RPE (1-10, optional)">${renderRpeOptions(null, { optional: true })}</select>
          </label>
          <label style="grid-column:1/-1">Notes (optional)
            <input type="text" name="notes" placeholder="How did it feel?" />
          </label>
        </div>
        <div class="btn-row">
          <button type="submit" class="btn danger">Save &amp; End Early</button>
          <button type="button" class="btn" data-action="cancel-stop-early">Cancel</button>
        </div>
      </form>
    `
    : `
      <form class="card" data-form="finish-workout" data-early="0">
        <h2>Finish Workout</h2>
        <div class="form-grid">
          <label>Session RPE (1–10, optional)
            <select name="session_rpe" aria-label="Session RPE (1-10, optional)">${renderRpeOptions(null, { optional: true })}</select>
          </label>
          <label>Notes (optional)
            <input type="text" name="notes" placeholder="Session notes…" />
          </label>
        </div>
        <div class="btn-row">
          <button type="submit" class="btn primary big-cta">End Workout &amp; Save</button>
          <button type="button" class="btn danger" data-action="open-stop-early">Stop Early</button>
        </div>
      </form>
    `;

  return `
    <div class="card">
      <div class="row-between">
        <div>
          <span class="badge soft">${escapeHtml(session.log.kind)} · ${escapeHtml(session.log.date)}</span>
          <h2 style="margin-top:6px">Live Workout Logging</h2>
        </div>
      </div>
    </div>
    ${warmupCard}
    ${movementCards.join("")}
    ${cardioCard}
    ${addMovementForm}
    ${finishCard}
  `;
}

/** CL-24 / CL-25: compact rest timer rendered inside the sticky app header. */
export function renderRestTimerBar(state: AppState): string {
  const t = state.restTimer;
  const session = state.activeSession;
  const current = session?.movements.find((m) => m.movement.id === t.movementId);
  const label = current ? escapeHtml(current.movement.movement_name) : "Rest";
  return `
    <div class="rest-timer-bar" data-rest-timer>
      <div class="rest-timer-main">
        <div class="rest-timer-label">
          <span class="param-key">Rest Timer</span>
          <span class="rest-timer-movement">${label}</span>
        </div>
        <div class="timer-display">${formatRestTime(t.remainingSec)}</div>
      </div>
      <div class="rest-timer-controls">
        <button class="btn small primary" data-action="timer-toggle">${t.running ? "Pause" : "Start"}</button>
        <button class="btn small" data-action="timer-adjust" data-delta="-15" aria-label="Subtract 15 seconds">−15s</button>
        <button class="btn small" data-action="timer-adjust" data-delta="15" aria-label="Add 15 seconds">+15s</button>
        <button class="btn small" data-action="timer-reset" title="Reset to prescribed rest">Reset ${formatRestTime(
          t.prescribedSec
        )}</button>
      </div>
    </div>
  `;
}

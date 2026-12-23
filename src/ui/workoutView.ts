import { getLastMovementRecord } from "../catalog/catalog.ts";
import { getSessionCardio, getSessionWarmup } from "../logging/logger.ts";
import { BODY_AREAS, LOAD_BASES, STOP_REASONS, type BodyArea, type LoadBasis } from "../db/enums.ts";
import { BODY_AREA_LABELS } from "../injuries/injuries.ts";
import { brandMark, checkButton, emptyState, overflowMenu, ratingRadioStrip } from "./components.ts";
import { icon, iconBadge, type IconName } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, formatRestTime, type AppState } from "./state.ts";
import { formatRpe, renderRpeOptions } from "../rpe.ts";
import { loadPrBadgeIndex } from "../services/personalRecords.ts";
import {
  isMovementComplete,
  movementProgress,
  nextIncompleteMovementId,
  resolveExpandedMovementId
} from "./workoutAccordion.ts";

const LOAD_BASIS_LABELS: Record<LoadBasis, string> = {
  per_hand: "Per hand",
  total: "Total weight",
  bodyweight: "Bodyweight"
};

/** P24: one-row warm-up or cardio entry with a round check button. */
function compactSessionRow(row: {
  attrs: string;
  iconName: IconName;
  title: string;
  sub: string;
  done: boolean;
  label: string;
  action: string;
  logId: number | undefined;
}): string {
  return `
    <div class="card compact-row" ${row.attrs}>
      ${iconBadge(row.iconName)}
      <div class="compact-row-text">
        <strong>${escapeHtml(row.title)}</strong>
        <span class="param-key">${escapeHtml(row.sub)}</span>
      </div>
      ${checkButton(row.done, row.label, `data-action="${row.action}" data-log-id="${row.logId}" aria-pressed="${row.done ? "true" : "false"}"`)}
    </div>
  `;
}

export async function renderWorkoutView(state: AppState): Promise<string> {
  const session = state.activeSession;
  if (!session) {
    return `
      <div class="card">
        ${emptyState("No Active Workout", "Start today's workout, a fallback workout, or an unplanned workout from Home.")}
        <button class="btn primary big-cta" data-nav="home">Go to Home</button>
      </div>
    `;
  }

  const expandedId = resolveExpandedMovementId(state.workoutAccordion, session);
  // CL-62: prior-session PR baselines, so completed working sets that beat a previous best get a subtle PR pill.
  const prBadges = await loadPrBadgeIndex(state.db);
  // CL-58: planned initial warm-up opener shown above Exercise 1.
  const warmupState = session.log.id !== undefined ? await getSessionWarmup(state.db, session.log.id) : null;
  const warmupCard = warmupState?.warmup
    ? compactSessionRow({
        attrs: "data-workout-warmup",
        iconName: "flame",
        title: `${warmupState.warmup.equipment_name} · ${warmupState.warmup.minutes} min`,
        sub: warmupState.done ? "✓ Warm-up done" : "Warm-up at an easy pace, not counted as cardio",
        done: warmupState.done,
        label: warmupState.done ? "Undo Warm-up Done" : "Mark Warm-up Done",
        action: "complete-warmup",
        logId: session.log.id
      })
    : "";

  const cardioState = session.log.id !== undefined ? await getSessionCardio(state.db, session.log.id) : null;
  const cardioCard = cardioState?.cardio
    ? compactSessionRow({
        attrs: "data-workout-cardio",
        iconName: "heart",
        title: `${cardioState.cardio.equipment_name} · ${cardioState.cardio.minutes} min`,
        sub: cardioState.done ? "✓ Cardio done" : `Cardio at ${cardioState.cardio.effort} effort`,
        done: cardioState.done,
        label: cardioState.done ? "Undo Cardio Done" : "Mark Cardio Done",
        action: "complete-cardio",
        logId: session.log.id
      })
    : "";

  const movementCards: string[] = [];
  for (const item of session.movements) {
    const { movement, sets, prescribed } = item;
    const lastRec = await getLastMovementRecord(state.db, movement.movement_key);
    const lastHint = lastRec
      ? `Last time (${formatFriendlyDate(lastRec.date)}): ${lastRec.load_basis === "bodyweight" ? "BW" : `${lastRec.top_load} lb`}`
      : "No prior history";

    const mainBasis: LoadBasis = (sets.find((s) => s.set_type !== "warmup") ?? sets[0])?.load_basis ?? "total";
    const setsHtml = sets
      .map((s) => {
        const isWarmup = s.set_type === "warmup";
        const painSection = s.pain_flag
          ? `
          <div class="pain-row">
            <span class="param-key"><strong>Pain flagged.</strong> Stays until you rate this area 9 or 10.</span>
            ${ratingRadioStrip(`pain-${s.client_uuid}`, s.pain_rating ?? 5, `Set ${s.set_number} feel-good rating`, `data-set-pain-rating="${s.client_uuid}"`)}
          </div>
        `
          : "";

        return `
          <div class="set-row ${s.completed ? "set-done" : ""} ${isWarmup ? "set-warmup" : ""}" data-set-uuid="${s.client_uuid}">
            <div class="set-inputs">
              <span class="set-num" aria-label="Set ${s.set_number}">${s.set_number}</span>
              <input type="number" inputmode="decimal" step="0.5" min="0" value="${s.load}" data-set-load="${s.client_uuid}" aria-label="Set ${s.set_number} load" />
              <input type="number" inputmode="numeric" step="1" min="0" max="100" value="${s.reps}" data-set-reps="${s.client_uuid}" aria-label="Set ${s.set_number} reps" />
              <select data-set-rpe="${s.client_uuid}" aria-label="Set ${s.set_number} RPE, 1 to 10">${renderRpeOptions(s.rpe)}</select>
              ${checkButton(
                s.completed,
                s.completed ? `Update set ${s.set_number}` : `Mark set ${s.set_number} done`,
                `data-action="save-set" data-uuid="${s.client_uuid}" data-mov-id="${movement.id}"`
              )}
            </div>
            <div class="set-meta">
              <span class="param-key" data-set-type="${s.set_type}">${
                isWarmup ? "Warm-up" : s.set_type === "working" ? "Working" : s.set_type === "backoff" ? "Back-off" : escapeHtml(s.set_type)
              }</span>
              ${s.load_basis !== mainBasis ? `<span class="param-key">${LOAD_BASIS_LABELS[s.load_basis]}</span>` : ""}
              ${prBadges.prSetUuids.has(s.client_uuid) ? '<span class="pr-pill" data-pr-badge title="Beat a previous best">PR</span>' : ""}
              <span class="set-hint" aria-live="polite">Tap ✓ to save</span>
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

    const openForm = state.movementForm?.movementId === movement.id ? state.movementForm?.kind : null;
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
              <span class="set-dots" aria-hidden="true">${sets
                .map((s) => `<i class="${s.set_type === "warmup" ? "warm " : ""}${s.completed ? "done" : ""}"></i>`)
                .join("")}</span>
            </span>
            <span class="accordion-status">
              <span class="badge ${progress.done && !movement.skipped ? "ok" : "soft"}" data-sets-progress>${escapeHtml(
                progress.label
              )}</span>
              ${movement.too_easy ? '<span class="badge override">Too Easy</span>' : ""}
              ${icon("chevron", "row-chevron")}
            </span>
          </button>
        </h3>
        <div class="accordion-panel" id="${panelId}" role="region" aria-labelledby="${headerId}" ${expanded ? "" : "hidden"}>
        <div class="card-head accordion-detail">
          <div>
            <div class="param-key">${escapeHtml(lastHint)}</div>
            ${
              movement.substituted_for_key
                ? `<div class="param-key">Substituted for: ${escapeHtml(movement.substituted_for_key)}</div>`
                : ""
            }
            ${
              movement.pain_flag_area
                ? `<div class="param-key">Pain area: ${escapeHtml(BODY_AREA_LABELS[movement.pain_flag_area as BodyArea] ?? movement.pain_flag_area)}${
                    movement.pain_rating ? ` · ${movement.pain_rating}/10` : ""
                  }</div>`
                : ""
            }
          </div>
          ${overflowMenu(`movement-${movement.id}`, `Options for ${movement.movement_name}`, [
            { label: movement.too_easy ? "Unmark Too Easy" : "Too Easy", action: "toggle-too-easy", data: { "mov-id": movement.id } },
            { label: movement.skipped ? "Unskip" : "Skip", action: "toggle-skip", data: { "mov-id": movement.id } },
            { label: "Substitute", action: "open-movement-form", data: { "mov-id": movement.id, kind: "substitute" } },
            { label: "Log Pain Area", action: "open-movement-form", data: { "mov-id": movement.id, kind: "pain" } }
          ])}
        </div>

        <form data-form="substitute-mov" data-mov-id="${movement.id}" class="mov-form" ${openForm === "substitute" ? "" : "hidden"}>
          <input type="text" name="substitute_name" required placeholder="Replacement movement" aria-label="Replacement movement name" />
          <button type="submit" class="btn small primary">Substitute</button>
          <button type="button" class="btn small" data-action="close-movement-form">Cancel</button>
        </form>
        <form data-form="mov-pain" data-mov-id="${movement.id}" class="mov-form" ${openForm === "pain" ? "" : "hidden"}>
          <select name="pain_flag_area" aria-label="Pain area">
            <option value="">Body area…</option>
            ${BODY_AREAS.map(
              (a) =>
                `<option value="${a}" ${movement.pain_flag_area === a ? "selected" : ""}>${escapeHtml(
                  BODY_AREA_LABELS[a]
                )}</option>`
            ).join("")}
          </select>
          ${ratingRadioStrip("pain_rating", movement.pain_rating, "How the area feels, 1 worst to 10 fully recovered")}
          <span class="param-key" style="width:100%">1 = worst, 10 = fully recovered</span>
          <button type="submit" class="btn small primary">Save Pain</button>
          <button type="button" class="btn small" data-action="close-movement-form">Cancel</button>
        </form>

        <div class="set-inputs set-columns" aria-hidden="true">
          <span></span><span>${mainBasis === "total" ? "Load" : LOAD_BASIS_LABELS[mainBasis]}</span><span>Reps</span><span>RPE</span><span></span>
        </div>
        <div class="sets-stack" style="margin-top:4px">${setsHtml}</div>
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
            ${LOAD_BASES.map((b) => `<option value="${b}">${LOAD_BASIS_LABELS[b]}</option>`).join("")}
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
          <label>Session RPE
            <select name="session_rpe" aria-label="Session RPE, 1 to 10">${renderRpeOptions(null, { optional: true })}</select>
          </label>
          <label style="grid-column:1/-1">Notes
            <input type="text" name="notes" placeholder="Optional: how did it feel?" />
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
          <label>Session RPE
            <select name="session_rpe" aria-label="Session RPE, 1 to 10">${renderRpeOptions(null, { optional: true })}</select>
          </label>
          <label>Notes
            <input type="text" name="notes" placeholder="Optional session notes" />
          </label>
        </div>
        <div class="btn-row">
          <button type="submit" class="btn primary big-cta">End Workout &amp; Save</button>
        </div>
        <button type="button" class="link-btn" data-action="open-stop-early">Stop Early</button>
      </form>
    `;

  const total = session.movements.length;
  const doneCount = session.movements.filter(isMovementComplete).length;

  return `
    <div class="workout-line" data-workout-progress>
      ${brandMark("sm")}
      <span><strong>${escapeHtml(session.log.kind)}</strong> <span class="muted">${escapeHtml(formatFriendlyDate(session.log.date))}</span></span>
      <span class="muted">${doneCount} of ${total} exercise${total === 1 ? "" : "s"} done</span>
      <div class="progress-track" aria-hidden="true"><div class="progress-fill" style="width:${total === 0 ? 0 : Math.round((doneCount / total) * 100)}%"></div></div>
    </div>
    ${warmupCard}
    ${movementCards.join("")}
    ${cardioCard}
    ${addMovementForm}
    ${finishCard}
  `;
}

/** Dash offset for the countdown ring: 0 is a full ring, 100 is empty. */
export function restRingOffset(remainingSec: number, totalSec: number): number {
  if (totalSec <= 0) return 100;
  return Math.round((1 - Math.min(1, Math.max(0, remainingSec / totalSec))) * 1000) / 10;
}

/** CL-24 / CL-25: floating glass rest timer attached to the sticky app header. */
export function renderRestTimerBar(state: AppState): string {
  const t = state.restTimer;
  const session = state.activeSession;
  const current = session?.movements.find((m) => m.movement.id === t.movementId);
  const label = current ? escapeHtml(current.movement.movement_name) : "Current set";
  return `
    <div class="rest-timer-bar glass" data-rest-timer role="group" aria-label="Rest timer">
      <div class="timer-ring">
        <svg viewBox="0 0 60 60" aria-hidden="true">
          <circle class="ring-track" cx="30" cy="30" r="27"/>
          <circle class="ring-fill" cx="30" cy="30" r="27" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${restRingOffset(t.remainingSec, t.totalSec)}" data-rest-ring/>
        </svg>
        <div class="timer-display">${formatRestTime(t.remainingSec)}</div>
      </div>
      <div>
      <span class="rest-timer-title">Rest · <span class="rest-timer-movement">${label}</span></span>
      <div class="rest-timer-controls">
        <button class="btn small primary" data-action="timer-toggle">${t.running ? "Pause" : "Start"}</button>
        <button class="btn small" data-action="timer-adjust" data-delta="-15" aria-label="Subtract 15 seconds">−15s</button>
        <button class="btn small" data-action="timer-adjust" data-delta="15" aria-label="Add 15 seconds">+15s</button>
        <button class="btn small" data-action="timer-reset" title="Reset to prescribed rest">Reset ${formatRestTime(
          t.prescribedSec
        )}</button>
      </div>
      </div>
    </div>
  `;
}

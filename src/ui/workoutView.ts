/** Turns an internal movement key such as "dumbbell_romanian_deadlift" into "Dumbbell Romanian Deadlift". */
export function friendlyMovementName(key: string): string {
  return key
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

import { getLastMovementRecord, normalizeMovementKey } from "../catalog/catalog.ts";
import type { FullWorkoutSession } from "../logging/logger.ts";
import { BODY_AREAS, LOAD_BASES, STOP_REASONS, type BodyArea, type LoadBasis } from "../db/enums.ts";
import type { EquipmentRecord } from "../db/schema.ts";
import { isBarbell } from "../equipment/loads.ts";
import { BODY_AREA_LABELS } from "../injuries/injuries.ts";
import { checkButton, overflowMenu, ratingRadioStrip } from "./components.ts";
import { icon, iconBadge, type IconName } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, formatRestTime, type AppState } from "./state.ts";
import { formatRpe, renderRpeOptions } from "../rpe.ts";
import { renderWorkoutLauncher } from "./workoutLauncher.ts";
import { loadPrBadgeIndex } from "../services/personalRecords.ts";
import {
  ADD_KEY,
  FINISH_KEY,
  PHASE_LABELS,
  nextCard,
  overviewPhase,
  stagePhase,
  type WorkoutPhase,
  phaseCards,
  phaseProgress,
  resolveCardKey,
  wheelCards,
  type WheelCard
} from "./workoutWheel.ts";

const LOAD_BASIS_LABELS: Record<LoadBasis, string> = {
  per_hand: "Per hand",
  total: "Total weight",
  bodyweight: "Bodyweight"
};

type Entry = FullWorkoutSession["movements"][number];

/** How a load is counted: dumbbells one at a time, a barbell with its bar, anything else as shown on it. */
export function loadUnit(basis: LoadBasis, barbell: boolean): string {
  if (basis === "bodyweight") return "BW";
  if (basis === "per_hand") return "lb each";
  return barbell ? "lb total (incl. bar)" : "lb";
}

/** Logged equipment first. The name decides for movements added by hand or without equipment. */
export function usesBarbell(entry: Pick<Entry, "movement" | "equipment_used">, equipment: readonly EquipmentRecord[]): boolean {
  const used = new Set((entry.equipment_used ?? []).map(normalizeMovementKey));
  if (equipment.some((e) => used.has(normalizeMovementKey(e.name)) && isBarbell(e))) return true;
  return /\bbarbell\b/i.test(entry.movement.movement_name);
}

const SET_KIND: Record<string, string> = { warmup: "Warm-up", working: "Working", backoff: "Back-off" };

function setRow(set: Entry["sets"][number], movementId: number | undefined, isPr: boolean): string {
  const n = set.set_number;
  const uuid = set.client_uuid;
  const isWarmup = set.set_type === "warmup";
  const bodyweight = set.load_basis === "bodyweight";
  return `
    <div class="set-row ${set.completed ? "set-done" : ""} ${isWarmup ? "set-warmup" : ""}" data-set-uuid="${uuid}">
      <div class="set-inputs">
        <span class="set-label">
          <span class="set-num" aria-label="Set ${n}">${n}</span>
          <span class="set-kind" data-set-type="${set.set_type}">${SET_KIND[set.set_type] ?? escapeHtml(set.set_type)}</span>
          ${isPr ? '<span class="pr-pill" data-pr-badge title="Beat a previous best">PR</span>' : ""}
          <span class="set-hint" aria-live="polite">Tap ✓</span>
        </span>
        <input type="number" inputmode="decimal" step="0.5" min="0" value="${bodyweight && set.load === 0 ? "" : set.load}" ${
          bodyweight ? 'placeholder="BW"' : ""
        } data-set-load="${uuid}" aria-label="Set ${n} load, ${bodyweight ? "added pounds" : "pounds"}" />
        <input type="number" inputmode="numeric" step="1" min="0" max="100" value="${set.reps}" data-set-reps="${uuid}" aria-label="Set ${n} reps" />
        <span class="rpe-cell"><select data-set-rpe="${uuid}" aria-label="Set ${n} RPE, 1 to 10">${renderRpeOptions(set.rpe)}</select><b aria-hidden="true">${set.rpe === null ? 7 : formatRpe(set.rpe)}</b></span>
        <label class="pain-toggle" title="Pain on this set">
          <input type="checkbox" ${set.pain_flag ? "checked" : ""} data-set-pain="${uuid}" aria-label="Pain on set ${n}" />
          ${icon("bandage")}
        </label>
        ${checkButton(
          set.completed,
          set.completed ? `Set ${n} done. Tap to undo, or to save a change` : `Mark set ${n} done`,
          `data-action="save-set" data-uuid="${uuid}" data-mov-id="${movementId}" aria-pressed="${set.completed}"`
        )}
      </div>
      ${
        set.pain_flag
          ? `<div class="pain-row">
              <span class="param-key"><strong>Pain flagged.</strong> Stays until you rate this area 9 or 10.</span>
              ${ratingRadioStrip(`pain-${uuid}`, set.pain_rating ?? 5, `Set ${n} feel-good rating`, `data-set-pain-rating="${uuid}"`)}
            </div>`
          : ""
      }
    </div>`;
}

/** Names the card that comes next, and the phase when that changes. */
function nextLabel(card: WheelCard, next: WheelCard | null): string {
  if (!next) return "";
  if (next.kind === "finish") return "Finish Workout";
  return next.phase !== card.phase ? `${PHASE_LABELS[next.phase]}: ${next.name}` : next.name;
}

const nextButton = (next: WheelCard, label: string, tone: "primary" | "" = "primary"): string =>
  `<button type="button" class="btn ${tone} wheel-next" data-action="wheel-go" data-card="${next.key}"><span>Next: ${escapeHtml(label)}</span>${icon("chevron")}</button>`;

async function movementCard(state: AppState, entry: Entry, card: WheelCard, next: WheelCard, prSets: ReadonlySet<string>): Promise<string> {
  const { movement, sets, prescribed } = entry;
  // "Last time" is a prior session only: never this session's own sets, even after going back to a finished lift.
  const [lastRec, equipment] = await Promise.all([
    getLastMovementRecord(state.db, movement.movement_key, { excludeLogId: state.activeSession?.log.id ?? null }),
    state.db.getAll("equipment")
  ]);
  const last = lastRec
    ? `Last time (${formatFriendlyDate(lastRec.date)}): ${lastRec.load_basis === "bodyweight" ? "BW" : `${lastRec.top_load} lb`}`
    : "No prior history";
  const mainBasis: LoadBasis = (sets.find((s) => s.set_type !== "warmup") ?? sets[0])?.load_basis ?? "total";
  const unit = loadUnit(mainBasis, usesBarbell(entry, equipment));
  const target = `${sets.length} set${sets.length === 1 ? "" : "s"}${
    prescribed ? ` · ${prescribed.rep_min}–${prescribed.rep_max} reps @ RPE ${formatRpe(prescribed.rpe_target)}` : ""
  }`;
  const facts = [
    last,
    movement.substituted_for_key ? `Substituted for: ${friendlyMovementName(movement.substituted_for_key)}` : "",
    movement.pain_flag_area
      ? `Pain area: ${BODY_AREA_LABELS[movement.pain_flag_area as BodyArea] ?? movement.pain_flag_area}${
          movement.pain_rating ? ` · ${movement.pain_rating}/10` : ""
        }`
      : ""
  ].filter(Boolean);
  const openForm = state.movementForm?.movementId === movement.id ? state.movementForm?.kind : null;
  const left = sets.filter((s) => !s.completed).length;
  const label = nextLabel(card, next);

  return `
    <article class="card wheel-card ${movement.skipped ? "skipped-card" : ""} ${sets.length > 5 ? "is-dense" : ""}" data-wheel-card="${card.key}" data-movement-card="${movement.id}">
      <div class="wheel-head">
        <div>
          <h2 data-card-title tabindex="-1">${escapeHtml(movement.movement_name)}</h2>
          <p class="wheel-target">${escapeHtml(target)}</p>
          <p class="param-key">${escapeHtml(facts.join(" · "))}</p>
        </div>
        <span class="wheel-badges">
          ${movement.skipped ? '<span class="badge soft">Skipped</span>' : ""}
          ${movement.too_easy ? '<span class="badge override">Too Easy</span>' : ""}
          ${overflowMenu(`movement-${movement.id}`, `Options for ${movement.movement_name}`, [
            { label: movement.too_easy ? "Unmark Too Easy" : "Too Easy", action: "toggle-too-easy", data: { "mov-id": movement.id } },
            { label: movement.skipped ? "Unskip" : "Skip", action: "toggle-skip", data: { "mov-id": movement.id } },
            { label: "Substitute", action: "open-movement-form", data: { "mov-id": movement.id, kind: "substitute" } },
            { label: "Log Pain Area", action: "open-movement-form", data: { "mov-id": movement.id, kind: "pain" } }
          ])}
        </span>
      </div>
      <div class="wheel-body">
        <form data-form="substitute-mov" data-mov-id="${movement.id}" class="mov-form" ${openForm === "substitute" ? "" : "hidden"}>
          <input type="text" name="substitute_name" required placeholder="Replacement movement" aria-label="Replacement movement name" />
          <button type="submit" class="btn small primary">Substitute</button>
          <button type="button" class="btn small" data-action="close-movement-form">Cancel</button>
        </form>
        <form data-form="mov-pain" data-mov-id="${movement.id}" class="mov-form" ${openForm === "pain" ? "" : "hidden"}>
          <select name="pain_flag_area" aria-label="Pain area">
            <option value="">Body area…</option>
            ${BODY_AREAS.map(
              (a) => `<option value="${a}" ${movement.pain_flag_area === a ? "selected" : ""}>${escapeHtml(BODY_AREA_LABELS[a])}</option>`
            ).join("")}
          </select>
          ${ratingRadioStrip("pain_rating", movement.pain_rating, "How the area feels, 1 worst to 10 fully recovered")}
          <span class="param-key" style="width:100%">1 = worst, 10 = fully recovered</span>
          <button type="submit" class="btn small primary">Save Pain</button>
          <button type="button" class="btn small" data-action="close-movement-form">Cancel</button>
        </form>
        <div class="sets-wrap">
          <div class="set-inputs set-columns" aria-hidden="true">
            ${unit.length > 8 ? "" : "<span>Set</span>"}<span class="${unit.length > 8 ? "load-wide" : ""}" data-load-unit>${unit}</span><span>Reps</span><span>RPE</span><span>Pain</span><span></span>
          </div>
          <div class="sets-stack">${sets.map((s) => setRow(s, movement.id, prSets.has(s.client_uuid))).join("")}</div>
        </div>
      </div>
      <div class="wheel-foot">
        ${
          left > 0 && !movement.skipped
            ? `<button type="button" class="btn wheel-next" data-action="complete-sets" data-mov-id="${movement.id}"><span>Complete ${left} Set${left === 1 ? "" : "s"} &amp; Next</span>${icon("chevron")}</button>`
            : nextButton(next, label)
        }
      </div>
    </article>`;
}

/** A warm-up drill, a cool-down stretch or the cardio finisher: what to do, how much, one big button. */
function simpleCard(opts: {
  card: WheelCard;
  next: WheelCard;
  attrs: string;
  iconName: IconName;
  amount: string;
  cue: string;
  extra: string;
  doneLabel: string;
  undoLabel: string;
  action: string;
  canSkip: boolean;
}): string {
  const { card, next } = opts;
  const at = card.index === undefined ? "" : ` data-index="${card.index}" data-phase="${card.phase}"`;
  const open = card.status === "open";
  return `
    <article class="card wheel-card wheel-simple ${card.status === "skipped" ? "skipped-card" : ""}" data-wheel-card="${card.key}" ${opts.attrs}>
      <div class="wheel-body">
        ${iconBadge(opts.iconName)}
        <h2 data-card-title tabindex="-1">${escapeHtml(card.name)}</h2>
        <p class="wheel-amount">${escapeHtml(opts.amount)}</p>
        ${opts.cue ? `<p class="wheel-cue">${escapeHtml(opts.cue)}</p>` : ""}
        ${opts.extra ? `<p class="param-key">${escapeHtml(opts.extra)}</p>` : ""}
        ${open ? "" : `<p class="wheel-state ${card.status}">${card.status === "done" ? "✓ Done" : "Skipped"}</p>`}
      </div>
      <div class="wheel-foot">
        ${
          open
            ? `<button type="button" class="btn primary wheel-next" data-action="${opts.action}"${at}><span>${escapeHtml(opts.doneLabel)}</span>${icon("check")}</button>
               ${opts.canSkip ? `<button type="button" class="link-btn" data-action="skip-phase-movement"${at}>Skip</button>` : ""}`
            : `${nextButton(next, nextLabel(card, next))}
               <button type="button" class="link-btn" data-action="${card.status === "done" ? opts.action : "skip-phase-movement"}"${at}>${
                 card.status === "done" ? escapeHtml(opts.undoLabel) : "Unskip"
               }</button>`
        }
      </div>
    </article>`;
}

function addCard(): string {
  return `
    <article class="card wheel-card" data-wheel-card="${ADD_KEY}">
      <div class="wheel-head"><h2 data-card-title tabindex="-1">Add Movement</h2></div>
      <form data-form="add-session-movement" class="wheel-body form-grid">
        <label style="grid-column:1/-1">Movement name *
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
    </article>`;
}

function finishCard(state: AppState): string {
  return state.showStopEarlyForm
    ? `
      <form class="card wheel-card" data-wheel-card="${FINISH_KEY}" data-form="finish-workout" data-early="1">
        <h2 data-card-title tabindex="-1">Stop Workout Early</h2>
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
      <form class="card wheel-card" data-wheel-card="${FINISH_KEY}" data-form="finish-workout" data-early="0">
        <h2 data-card-title tabindex="-1">Finish Workout</h2>
        <p>Everything you checked off is saved with this workout.</p>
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
}

/** A finished phase, opened from its pill: every card in it, with how each one went. */
function overviewCard(phase: WorkoutPhase, list: readonly WheelCard[], next: WheelCard | null): string {
  const word: Record<WheelCard["status"], string> = { done: "Done", skipped: "Skipped", open: "" };
  const done = list.filter((c) => c.status === "done").length;
  return `
    <article class="card wheel-card wheel-overview" data-wheel-card="overview:${phase}" data-phase-overview="${phase}">
      <div class="wheel-body">
        <h2 data-card-title tabindex="-1">${PHASE_LABELS[phase]} Overview</h2>
        <p class="param-key">${done} of ${list.length} done. Tap one to look back at it.</p>
        <div class="wheel-overview-list">
          ${list
            .map(
              (c) => `
          <button type="button" class="wheel-option ${c.status}" data-action="wheel-go" data-card="${c.key}">
            <span class="wheel-dot" aria-hidden="true">${c.status === "done" ? icon("check") : c.status === "skipped" ? "–" : ""}</span>
            <span class="wheel-option-name">${escapeHtml(c.name)}</span>
            <span class="param-key">${escapeHtml(word[c.status] || c.detail)}</span>
          </button>`
            )
            .join("")}
        </div>
      </div>
      ${next ? `<div class="wheel-foot">${nextButton(next, next.kind === "finish" ? "Finish Workout" : next.phase !== phase ? `${PHASE_LABELS[next.phase]}: ${next.name}` : next.name)}</div>` : ""}
    </article>`;
}

function selectorPanel(cards: readonly WheelCard[], onStage: string): string {
  const word: Record<WheelCard["status"], string> = { done: "Done", skipped: "Skipped", open: "" };
  return `
    <div class="wheel-panel glass" id="wheel-panel" role="listbox" aria-label="Go to a movement">
      ${cards
        .map(
          (c) => `
        <button type="button" role="option" class="wheel-option ${c.status}" data-action="wheel-go" data-card="${c.key}" aria-selected="${c.key === onStage}">
          <span class="wheel-dot" aria-hidden="true">${c.status === "done" ? icon("check") : c.status === "skipped" ? "–" : ""}</span>
          <span class="wheel-option-name">${escapeHtml(c.name)}</span>
          <span class="param-key">${escapeHtml(word[c.status] || c.detail)}</span>
        </button>`
        )
        .join("")}
    </div>`;
}

export async function renderWorkoutView(state: AppState): Promise<string> {
  const session = state.activeSession;
  if (!session) return renderWorkoutLauncher(state);

  const wheel = state.workoutWheel;
  const cards = wheelCards(session);
  const key = resolveCardKey(wheel, session);
  const card = cards.find((c) => c.key === key);
  const next = nextCard(cards, key);
  const overview = overviewPhase(key);
  const phase = stagePhase(cards, key);
  const inPhase = phaseCards(cards, phase);
  const at = inPhase.findIndex((c) => c.key === key);
  const title = state.showStopEarlyForm ? "Stop Early" : overview ? `${PHASE_LABELS[overview]} Overview` : (card?.name ?? "Add Movement");

  let stage: string;
  if (state.showStopEarlyForm || card?.kind === "finish") {
    stage = finishCard(state);
  } else if (overview) {
    stage = overviewCard(overview, inPhase, next);
  } else if (!card || !next) {
    stage = addCard();
  } else if (card.kind === "movement") {
    // CL-62: prior-session PR baselines, so sets that beat a previous best get a small PR pill.
    const { prSetUuids } = await loadPrBadgeIndex(state.db);
    stage = await movementCard(state, session.movements.find((m) => m.movement.id === card.movementId)!, card, next, prSetUuids);
  } else if (card.kind === "cardio") {
    const cardio = session.phases.cardio!;
    stage = simpleCard({
      card, next, attrs: "data-workout-cardio", iconName: "heart",
      amount: `${cardio.minutes} min`, cue: `Cardio at ${cardio.effort} effort`, extra: "",
      doneLabel: "Mark Cardio Done", undoLabel: "Undo Cardio Done", action: "complete-cardio", canSkip: false
    });
  } else {
    const item = card.phase === "warmup" ? session.phases.warmup[card.index!]! : session.phases.cooldown[card.index!]!;
    const primer = "primer" in item && item.primer === true;
    stage = simpleCard({
      card, next, attrs: primer ? "data-workout-warmup" : "",
      iconName: card.phase === "warmup" ? "flame" : "body",
      amount: item.duration_or_reps, cue: item.cue ?? "",
      extra: primer ? "Not counted as cardio" : "equipment" in item && item.equipment ? `Uses: ${item.equipment}` : "",
      doneLabel: primer ? "Mark Warm-up Done" : "Done",
      undoLabel: primer ? "Undo Warm-up Done" : "Undo",
      action: "complete-phase-movement", canSkip: true
    });
  }

  return `
    <div class="workout-page" data-workout-page>
      <div class="phase-pills" role="group" aria-label="Workout phases" data-workout-progress>
        ${phaseProgress(cards)
          .map(
            (p) => `<button type="button" class="phase-pill ${p.done ? "is-done" : ""}" data-action="wheel-phase" data-phase="${p.phase}" aria-pressed="${p.phase === phase}">
              ${p.done ? icon("check") : ""}<span>${PHASE_LABELS[p.phase]}</span><span class="phase-count">${p.handled}/${p.total}</span>
            </button>`
          )
          .join("")}
      </div>
      <div class="wheel-bar">
        <div class="wheel-segments" aria-hidden="true">${inPhase
          .map((c) => `<i class="${c.key === key ? "on" : ""} ${c.status}"><b style="width:${Math.round(c.progress * 100)}%"></b></i>`)
          .join("")}</div>
        <button type="button" class="wheel-select" data-action="wheel-toggle" aria-haspopup="listbox" aria-expanded="${wheel?.selectorOpen ? "true" : "false"}" aria-controls="wheel-panel">
          ${at >= 0 && !state.showStopEarlyForm ? `<span class="wheel-count">${at + 1} of ${inPhase.length} ·</span>` : ""}<strong>${escapeHtml(title)}</strong><span aria-hidden="true">▾</span>
        </button>
        ${overflowMenu("workout", "Workout options", [
          { label: "Add Movement", action: "wheel-go", data: { card: ADD_KEY } },
          { label: "Finish Workout", action: "wheel-go", data: { card: FINISH_KEY } },
          { label: "Stop Early", action: "open-stop-early", danger: true }
        ])}
        ${wheel?.selectorOpen ? selectorPanel(phaseCards(cards, phase).concat(phase === cards[cards.length - 1]!.phase ? cards.slice(-1) : []), key) : ""}
      </div>
      <div class="wheel-stage" data-wheel-stage>
        ${stage}
        ${
          next && !state.showStopEarlyForm
            ? `<button type="button" class="card wheel-lip" data-wheel-lip data-action="wheel-go" data-card="${next.key}" aria-label="Skip ahead to ${escapeHtml(next.name)}"><span>${escapeHtml(next.name)}</span></button>`
            : ""
        }
      </div>
    </div>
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
  const current = t.hold ? undefined : session?.movements.find((m) => m.movement.id === t.movementId);
  const label = t.stageLabel && (t.hold || current) ? escapeHtml(t.stageLabel) : current ? escapeHtml(current.movement.movement_name) : "Current set";
  const kind = t.hold ? "Hold" : "Rest";
  return `
    <div class="rest-timer-bar glass" data-rest-timer role="group" aria-label="${kind} timer">
      <div class="timer-ring">
        <svg viewBox="0 0 60 60" aria-hidden="true">
          <circle class="ring-track" cx="30" cy="30" r="27"/>
          <circle class="ring-fill" cx="30" cy="30" r="27" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${restRingOffset(t.remainingSec, t.totalSec)}" data-rest-ring/>
        </svg>
        <div class="timer-display">${formatRestTime(t.remainingSec)}</div>
      </div>
      <div>
      <span class="rest-timer-title">${kind} · <span class="rest-timer-movement">${label}</span></span>
      <div class="rest-timer-controls">
        <button class="btn small primary" data-action="timer-toggle">${t.running ? "Pause" : "Start"}</button>
        <button class="btn small" data-action="timer-adjust" data-delta="-15" aria-label="Subtract 15 seconds">−15s</button>
        <button class="btn small" data-action="timer-adjust" data-delta="15" aria-label="Add 15 seconds">+15s</button>
        <button class="btn small" data-action="timer-reset" title="${t.hold ? "Reset to the stretch hold" : "Reset to prescribed rest"}">Reset ${formatRestTime(
          t.prescribedSec
        )}</button>
      </div>
      </div>
    </div>
  `;
}

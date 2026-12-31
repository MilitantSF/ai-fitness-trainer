import type { FullWorkoutSession, SessionPhases } from "../logging/logger.ts";

/**
 * The live workout as three phases of cards, with one card on stage at a time. Pure helpers: the
 * page (workoutView.ts), its handlers and the rest timer all read the same card list.
 */
export type WorkoutPhase = "warmup" | "workout" | "cooldown";
export type CardStatus = "done" | "skipped" | "open";

export interface WheelState {
  /** Workout log the card on stage belongs to. */
  logId: number | null;
  /** Key of the card on stage, or null to open on the first one that is not done. */
  key: string | null;
  selectorOpen: boolean;
}

export interface WheelCard {
  key: string;
  phase: WorkoutPhase;
  kind: "warmup" | "movement" | "cardio" | "cooldown" | "finish" | "add";
  name: string;
  detail: string;
  status: CardStatus;
  /** Share of the card that is done, 0 to 1. */
  progress: number;
  movementId?: number;
  /** Position in the warm-up or cool-down list. */
  index?: number;
}

type Entry = FullWorkoutSession["movements"][number];

export const PHASES: readonly WorkoutPhase[] = ["warmup", "workout", "cooldown"];
export const PHASE_LABELS: Record<WorkoutPhase, string> = { warmup: "Warm-Up", workout: "Workout", cooldown: "Cool-Down" };
export const FINISH_KEY = "finish";
/** A finished phase opens on its overview (the list of its cards) instead of its first card. */
export const overviewKey = (phase: WorkoutPhase): string => `overview:${phase}`;
export function overviewPhase(key: string | null | undefined): WorkoutPhase | null {
  const phase = key?.startsWith("overview:") ? (key.slice("overview:".length) as WorkoutPhase) : null;
  return phase && PHASES.includes(phase) ? phase : null;
}
export const ADD_KEY = "add";

export function createWheelState(): WheelState {
  return { logId: null, key: null, selectorOpen: false };
}

export const movementKey = (id: number | undefined): string => `m:${id}`;

export function isMovementComplete(entry: Entry): boolean {
  return entry.movement.skipped || (entry.sets.length > 0 && entry.sets.every((s) => s.completed));
}

export interface MovementProgress {
  completed: number;
  total: number;
  done: boolean;
  label: string;
}

export function movementProgress(entry: Entry): MovementProgress {
  const total = entry.sets.length;
  const completed = entry.sets.filter((s) => s.completed).length;
  const done = total > 0 && completed === total;
  const label = entry.movement.skipped ? "Skipped" : done ? "Done" : `${completed}/${total} sets`;
  return { completed, total, done, label };
}

const EMPTY_PHASES: SessionPhases = { warmup: [], cardio: null, cardioDone: false, cooldown: [] };

/** Every card of the session in order. The finish card closes the last phase. */
export function wheelCards(session: FullWorkoutSession): WheelCard[] {
  const phases = session.phases ?? EMPTY_PHASES;
  const listCard = (phase: "warmup" | "cooldown") => (m: SessionPhases["cooldown"][number], index: number): WheelCard => {
    const status: CardStatus = m.done ? "done" : m.skipped ? "skipped" : "open";
    return {
      key: `${phase === "warmup" ? "w" : "c"}:${index}`,
      phase,
      kind: phase,
      name: m.name,
      detail: m.duration_or_reps,
      status,
      progress: status === "open" ? 0 : 1,
      index
    };
  };
  const cards: WheelCard[] = [
    ...phases.warmup.map(listCard("warmup")),
    ...session.movements.map((entry): WheelCard => {
      const progress = movementProgress(entry);
      return {
        key: movementKey(entry.movement.id),
        phase: "workout",
        kind: "movement",
        name: entry.movement.movement_name,
        detail: progress.label,
        status: entry.movement.skipped ? "skipped" : progress.done ? "done" : "open",
        progress: entry.movement.skipped ? 1 : progress.total === 0 ? 0 : progress.completed / progress.total,
        movementId: entry.movement.id
      };
    })
  ];
  if (phases.cardio) {
    cards.push({
      key: "cardio",
      phase: "workout",
      kind: "cardio",
      name: `Cardio · ${phases.cardio.equipment_name}`,
      detail: `${phases.cardio.minutes} min`,
      status: phases.cardioDone ? "done" : "open",
      progress: phases.cardioDone ? 1 : 0
    });
  }
  cards.push(...phases.cooldown.map(listCard("cooldown")));
  cards.push({
    key: FINISH_KEY,
    phase: phases.cooldown.length > 0 ? "cooldown" : "workout",
    kind: "finish",
    name: "Finish Workout",
    detail: "Rate it and save",
    status: "open",
    progress: 0
  });
  return cards;
}

/** Cards that count toward a phase: everything except the finish card. */
export function phaseCards(cards: readonly WheelCard[], phase: WorkoutPhase): WheelCard[] {
  return cards.filter((c) => c.phase === phase && c.kind !== "finish");
}

export interface PhaseProgress {
  phase: WorkoutPhase;
  handled: number;
  total: number;
  done: boolean;
}

/** One entry per phase that this session has. A stretching day has only the workout itself. */
export function phaseProgress(cards: readonly WheelCard[]): PhaseProgress[] {
  return PHASES.flatMap((phase) => {
    const list = phaseCards(cards, phase);
    if (list.length === 0 && phase !== "workout") return [];
    const handled = list.filter((c) => c.status !== "open").length;
    return [{ phase, handled, total: list.length, done: list.length > 0 && handled === list.length }];
  });
}

/**
 * Where a session opens, also after a reload: the first open card, counted from the latest phase
 * that has any progress, so an ignored warm-up never pulls the user back from the lifts.
 */
export function defaultCardKey(cards: readonly WheelCard[]): string {
  if (cards.every((c) => c.kind === "finish")) return ADD_KEY;
  const started = [...PHASES].reverse().find((p) => phaseCards(cards, p).some((c) => c.progress > 0));
  const from = started ? cards.findIndex((c) => c.phase === started) : 0;
  return (cards.slice(from).find((c) => c.status === "open") ?? cards[cards.length - 1]!).key;
}

/** The card on stage. Starts over for another session, or when the card is gone. */
export function resolveCardKey(wheel: WheelState | undefined, session: FullWorkoutSession): string {
  const cards = wheelCards(session);
  const logId = session.log.id ?? null;
  const overview = overviewPhase(wheel?.key);
  const known =
    wheel?.key === ADD_KEY ||
    cards.some((c) => c.key === wheel?.key) ||
    (overview !== null && phaseCards(cards, overview).length > 0);
  if (wheel && wheel.logId === logId && wheel.key && known) return wheel.key;
  const key = defaultCardKey(cards);
  if (wheel) Object.assign(wheel, { logId, key, selectorOpen: false });
  return key;
}

export function showCard(wheel: WheelState, session: FullWorkoutSession, key: string): void {
  Object.assign(wheel, { logId: session.log.id ?? null, key, selectorOpen: false });
  resolveCardKey(wheel, session);
}

/** Tapping a phase opens its first open card, or its overview when all of it is done. */
export function firstCardOfPhase(cards: readonly WheelCard[], phase: WorkoutPhase): string | null {
  const list = phaseCards(cards, phase);
  if (list.length > 0 && list.every((c) => c.status !== "open")) return overviewKey(phase);
  return (list.find((c) => c.status === "open") ?? list[0])?.key ?? null;
}

/** The phase on stage, including when its overview is showing. */
export function stagePhase(cards: readonly WheelCard[], key: string): WorkoutPhase {
  return overviewPhase(key) ?? cards.find((c) => c.key === key)?.phase ?? "workout";
}

/**
 * The card that rolls up next: what is left later in this phase, then what was passed over earlier
 * in it, then the phases after it, then the finish card. Null on the finish card itself.
 */
export function nextCard(cards: readonly WheelCard[], key: string): WheelCard | null {
  const finish = cards[cards.length - 1]!;
  if (key === finish.key) return null;
  const overview = overviewPhase(key);
  if (overview) {
    const after = PHASES.slice(PHASES.indexOf(overview) + 1);
    return cards.find((c) => after.includes(c.phase) && c.status === "open" && c.kind !== "finish") ?? finish;
  }
  const at = cards.findIndex((c) => c.key === key);
  const phase = cards[at]?.phase ?? "workout";
  const open = (c: WheelCard) => c.status === "open" && c.kind !== "finish" && c.key !== key;
  const after = PHASES.slice(PHASES.indexOf(phase) + 1);
  return (
    cards.find((c, i) => i > at && c.phase === phase && open(c)) ??
    cards.find((c) => c.phase === phase && open(c)) ??
    cards.find((c) => after.includes(c.phase) && open(c)) ??
    finish
  );
}

/** Movement on stage, which the rest timer follows. */
export function stageMovementId(wheel: WheelState | undefined, session: FullWorkoutSession): number | null {
  const key = resolveCardKey(wheel, session);
  return wheelCards(session).find((c) => c.key === key)?.movementId ?? null;
}

/** The card on stage, or null when the stage shows a phase overview or the Add Movement card. */
export function stageCard(wheel: WheelState | undefined, session: FullWorkoutSession): WheelCard | null {
  const key = resolveCardKey(wheel, session);
  return wheelCards(session).find((c) => c.key === key) ?? null;
}

export const ROLL_MS = 380;
export const FADE_MS = 150;
export const ROLL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
/** The waiting card: a lip of this size shows under the card on stage. styles/workout.css matches. */
export const LIP_SCALE = 0.94;
export const LIP_OPACITY = 0.45;

export interface RollPlan {
  duration: number;
  easing: string;
  outgoing: Keyframe[];
  incoming: Keyframe[];
  lip: Keyframe[];
}

/**
 * One turn of the wheel: the card on stage shrinks, rides up and fades while the waiting card grows
 * from its lip into place. Only transform and opacity move. Reduced motion gets a short cross-fade.
 */
export function rollPlan(travelPx: number, reducedMotion: boolean): RollPlan {
  if (reducedMotion) {
    return {
      duration: FADE_MS,
      easing: "linear",
      outgoing: [{ opacity: 1 }, { opacity: 0 }],
      incoming: [{ opacity: 0 }, { opacity: 1 }],
      lip: [{ opacity: 0 }, { opacity: LIP_OPACITY }]
    };
  }
  return {
    duration: ROLL_MS,
    easing: ROLL_EASING,
    outgoing: [
      { transform: "translateY(0) scale(1)", opacity: 1 },
      { transform: `translateY(${-Math.round(travelPx * 0.9)}px) scale(0.92)`, opacity: 0 }
    ],
    incoming: [
      { transform: `translateY(${Math.round(travelPx)}px) scale(${LIP_SCALE})`, opacity: LIP_OPACITY },
      { transform: "translateY(0) scale(1)", opacity: 1 }
    ],
    lip: [
      { transform: `translateY(40px) scale(${LIP_SCALE})`, opacity: 0 },
      { transform: `translateY(0) scale(${LIP_SCALE})`, opacity: LIP_OPACITY }
    ]
  };
}

/** Renders the next state, then rolls the old card out over the new one. */
export async function rollStage(root: HTMLElement, render: () => Promise<void>): Promise<void> {
  const old = root.querySelector<HTMLElement>("[data-wheel-card]");
  const height = old?.offsetHeight ?? 0;
  const ghost = old?.cloneNode(true) as HTMLElement | undefined;
  await render();
  const stage = root.querySelector<HTMLElement>("[data-wheel-stage]");
  const card = stage?.querySelector<HTMLElement>("[data-wheel-card]");
  if (!ghost || !stage || !card || typeof card.animate !== "function") return;

  // The copy is only a picture: no ids, form fields or actions that code or a screen reader could find.
  ghost.removeAttribute("data-wheel-card");
  ghost.querySelectorAll<HTMLElement>("*").forEach((el) => {
    for (const { name } of Array.from(el.attributes)) {
      if (name === "id" || name === "name" || name.startsWith("data-")) el.removeAttribute(name);
    }
  });
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.classList.add("wheel-ghost");
  ghost.style.height = height + "px";
  stage.append(ghost);
  stage.classList.add("is-rolling");

  const plan = rollPlan(card.offsetHeight, window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const timing: KeyframeAnimationOptions = { duration: plan.duration, easing: plan.easing, fill: "both" };
  const rolling = card.animate(plan.incoming, timing);
  ghost.animate(plan.outgoing, timing);
  const lip = stage.querySelector<HTMLElement>("[data-wheel-lip]")?.animate(plan.lip, timing);
  card.querySelector<HTMLElement>("[data-card-title]")?.focus({ preventScroll: true });
  try {
    await rolling.finished;
  } catch {
    // Another tap replaced the page mid-roll.
  }
  // Left in place, a finished animation keeps its transform and traps menus under later layers.
  rolling.cancel();
  lip?.cancel();
  ghost.remove();
  stage.classList.remove("is-rolling");
}

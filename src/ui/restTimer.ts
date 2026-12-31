import type { FullWorkoutSession } from "../logging/logger.ts";
import { stageCard } from "./workoutWheel.ts";
import type { WheelState } from "./workoutWheel.ts";
import type { RestTimerState } from "./state.ts";

export const DEFAULT_REST_SEC = 90;
export const REST_ADJUST_STEP_SEC = 15;
export const MIN_REST_SEC = 15;
export const MAX_REST_SEC = 600;

export function createRestTimerState(): RestTimerState {
  return {
    remainingSec: DEFAULT_REST_SEC,
    running: false,
    totalSec: DEFAULT_REST_SEC,
    intervalId: null,
    logId: null,
    movementId: null,
    prescribedSec: DEFAULT_REST_SEC
  };
}

/** The movement the user is currently working on: first non-skipped movement with an incomplete set, else the last movement. */
export function currentMovementId(session: FullWorkoutSession): number | null {
  const active = session.movements.find(
    (m) => !m.movement.skipped && m.sets.some((s) => !s.completed)
  );
  const pick = active ?? session.movements[session.movements.length - 1];
  return pick?.movement.id ?? null;
}

export function prescribedRestForMovement(
  session: FullWorkoutSession,
  movementId: number | null
): number {
  const entry = session.movements.find((m) => m.movement.id === movementId);
  const rest = entry?.prescribedRestSec;
  return typeof rest === "number" && rest > 0 ? rest : DEFAULT_REST_SEC;
}

function loadDuration(timer: RestTimerState, movementId: number | null, sec: number): void {
  timer.movementId = movementId;
  timer.prescribedSec = sec;
  timer.totalSec = sec;
  timer.remainingSec = sec;
}

/**
 * CL-24 / CL-25: keeps the rest timer aligned with the current movement.
 * - New session: loads that session's current movement prescribed rest.
 * - movementId given (focus, interaction, scroll): targets that movement.
 * - Otherwise: stays on the tracked movement until all its sets are done or it is
 *   skipped, then advances to the next movement being worked on.
 * - Never swaps while a countdown is running unless explicit (user reset/switch).
 */
export function syncRestTimerToSession(
  timer: RestTimerState,
  session: FullWorkoutSession | null,
  options: { movementId?: number | null; explicit?: boolean } = {}
): boolean {
  if (!session) return false;
  const logId = session.log.id ?? null;

  if (timer.logId !== logId) {
    const movementId = options.movementId ?? currentMovementId(session);
    timer.logId = logId;
    loadDuration(timer, movementId, prescribedRestForMovement(session, movementId));
    return true;
  }

  let target: number | null;
  if (options.movementId !== undefined && options.movementId !== null) {
    target = options.movementId;
  } else {
    const tracked = session.movements.find((m) => m.movement.id === timer.movementId);
    const trackedDone =
      !tracked || tracked.movement.skipped || tracked.sets.every((s) => s.completed);
    target = trackedDone || options.explicit ? currentMovementId(session) : timer.movementId;
  }

  if (target === timer.movementId) {
    if (!options.explicit) return false;
  } else if (timer.running && !options.explicit) {
    return false;
  }

  loadDuration(timer, target, prescribedRestForMovement(session, target));
  return true;
}

/**
 * Seconds a cool-down stretch asks for, from its "30 sec per side" / "40 sec" / "1 min" text.
 * "Per side" is one hold per side, so the timer counts one side. Null when the text has no time.
 */
export function stretchHoldSec(durationOrReps: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(sec|secs|second|seconds|s|min|mins|minute|minutes)\b/i.exec(durationOrReps);
  if (!m) return null;
  const value = Number(m[1]);
  const sec = /^m/i.test(m[2]!) ? value * 60 : value;
  return sec > 0 ? Math.round(sec) : null;
}

export interface StageTimerTarget {
  /** Timer identity: a movement id, or a negative id for a cool-down stretch. */
  id: number;
  sec: number;
  label: string;
  kind: "rest" | "hold";
}

/** Negative ids keep cool-down stretches apart from logged movements. */
const cooldownTimerId = (index: number): number => -(index + 1);

/**
 * What the header timer should count for the card on stage: a lift's prescribed rest, or the
 * hold time of the cool-down stretch on stage. Null when the card has no timer of its own.
 */
export function stageTimerTarget(wheel: WheelState | undefined, session: FullWorkoutSession): StageTimerTarget | null {
  const card = stageCard(wheel, session);
  if (!card) return null;
  if (card.kind === "movement" && card.movementId !== undefined) {
    const entry = session.movements.find((m) => m.movement.id === card.movementId);
    return { id: card.movementId, sec: prescribedRestForMovement(session, card.movementId), label: entry?.movement.movement_name ?? card.name, kind: "rest" };
  }
  if (card.kind === "cooldown" && card.index !== undefined) {
    const item = session.phases?.cooldown[card.index];
    const sec = stretchHoldSec(item?.duration_or_reps ?? card.detail);
    if (sec === null) return null;
    return { id: cooldownTimerId(card.index), sec, label: item?.name ?? card.name, kind: "hold" };
  }
  return null;
}

/**
 * Loads the stage's own duration (a cool-down hold, or the lift on stage). Never interrupts a
 * running countdown unless explicit (Reset). Returns true when the timer changed.
 */
export function syncRestTimerToStage(
  timer: RestTimerState,
  session: FullWorkoutSession | null,
  wheel: WheelState | undefined,
  options: { explicit?: boolean } = {}
): boolean {
  if (!session) return false;
  const target = stageTimerTarget(wheel, session);
  const logId = session.log.id ?? null;
  if (!target) {
    if (timer.hold && timer.logId === logId) {
      // Overview, finish or warm-up card after a stretch: keep showing that stretch's hold.
      return false;
    }
    return syncRestTimerToSession(timer, session);
  }
  if (timer.logId === logId && timer.movementId === target.id && (timer.hold === true) === (target.kind === "hold")) {
    if (!options.explicit) return false;
  } else if (timer.running && !options.explicit && timer.logId === logId) {
    return false;
  }
  timer.logId = logId;
  timer.movementId = target.id;
  timer.prescribedSec = target.sec;
  timer.totalSec = target.sec;
  timer.remainingSec = target.sec;
  timer.hold = target.kind === "hold";
  timer.stageLabel = target.label;
  return true;
}

/** Quick +/- adjustment (CL-24). Adjusts both the set duration and remaining time. */
export function adjustRestTimer(timer: RestTimerState, deltaSec: number): void {
  const nextTotal = Math.min(MAX_REST_SEC, Math.max(MIN_REST_SEC, timer.totalSec + deltaSec));
  const applied = nextTotal - timer.totalSec;
  timer.totalSec = nextTotal;
  timer.remainingSec = Math.min(MAX_REST_SEC, Math.max(0, timer.remainingSec + applied));
}

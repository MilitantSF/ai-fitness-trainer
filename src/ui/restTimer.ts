import type { FullWorkoutSession } from "../logging/logger.ts";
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

/** Quick +/- adjustment (CL-24). Adjusts both the set duration and remaining time. */
export function adjustRestTimer(timer: RestTimerState, deltaSec: number): void {
  const nextTotal = Math.min(MAX_REST_SEC, Math.max(MIN_REST_SEC, timer.totalSec + deltaSec));
  const applied = nextTotal - timer.totalSec;
  timer.totalSec = nextTotal;
  timer.remainingSec = Math.min(MAX_REST_SEC, Math.max(0, timer.remainingSec + applied));
}

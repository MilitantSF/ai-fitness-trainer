import type { FullWorkoutSession } from "../logging/logger.ts";

/**
 * CL-23: live workout movements render as collapsible accordions with only the
 * active movement expanded. Pure state helpers so the behavior is unit-testable.
 */
export interface WorkoutAccordionState {
  /** Workout log this accordion state belongs to. */
  logId: number | null;
  /** Expanded movement id, or null when the user collapsed every movement. */
  expandedId: number | null;
  initialized: boolean;
}

export function createWorkoutAccordionState(): WorkoutAccordionState {
  return { logId: null, expandedId: null, initialized: false };
}

type Entry = FullWorkoutSession["movements"][number];

export function isMovementComplete(entry: Entry): boolean {
  return entry.movement.skipped || (entry.sets.length > 0 && entry.sets.every((s) => s.completed));
}

/** First non-skipped movement that still has incomplete sets, else the first movement. */
export function defaultExpandedMovementId(session: FullWorkoutSession): number | null {
  const active = session.movements.find(
    (m) => !m.movement.skipped && m.sets.some((s) => !s.completed)
  );
  const pick = active ?? session.movements[0];
  return pick?.movement.id ?? null;
}

/**
 * Resolves which movement is expanded for this render. Initializes to the default
 * on a new session, and falls back to the default if the expanded movement no
 * longer exists (e.g. substituted away).
 */
export function resolveExpandedMovementId(
  accordion: WorkoutAccordionState,
  session: FullWorkoutSession | null
): number | null {
  if (!session) {
    accordion.logId = null;
    accordion.expandedId = null;
    accordion.initialized = false;
    return null;
  }
  const logId = session.log.id ?? null;
  if (!accordion.initialized || accordion.logId !== logId) {
    accordion.logId = logId;
    accordion.expandedId = defaultExpandedMovementId(session);
    accordion.initialized = true;
    return accordion.expandedId;
  }
  if (
    accordion.expandedId !== null &&
    !session.movements.some((m) => m.movement.id === accordion.expandedId)
  ) {
    accordion.expandedId = defaultExpandedMovementId(session);
  }
  return accordion.expandedId;
}

/**
 * Header tap: expands the tapped movement (collapsing whichever was open), or
 * collapses it if it is already expanded.
 */
export function toggleAccordionMovement(
  accordion: WorkoutAccordionState,
  session: FullWorkoutSession,
  movementId: number
): number | null {
  resolveExpandedMovementId(accordion, session);
  accordion.expandedId = accordion.expandedId === movementId ? null : movementId;
  return accordion.expandedId;
}

/** Keeps a movement expanded, e.g. after logging a set or editing it. */
export function expandAccordionMovement(
  accordion: WorkoutAccordionState,
  session: FullWorkoutSession,
  movementId: number
): void {
  resolveExpandedMovementId(accordion, session);
  accordion.expandedId = movementId;
}

/** Next incomplete movement after the given one (wrapping), or null if none remain. */
export function nextIncompleteMovementId(
  session: FullWorkoutSession,
  afterId: number | null
): number | null {
  const list = session.movements;
  if (list.length === 0) return null;
  const start = list.findIndex((m) => m.movement.id === afterId);
  for (let step = 1; step <= list.length; step++) {
    const entry = list[(Math.max(start, -1) + step + list.length) % list.length];
    if (entry && entry.movement.id !== afterId && !isMovementComplete(entry)) {
      return entry.movement.id ?? null;
    }
  }
  return null;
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
  let label: string;
  if (entry.movement.skipped) label = "Skipped";
  else if (done) label = "Done";
  else label = completed + "/" + total + " sets";
  return { completed, total, done, label };
}

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { normalizeMovementKey } from "../catalog/catalog.ts";
import { loadWorkoutSession } from "../logging/logger.ts";
import { renderHistoryView, renderPrsView } from "./historyView.ts";
import { renderWorkoutView } from "./workoutView.ts";
import type { AppState } from "./state.ts";
import { createRestTimerState } from "./restTimer.ts";
import { createWheelState, movementKey, showCard } from "./workoutWheel.ts";
import { readStyles } from "../styles/readStyles.ts";

let db: FitnessDb | null = null;
afterEach(() => {
  db?.close();
  db = null;
});

async function makeState(): Promise<AppState> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  const profile = (await db.getAll("profile"))[0]!;
  return {
    db,
    tab: "history",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, status: "persisted" },
    welcomeGatePassed: true,
    firstRunExportDone: true,
    onboardingCompleted: true,
    onboardingStep: 10,
    swStatus: { state: "active", message: "" },
    waitingSwUpdate: null,
    pendingWorkoutExport: false,
    parametersVersion: profile.parameters_version,
    parameters: [],
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession: null,
    fallbackMenuOpen: false,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    prCategory: "upper",
    expandedPrKey: null,
    showStopEarlyForm: false,
    restTimer: createRestTimerState(),
    notice: null,
    pendingRestoreJson: null,
    pendingRestoreFilename: null,
    inProgressRolloverConfirm: false,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutWheel: createWheelState(),
    settingsSubmenu: "menu"
  } as unknown as AppState;
}

let counter = 0;
async function session(
  d: FitnessDb,
  date: string,
  movements: Array<{ name: string; sets: Array<{ load: number; reps: number; warmup?: boolean; basis?: "total" | "bodyweight" }> }>,
  state: "completed" | "in_progress" = "completed"
): Promise<number> {
  const logId = Number(
    await d.add("workout_logs", {
      client_uuid: `l-${++counter}`,
      plan_id: null,
      date,
      kind: "unplanned",
      state,
      started_at: `${date}T10:00:00-08:00`,
      ended_at: null,
      session_rpe: null,
      stop_reason: null,
      notes: null
    })
  );
  let order = 0;
  for (const m of movements) {
    const movId = Number(
      await d.add("logged_movements", {
        log_id: logId,
        movement_key: normalizeMovementKey(m.name),
        movement_name: m.name,
        exercise_order: ++order,
        too_easy: false,
        skipped: false,
        substituted_for_key: null,
        pain_flag_area: null,
        pain_rating: null
      })
    );
    let n = 0;
    for (const s of m.sets) {
      await d.add("logged_sets", {
        client_uuid: `s-${++counter}`,
        logged_movement_id: movId,
        set_number: ++n,
        set_type: s.warmup ? "warmup" : "working",
        reps: s.reps,
        target_reps: null,
        load: s.load,
        load_basis: s.basis ?? "total",
        completed: true,
        rpe: null,
        pain_flag: false,
        pain_rating: null,
        client_logged_at: `${date}T10:30:00-08:00`
      });
    }
  }
  return logId;
}

async function seedTwoSessions(d: FitnessDb): Promise<{ first: number; second: number }> {
  const first = await session(d, "2026-12-01", [
    { name: "Bench Press", sets: [{ load: 135, reps: 5, warmup: true }, { load: 185, reps: 5 }] },
    { name: "Back Squat", sets: [{ load: 225, reps: 5 }] },
    { name: "Plank", sets: [{ load: 0, reps: 10, basis: "bodyweight" }] }
  ]);
  const second = await session(d, "2026-12-03", [
    { name: "Bench Press", sets: [{ load: 225, reps: 5, warmup: true }, { load: 195, reps: 5 }] },
    { name: "Back Squat", sets: [{ load: 225, reps: 5 }] }
  ]);
  await d.add("logged_cardio", { log_id: second, equipment_name: "Rower", kind: "dedicated", minutes: 30, effort: "moderate" });
  await d.add("logged_cardio", { log_id: second, equipment_name: "Bike", kind: "warmup", minutes: 8, effort: "easy" });
  return { first, second };
}

describe("CL-62 PR Log UI on the PRs tab", () => {
  it("shows the workout list directly with no Workouts | PRs toggle", async () => {
    const state = await makeState();
    await seedTwoSessions(state.db);
    const html = await renderHistoryView(state);
    expect(html).toContain("Workout History");
    expect(html).not.toContain("data-history-toggle");
    expect(html).not.toContain('data-action="history-view"');
    expect(html).not.toContain("data-pr-tabs");
  });

  it("shows the workout list directly when there are no completed workouts", async () => {
    const state = await makeState();
    const html = await renderHistoryView(state);
    expect(html).toContain("Workout History");
    expect(html).not.toContain("data-history-toggle");
    expect(html).not.toContain("data-pr-tabs");
  });

  it("renders the PRs view without the History workout list or Hume section", async () => {
    const empty = await makeState();
    const prs = await renderPrsView(empty);
    expect(prs).toContain("data-pr-tabs");
    expect(prs).toContain('data-pr-empty="upper"');
    expect(prs).not.toContain("Workout History");
    expect(prs).not.toContain("Hume Pod");
    expect(prs).not.toContain("data-history-toggle");
  });

  it("renders exactly four PR category tabs and no All tab", async () => {
    const state = await makeState();
    await seedTwoSessions(state.db);
    const html = await renderPrsView(state);
    const cats = [...html.matchAll(/data-action="pr-category" data-category="([a-z]+)"/g)].map((m) => m[1]);
    expect(cats).toEqual(["upper", "lower", "core", "cardio"]);
    expect(html).not.toMatch(/>\s*All\s*</);
    expect(html).not.toContain('data-category="all"');
    expect(html).not.toContain("Workout History");
  });

  it("renders compact single-line rows with the headline stat, expanding details on tap", async () => {
    const state = await makeState();
    await seedTwoSessions(state.db);
    let html = await renderPrsView(state);
    expect(html).toContain('data-pr-row="bench press"');
    expect(html).toContain("195 lb × 5");
    expect(html).not.toContain("data-pr-detail");

    state.expandedPrKey = "bench press";
    html = await renderPrsView(state);
    expect(html).toContain('data-pr-detail="bench press"');
    expect(html).toContain("Heaviest Set");
    expect(html).toContain("Est. 1RM");
    expect(html).toContain("Best Set Volume");
    expect(html).toContain("Recent PRs");
    expect(html).toContain("2026-12-03");
  });

  it("filters rows by category and shows per-tab empty states", async () => {
    const state = await makeState();
    await seedTwoSessions(state.db);

    state.prCategory = "lower";
    let html = await renderPrsView(state);
    expect(html).toContain("Back Squat");
    expect(html).not.toContain('data-pr-row="bench press"');

    state.prCategory = "core";
    html = await renderPrsView(state);
    expect(html).toContain("Plank");
    expect(html).toContain("10 reps");

    state.prCategory = "cardio";
    html = await renderPrsView(state);
    expect(html).toContain("Rower");
    expect(html).toContain("30 min");
    expect(html).not.toContain("Bike");

    const empty = await makeState();
    empty.prCategory = "cardio";
    expect(await renderPrsView(empty)).toContain('data-pr-empty="cardio"');
  });

  it("shows a subtle PR pill on History sets that beat a prior-session baseline only", async () => {
    const state = await makeState();
    const { first, second } = await seedTwoSessions(state.db);
    state.expandedHistoryLogId = second;
    let html = await renderHistoryView(state);
    // Bench 195x5 beat 185x5; squat 225x5 only matched; warm-up 225 never counts.
    expect((html.match(/data-pr-badge/g) ?? []).length).toBe(1);

    state.expandedHistoryLogId = first;
    html = await renderHistoryView(state);
    expect(html).not.toContain("data-pr-badge");
  });

  it("keeps History editing controls in the Workouts view", async () => {
    const state = await makeState();
    const { second } = await seedTwoSessions(state.db);
    state.expandedHistoryLogId = second;
    const html = await renderHistoryView(state);
    expect(html).toContain('data-form="history-edit-set"');
  });

  it("uses no spec references or parenthetical heading tags", async () => {
    const state = await makeState();
    await seedTwoSessions(state.db);
    state.expandedPrKey = "bench press";
    const html = await renderPrsView(state);
    expect(html).not.toContain("§");
    for (const h of html.match(/<h[23][^>]*>[^<]*<\/h[23]>/g) ?? []) expect(h).not.toMatch(/\(/);
  });
});

describe("CL-62 Active Workout PR pill", () => {
  it("shows a PR pill on a completed working set that beats the prior-session baseline", async () => {
    const state = await makeState();
    await session(state.db, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 185, reps: 5 }] }]);
    const live = await session(
      state.db,
      "2026-12-03",
      [{ name: "Bench Press", sets: [{ load: 230, reps: 3, warmup: true }, { load: 195, reps: 5 }] }],
      "in_progress"
    );
    state.activeSession = await loadWorkoutSession(state.db, live);
    showCard(state.workoutWheel, state.activeSession, movementKey(state.activeSession.movements[0]!.movement.id));
    const html = await renderWorkoutView(state);
    expect((html.match(/data-pr-badge/g) ?? []).length).toBe(1);
  });

  it("never shows a PR pill on the first-ever session of a movement", async () => {
    const state = await makeState();
    const live = await session(
      state.db,
      "2026-12-03",
      [{ name: "Bench Press", sets: [{ load: 135, reps: 5 }, { load: 185, reps: 5 }] }],
      "in_progress"
    );
    state.activeSession = await loadWorkoutSession(state.db, live);
    showCard(state.workoutWheel, state.activeSession, movementKey(state.activeSession.movements[0]!.movement.id));
    const html = await renderWorkoutView(state);
    expect(html).toContain("data-set-load");
    expect(html).not.toContain("data-pr-badge");
  });
});

describe("PRs bottom navigation tab", () => {
  const main = ["../main.ts", "../ui/handlers/historyHandlers.ts"].map((p) => readFileSync(new URL(p, import.meta.url), "utf8")).join("\n");

  function navHtml(): string {
    const navStart = main.indexOf('<nav class="bottom-nav glass"');
    return main.slice(navStart, main.indexOf("</nav>", navStart));
  }

  it("places PRs right after Workout and before History in the bottom navigation", () => {
    const nav = navHtml();
    const tabs = Array.from(nav.matchAll(/data-nav="([^"]+)"/g)).map((m) => m[1]);
    expect(tabs).toHaveLength(5);
    expect(tabs).toEqual(["home", "workout", "prs", "history", "settings"]);
    expect(nav).toContain("<span>PRs</span></button>");
  });

  it("uses the same button class and active-state convention as the other tabs", () => {
    const nav = navHtml();
    expect(nav).toContain('class="nav-btn ${state.tab === "prs" ? "active" : ""}" data-nav="prs"');
  });

  it("renders the PRs view when the PRs tab is active and wires PR interactions", () => {
    expect(main).toMatch(/case "prs":\s*contentHtml = await renderPrsView\(state\);/);
    expect(main).toContain('[data-action="pr-category"]');
    expect(main).toContain('[data-action="toggle-pr"]');
    expect(main).not.toContain("history-view");
  });

  it("lays the bottom navigation out as five equal columns", () => {
    const css = readStyles();
    expect(css).not.toContain("repeat(4, 1fr)");
    expect(css).not.toContain(".history-toggle");
  });
});

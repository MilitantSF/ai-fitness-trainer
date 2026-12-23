import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  ONBOARDING_STEP_KEY,
  ONBOARDING_STEP_SCHEME_KEY,
  getSavedOnboardingStepNumber,
  migrateLegacyOnboardingStep,
  saveOnboardingStepNumber
} from "./service.ts";
import { renderOnboardingProgress, renderOnboardingView } from "../ui/onboardingView.ts";
import type { AppState } from "../ui/state.ts";

describe("Onboarding Connections step and 8-step numbering (review Item 2)", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }

  function stateFor(d: FitnessDb, step: number): AppState {
    return {
      db: d,
      onboardingStep: step,
      onboardingCompleted: false,
      standalone: true,
      persistence: { persisted: true, status: "persisted" },
      profileDraft: null,
      profileError: null
    } as unknown as AppState;
  }

  it("renders one Connections step with xAI, Apple Health, then Oura as collapsed rows", async () => {
    const d = await openFresh();
    const state = stateFor(d, 4);
    const html = await renderOnboardingView(state);
    expect(html).toContain("<h2>Connections</h2>");
    const xai = html.indexOf('data-conn="xai"');
    const apple = html.indexOf('data-conn="apple-health"');
    const oura = html.indexOf('data-conn="oura"');
    expect(xai).toBeGreaterThan(-1);
    expect(apple).toBeGreaterThan(xai);
    expect(oura).toBeGreaterThan(apple);
    expect(html).not.toMatch(/<details class="conn-row"[^>]*\sopen/);
    // All three connection flows stay wired.
    expect(html).toContain('data-form="onb-xai-key"');
    expect(html).toContain('data-hae-input="1"');
    expect(html).toContain('data-form="oura-connect"');
    // CL-42: Back left, Skip then Continue right.
    expect(html).toContain('data-step="3">← Back');
    const fwd = html.slice(html.indexOf('class="nav-forward"'));
    expect(fwd.indexOf(">Skip<")).toBeGreaterThan(-1);
    expect(fwd.indexOf("Continue →")).toBeGreaterThan(fwd.indexOf(">Skip<"));
    expect(html).toContain('data-step="5">Continue →');
    const prog = renderOnboardingProgress(state);
    expect(prog).toContain("Step 4 of 8 · Connections");
    expect(prog).toContain('aria-valuemax="8"');
    expect(prog).toContain("width:50%");
  });

  it("has exactly 8 steps ending at Ready to Train", async () => {
    const d = await openFresh();
    const titles: string[] = [];
    for (let step = 1; step <= 9; step++) {
      const prog = renderOnboardingProgress(stateFor(d, step));
      titles.push(prog.match(/Step \d+ of \d+ · ([^<]+)</)?.[1] ?? "");
    }
    expect(titles.slice(0, 8)).toEqual([
      "Welcome &amp; Install Check",
      "Profile",
      "Primary Training Priorities",
      "Connections",
      "Home Equipment",
      "Existing Injuries",
      "Calibration Workout",
      "Ready to Train"
    ]);
    expect(titles[8]).toBe("Onboarding");
    expect(await renderOnboardingView(stateFor(d, 8))).toContain("Finish &amp; Go to Home Screen");
  });

  it("migrates a saved step from the old 10-step numbering once", async () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(migrateLegacyOnboardingStep)).toEqual([1, 2, 3, 4, 4, 4, 5, 6, 7, 8]);
    const d = await openFresh();
    const ts = new Date().toISOString();
    for (const [legacy, expected] of [[5, 4], [6, 4], [7, 5], [9, 7], [10, 8], [2, 2]] as const) {
      await d.delete("onboarding_responses", ONBOARDING_STEP_SCHEME_KEY);
      await d.put("onboarding_responses", { question_key: ONBOARDING_STEP_KEY, answer: legacy, answered_at: ts });
      expect(await getSavedOnboardingStepNumber(d)).toBe(expected);
      // Second read does not migrate again.
      expect(await getSavedOnboardingStepNumber(d)).toBe(expected);
    }
    await saveOnboardingStepNumber(d, 6);
    expect(await getSavedOnboardingStepNumber(d)).toBe(6);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { initialLaunchTab } from "./launchTab.ts";

describe("launch screen", () => {
  it("opens Home once onboarding is complete", () => {
    expect(initialLaunchTab({ onboardingCompleted: true })).toBe("home");
  });

  it("opens onboarding until onboarding is complete", () => {
    expect(initialLaunchTab({ onboardingCompleted: false })).toBe("onboarding");
  });

  it("does not send the launch to Workout when a workout is in progress", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    const boot = main.slice(main.indexOf("const onboardingCompleted"), main.indexOf("const state: AppState"));
    expect(boot).toContain("initialLaunchTab({ onboardingCompleted })");
    expect(boot).not.toMatch(/initialTab\s*=\s*"workout"/);
    // The running session is still loaded, so Resume Workout and the Workout tab can open it.
    expect(main).toContain("activeSession,");
    const home = readFileSync(new URL("./homeView.ts", import.meta.url), "utf8");
    expect(home).toContain('data-nav="workout">Resume Workout');
  });

  it("does not restore a tab from the URL, storage, or the manifest", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main).not.toContain("location.hash");
    const manifest = readFileSync(new URL("../../public/manifest.webmanifest", import.meta.url), "utf8");
    expect(JSON.parse(manifest).start_url).toBe("./");
  });
});

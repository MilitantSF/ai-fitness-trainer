import { describe, expect, it } from "vitest";
import { readStyles } from "../styles/readStyles.ts";
import { drawerOffset, openProgress, releaseTarget, releaseVelocity, settleDuration } from "./weekDrawerScrub.ts";

const H = 640;
const pulled = (dy: number) => openProgress(drawerOffset(-H + dy, H), H);
const pushed = (dy: number) => openProgress(drawerOffset(dy, H), H);
const release = (patch: Partial<Parameters<typeof releaseTarget>[0]>) =>
  releaseTarget({ from: "closed", progress: 0.1, velocity: 0, travel: 100, staged: false, ...patch });

describe("drawer position", () => {
  it("follows the finger 1:1 in both directions", () => {
    expect(drawerOffset(-H + 200, H)).toBe(-440);
    expect(drawerOffset(-150, H)).toBe(-150);
    expect(pulled(160)).toBeCloseTo(0.25);
    expect(pushed(-160)).toBeCloseTo(0.75);
  });

  it("clamps progress and never travels past closed", () => {
    expect(pulled(-50)).toBe(0);
    expect(pulled(H + 200)).toBe(1);
    expect(drawerOffset(-H - 90, H)).toBe(-H);
    expect(openProgress(0, 0)).toBe(0);
  });

  it("resists more and more past fully open", () => {
    const [a, b, c] = [20, 40, 4000].map((over) => drawerOffset(over, H)) as [number, number, number];
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(20);
    expect(b - a).toBeLessThan(a);
    expect(c).toBeLessThanOrEqual(28);
  });
});

describe("release", () => {
  it("treats a press under 8px as a tap, but not a long drag that comes back", () => {
    expect(release({ progress: 0.01, travel: 7 })).toBe("open");
    expect(release({ from: "open", progress: 0.99, travel: 7 })).toBe("closed");
    expect(release({ progress: 0.01, travel: 200 })).toBe("closed");
    expect(release({ from: "open", progress: 0.99, travel: 200 })).toBe("open");
  });

  it("snaps across from 30% of the way", () => {
    expect(release({ progress: 0.29 })).toBe("closed");
    expect(release({ progress: 0.3 })).toBe("open");
    expect(release({ from: "open", progress: 0.71 })).toBe("open");
    expect(release({ from: "open", progress: 0.69 })).toBe("closed");
  });

  it("snaps across on a flick in its own direction only", () => {
    expect(release({ velocity: 0.46 })).toBe("open");
    expect(release({ velocity: 0.45 })).toBe("closed");
    expect(release({ velocity: -2 })).toBe("closed");
    expect(release({ from: "open", progress: 0.95, velocity: -0.46 })).toBe("closed");
    expect(release({ from: "open", progress: 0.95, velocity: 2 })).toBe("open");
  });

  it("stays open with unsaved moves however it is closed", () => {
    const from = "open" as const;
    expect(release({ from, staged: true, progress: 0.2 })).toBe("blocked");
    expect(release({ from, staged: true, progress: 0.95, velocity: -2 })).toBe("blocked");
    expect(release({ from, staged: true, progress: 1, travel: 2 })).toBe("blocked");
    expect(release({ from, staged: true, progress: 0.95 })).toBe("open");
  });

  it("measures the last moves only, and a finger that rested has no speed", () => {
    const samples = [{ y: 0, t: 0 }, { y: 10, t: 400 }, { y: 30, t: 420 }, { y: 50, t: 440 }];
    expect(releaseVelocity(samples, 445)).toBeCloseTo(1);
    expect(releaseVelocity(samples, 600)).toBe(0);
    expect(releaseVelocity([{ y: 5, t: 1 }], 2)).toBe(0);
    expect(releaseVelocity([], 0)).toBe(0);
  });

  it("settles in 180 to 340ms by the distance left", () => {
    expect(settleDuration(0, H)).toBe(180);
    expect(settleDuration(-H / 2, H)).toBe(260);
    expect(settleDuration(H, H)).toBe(340);
  });
});

describe("pills", () => {
  it("keeps the browser from claiming a drag on either pill", () => {
    const rule = readStyles().match(/\.strip-grabber,\s*\.drawer-grabber \{\s*position[^}]*\}/)?.[0];
    expect(rule).toContain("touch-action: none");
  });
});

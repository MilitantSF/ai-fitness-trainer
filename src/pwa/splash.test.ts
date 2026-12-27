import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SPLASH_MIN_VISIBLE_MS, splashRemainingMs } from "./splash.ts";

describe("Launch splash (CL-02)", () => {
  it("keeps the splash visible for the minimum time, then allows fade-out", () => {
    expect(splashRemainingMs(1000, 1000)).toBe(SPLASH_MIN_VISIBLE_MS);
    expect(splashRemainingMs(1000, 1300)).toBe(SPLASH_MIN_VISIBLE_MS - 300);
    expect(splashRemainingMs(1000, 5000)).toBe(0);
    expect(SPLASH_MIN_VISIBLE_MS).toBeGreaterThanOrEqual(600);
    expect(SPLASH_MIN_VISIBLE_MS).toBeLessThanOrEqual(1000);
  });

  it("ships the branded splash, session guard, and iOS startup image in index.html", () => {
    const html = readFileSync("index.html", "utf-8");
    expect(html).toContain('id="launch-splash"');
    expect(html).toContain('src="./icon-192.png?v=kinetic-f"');
    expect(html).toContain("Fitness AI");
    expect(html).toContain("#0b0f14");
    expect(html).toContain("fitness-ai-splash-shown");
    expect(html).toContain("prefers-reduced-motion");
    expect(html).toContain('rel="apple-touch-startup-image"');
    expect(html).toContain('href="./apple-splash.png?v=kinetic-f-b1"');
    expect(html).toContain('<span class="launch-itness" aria-hidden="true">ITNESS</span>');
    expect(html).toContain('class="launch-kinetic"');
    expect(html).not.toContain("AI Fitness Trainer");
  });
});

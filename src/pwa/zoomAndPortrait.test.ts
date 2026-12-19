import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { installPinchZoomGuard, lockPortraitOrientation } from "./platform.ts";

describe("CL-49 & CL-50: Disable pinch-zoom and lock portrait orientation", () => {
  it("sets maximum-scale=1.0, user-scalable=no in index.html and touch-action: manipulation in styles.css (CL-49)", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain('name="viewport"');
    expect(html).toContain("maximum-scale=1.0");
    expect(html).toContain("user-scalable=no");
    expect(html).toContain("viewport-fit=cover");

    const css = readFileSync(new URL("../../src/styles.css", import.meta.url), "utf8");
    expect(css).toContain("touch-action: manipulation;");
  });

  it("blocks gesturestart and multi-touch touchmove without blocking single-touch scroll (CL-49)", () => {
    const target = new EventTarget();
    const cleanup = installPinchZoomGuard(target);

    const gesture = new Event("gesturestart", { cancelable: true });
    target.dispatchEvent(gesture);
    expect(gesture.defaultPrevented).toBe(true);

    const multiTouch = new Event("touchmove", { cancelable: true });
    Object.defineProperty(multiTouch, "touches", { value: [{}, {}] });
    target.dispatchEvent(multiTouch);
    expect(multiTouch.defaultPrevented).toBe(true);

    const singleTouch = new Event("touchmove", { cancelable: true });
    Object.defineProperty(singleTouch, "touches", { value: [{}] });
    target.dispatchEvent(singleTouch);
    expect(singleTouch.defaultPrevented).toBe(false);

    cleanup();
  });

  it("sets orientation: portrait in manifest.webmanifest, adds landscape touch overlay, and safely locks orientation (CL-50)", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../public/manifest.webmanifest", import.meta.url), "utf8")
    ) as { orientation?: string };
    expect(manifest.orientation).toBe("portrait");

    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    expect(html).toContain('id="portrait-lock-overlay"');
    expect(html).toContain("Please rotate your phone to portrait");

    const css = readFileSync(new URL("../../src/styles.css", import.meta.url), "utf8");
    expect(css).toContain("@media (orientation: landscape) and (max-height: 500px) and (pointer: coarse)");

    const lockSpy = vi.fn().mockResolvedValue(undefined);
    expect(await lockPortraitOrientation({ orientation: { lock: lockSpy } })).toBe(true);
    expect(lockSpy).toHaveBeenCalledWith("portrait");

    const rejectSpy = vi.fn().mockRejectedValue(new Error("NotSupportedError"));
    expect(await lockPortraitOrientation({ orientation: { lock: rejectSpy } })).toBe(false);
    expect(await lockPortraitOrientation(undefined)).toBe(false);
  });
});

/**
 * CL-02: brief branded Fitness AI launch splash.
 * The splash markup and critical CSS live inline in index.html so it paints before
 * the JS bundle boots, and index.html removes it immediately when this session has
 * already shown it (sessionStorage guard). After the first render completes, this
 * fades it out once the minimum display time has elapsed, then removes it from the DOM.
 */

export const SPLASH_SESSION_KEY = "fitness-ai-splash-shown";
export const SPLASH_MIN_VISIBLE_MS = 700;
export const SPLASH_FADE_MS = 320;

declare global {
  interface Window {
    __fitnessAiShowSplash?: boolean;
    __fitnessAiSplashStart?: number;
  }
}

/** Milliseconds still to wait before the splash may start fading out. */
export function splashRemainingMs(
  startedAt: number,
  now: number,
  minVisibleMs: number = SPLASH_MIN_VISIBLE_MS
): number {
  return Math.max(0, minVisibleMs - Math.max(0, now - startedAt));
}

export function dismissLaunchSplash(doc: Document = document, win: Window = window): void {
  const markShown = () => {
    try {
      win.sessionStorage.setItem(SPLASH_SESSION_KEY, "1");
    } catch {
      // sessionStorage unavailable: splash simply shows again next open.
    }
  };
  const splash = doc.getElementById("launch-splash");
  if (!splash) {
    markShown();
    return;
  }

  const startedAt = typeof win.__fitnessAiSplashStart === "number" ? win.__fitnessAiSplashStart : Date.now();
  const wait = splashRemainingMs(startedAt, Date.now());
  const reducedMotion =
    typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches;

  win.setTimeout(() => {
    markShown();
    splash.classList.add("is-hiding");
    splash.style.pointerEvents = "none";
    const remove = () => {
      splash.remove();
      markShown();
    };
    if (reducedMotion) {
      remove();
    } else {
      win.setTimeout(remove, SPLASH_FADE_MS + 40);
    }
  }, wait);
}

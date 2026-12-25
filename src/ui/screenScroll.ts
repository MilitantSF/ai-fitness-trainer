import type { AppState } from "./state.ts";

/** Every screen, onboarding step and Settings submenu opens at the top, so no scroll offset carries over. */
export interface ScrollEnv {
  scrollTo: (x: number, y: number) => void;
  /** Elements that may hold the scroll offset: html, body and any inner scroller. */
  scrollers: () => Iterable<{ scrollTop: number }>;
  /** Runs once more after layout. iOS can restore an offset while the keyboard closes. */
  afterLayout: (run: () => void) => void;
}

export function screenKey(state: Pick<AppState, "tab" | "onboardingStep" | "settingsSubmenu">): string {
  if (state.tab === "onboarding") return "onboarding:" + state.onboardingStep;
  if (state.tab === "settings") return "settings:" + state.settingsSubmenu;
  return state.tab;
}

export function resetScroll(env: ScrollEnv): void {
  env.scrollTo(0, 0);
  for (const el of env.scrollers()) el.scrollTop = 0;
}

/** Returns a function to call after each render. It scrolls to the top only when the screen changed. */
export function createScrollReset(env: ScrollEnv): (state: Parameters<typeof screenKey>[0]) => void {
  let shown: string | null = null;
  return (state) => {
    const key = screenKey(state);
    if (key === shown) return;
    shown = key;
    resetScroll(env);
    // Only onboarding submits a form with the keyboard open. Elsewhere a render may scroll on purpose.
    if (state.tab === "onboarding") {
      env.afterLayout(() => {
        if (shown === key) resetScroll(env);
      });
    }
  };
}

export function browserScrollEnv(root: HTMLElement): ScrollEnv {
  return {
    scrollTo: (x, y) => window.scrollTo(x, y),
    scrollers: () =>
      [document.documentElement, document.body, root, root.querySelector<HTMLElement>("main")].filter((el) => el !== null),
    afterLayout: (run) => void requestAnimationFrame(run)
  };
}

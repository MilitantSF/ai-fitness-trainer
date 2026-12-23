import type { AppState } from "../state.ts";

/**
 * Review Item 4: shared context passed to every per-feature handler module.
 * Each module wires its own DOM listeners and calls `render` to redraw the app.
 */
export interface HandlerContext {
  root: HTMLDivElement;
  state: AppState;
  render: (root: HTMLDivElement, state: AppState) => Promise<void>;
  refreshParameters: (state: AppState) => Promise<void>;
  stopTimer: (state: AppState) => void;
  refreshRestTimerBar: (root: HTMLDivElement, state: AppState) => void;
  revealHumeForm: (root: HTMLDivElement) => void;
}

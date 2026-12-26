/**
 * Resizes the Home widgets without laying the page out on every frame. The new layout is applied
 * once, then each widget starts from where it was and moves into place. Only transform and opacity
 * move: Safari runs those on the GPU, but animates clip-path and height on the main thread.
 *
 * A widget is three layers. The outer one clips and glides, the panel inside it slides so that its
 * bottom edge shows the widget's current height, and the body slides back by the same amount so the
 * text holds still. A shrinking widget does this in a copy of its old self, fading over the new one.
 */
export const RESIZE_MS = 350;
export const RESIZE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const REVEAL_MS = 240;
const FADE_MS = 190;

export interface WidgetBox {
  top: number;
  height: number;
}

export interface ResizePlan {
  /** Whether the old widget has to cover the new, smaller one while it closes. */
  shrinks: boolean;
  /** How far above or below its new place the widget starts. */
  glide: number;
  /** Offset of the panel from its full height, at the start and the end. */
  edge: [number, number];
}

/** `before` is what is on screen, which mid-resize is not `oldHeight`, the old state's full height. */
export function resizePlan(before: WidgetBox, after: WidgetBox, oldHeight: number): ResizePlan {
  const shrinks = after.height < before.height;
  const full = shrinks ? oldHeight : after.height;
  return { shrinks, glide: before.top - after.top, edge: [before.height - full, after.height - full] };
}

interface Resize {
  covers: Map<HTMLElement, HTMLElement>;
  stop: () => void;
}

let current: Resize | null = null;

const part = (el: HTMLElement, name: string) => el.querySelector<HTMLElement>(`.widget-${name}`);
const shift = (from: number, to: number): Keyframe[] => [
  { transform: `translate3d(0, ${from}px, 0)` },
  { transform: `translate3d(0, ${to}px, 0)` }
];

/** A picture of the widget: no ids, hooks or controls that code or a screen reader could find. */
function coverOf(widget: HTMLElement): HTMLElement {
  const cover = widget.cloneNode(true) as HTMLElement;
  const state = widget.dataset.state;
  for (const el of [cover, ...cover.querySelectorAll<HTMLElement>("*")]) {
    for (const { name } of Array.from(el.attributes)) {
      if (name === "id" || name.startsWith("data-")) el.removeAttribute(name);
    }
  }
  cover.dataset.state = state;
  cover.setAttribute("aria-hidden", "true");
  cover.inert = true;
  cover.classList.remove("is-growing");
  cover.classList.add("is-resizing", "widget-cover");
  return cover;
}

/** Runs `change`, which sets the widgets' new states, and animates from the old layout to the new. */
export function resizeWidgets(dash: HTMLElement, widgets: readonly HTMLElement[], change: () => void): void {
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof dash.animate !== "function";
  if (still) {
    current?.stop();
    change();
    return;
  }

  const folds = (widget: HTMLElement) =>
    Array.from(widget.querySelectorAll<HTMLElement>(".widget-fold")).filter((fold) => fold.offsetHeight > 0);
  // Read everything on screen first, including a resize that is still running.
  const before = widgets.map((widget) => {
    const cover = current?.covers.get(widget);
    const opacity = cover ? Number(getComputedStyle(cover).opacity) : 1;
    // Past halfway through its fade, the widget under the cover is what the eye sees.
    const shown = cover && opacity > 0.5 ? cover : widget;
    const top = shown.getBoundingClientRect().top;
    return {
      box: { top, height: (part(shown, "panel") ?? shown).getBoundingClientRect().bottom - top },
      height: shown.offsetHeight,
      opacity: shown === cover ? opacity : 1,
      folds: folds(widget),
      cover: coverOf(shown)
    };
  });
  current?.stop();
  change();
  const dashTop = dash.getBoundingClientRect().top;
  const after = widgets.map((widget) => {
    const { top, height } = widget.getBoundingClientRect();
    return { box: { top, height }, folds: folds(widget) };
  });

  const animations: Animation[] = [];
  const covers = new Map<HTMLElement, HTMLElement>();
  const play = (el: HTMLElement | null, frames: Keyframe[], duration = RESIZE_MS, easing = RESIZE_EASING) => {
    if (el) animations.push(el.animate(frames, { duration, easing, fill: "both" }));
  };
  widgets.forEach((widget, i) => {
    const was = before[i]!;
    const now = after[i]!;
    const { shrinks, glide, edge } = resizePlan(was.box, now.box, was.height);
    if (glide === 0 && was.box.height === now.box.height) return;
    let sized = widget;
    if (shrinks) {
      sized = was.cover;
      sized.style.top = `${was.box.top - dashTop}px`;
      sized.style.height = `${was.height}px`;
      dash.append(sized);
      covers.set(widget, sized);
      play(sized, shift(0, -glide));
      play(sized, [{ opacity: was.opacity }, { opacity: 0 }], FADE_MS, "linear");
    } else {
      widget.classList.add("is-growing");
    }
    widget.classList.add("is-resizing");
    play(widget, shift(glide, 0));
    play(part(sized, "panel"), shift(edge[0], edge[1]));
    play(part(sized, "body"), shift(-edge[0], -edge[1]));
    for (const fold of now.folds) {
      if (shrinks || was.folds.includes(fold)) continue;
      play(fold, [{ opacity: 0, transform: "translate3d(0, 8px, 0)" }, { opacity: 1, transform: "translate3d(0, 0, 0)" }], REVEAL_MS);
    }
  });

  const resize: Resize = {
    covers,
    stop: () => {
      animations.forEach((a) => a.cancel());
      covers.forEach((cover) => cover.remove());
      widgets.forEach((widget) => widget.classList.remove("is-resizing", "is-growing"));
      if (current === resize) current = null;
    }
  };
  current = resize;
  // Ending drops the layers, so none stay in GPU memory. A newer tap has already stopped this one.
  void Promise.all(animations.map((a) => a.finished)).then(resize.stop, () => undefined);
}

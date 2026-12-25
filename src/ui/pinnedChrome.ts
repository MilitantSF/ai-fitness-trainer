/**
 * The header (and on Home the calendar strip) is fixed, so the page needs an offset of exactly
 * their height. That height changes with the onboarding progress bar, the rest timer, text size
 * and rotation, so it is measured rather than guessed. styles/tokens.css holds a first-paint estimate.
 */
let observer: ResizeObserver | null = null;

export function syncPinnedOffsets(root: HTMLElement): void {
  observer?.disconnect();
  const header = root.querySelector<HTMLElement>(".topbar");
  const strip = root.querySelector<HTMLElement>("[data-home-pinned]");
  const measure = () => {
    const style = document.documentElement.style;
    if (header) style.setProperty("--topbar-h", header.offsetHeight + "px");
    style.setProperty("--pinned-h", (strip?.offsetHeight ?? 0) + "px");
  };
  measure();
  if (typeof ResizeObserver === "undefined") return;
  observer = new ResizeObserver(measure);
  // Border box: the safe-area inset changes padding only, which the default box would miss.
  if (header) observer.observe(header, { box: "border-box" });
  if (strip) observer.observe(strip, { box: "border-box" });
}

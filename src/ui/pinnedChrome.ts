/**
 * The header (and on Home the calendar strip) is fixed, so the page needs an offset of exactly
 * their height. That height changes with the onboarding progress bar, the rest timer, text size
 * and rotation, so it is measured rather than guessed. styles/tokens.css holds a first-paint estimate.
 */
let observer: ResizeObserver | null = null;

/** Home is built to fit one screen. It may scroll only when large text or a tiny phone needs it. */
export function homeFits(dashBottom: number, navTop: number): boolean {
  return dashBottom <= navTop;
}

export function syncPinnedOffsets(root: HTMLElement): void {
  observer?.disconnect();
  const header = root.querySelector<HTMLElement>(".topbar");
  const strip = root.querySelector<HTMLElement>("[data-home-pinned]");
  const dash = root.querySelector<HTMLElement>("[data-home-dash]");
  const nav = root.querySelector<HTMLElement>(".bottom-nav");
  const measure = () => {
    const style = document.documentElement.style;
    if (header) style.setProperty("--topbar-h", header.offsetHeight + "px");
    if (nav) style.setProperty("--nav-top", Math.round(nav.getBoundingClientRect().top) + "px");
    // The open calendar covers the widgets instead of pushing them down, and always ends above the bottom bar.
    const weekOpen = strip?.querySelector('[data-week-card][data-open="true"]') != null;
    if (!weekOpen) style.setProperty("--pinned-h", (strip?.offsetHeight ?? 0) + "px");
    const fits =
      weekOpen ||
      dash !== null &&
      nav !== null &&
      homeFits(dash.getBoundingClientRect().bottom + window.scrollY, nav.getBoundingClientRect().top);
    document.documentElement.classList.toggle("home-fits", fits);
    // The workout page is sized to the space between header and bottom bar, so it never scrolls.
    const workout = root.querySelector("[data-workout-page]") !== null;
    document.documentElement.classList.toggle("workout-fits", workout);
    // iOS can shift even a locked page to show a focused field. Put it back once nothing is being typed.
    if (workout && window.scrollY !== 0 && !document.activeElement?.matches("input, select")) window.scrollTo(0, 0);
  };
  measure();
  root.querySelector("[data-workout-page]")?.addEventListener("focusout", () => requestAnimationFrame(measure));
  if (typeof ResizeObserver === "undefined") return;
  observer = new ResizeObserver(measure);
  // Border box: the safe-area inset changes padding only, which the default box would miss.
  if (header) observer.observe(header, { box: "border-box" });
  if (strip) observer.observe(strip, { box: "border-box" });
  if (dash) observer.observe(dash);
  // Rotation moves the bottom bar without resizing the header.
  observer.observe(document.documentElement);
}

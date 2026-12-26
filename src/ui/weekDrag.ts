/**
 * Touch-first moving for the week view: press and drag a card, or tap a card and then a day.
 * Works on the rendered cards only; staging the move is the caller's job.
 */
const DRAG_START_PX = 6;
/** Drop warnings by origin and target date. An empty string means the drop is recommended. */
type MoveMap = Record<string, Record<string, string>>;

export function wireWeekBoard(
  root: HTMLElement,
  stage: (move: { from: string; to: string; approved: boolean; dragged: boolean }) => void
): void {
  // A re-render during a drag replaces the cards, so clear anything it left behind.
  document.querySelectorAll(".week-ghost").forEach((el) => el.remove());
  const board = root.querySelector<HTMLElement>("[data-week-board]");
  if (!board) return;
  const moves = JSON.parse(board.dataset.weekMoves ?? "{}") as MoveMap;
  const cards = Array.from(board.querySelectorAll<HTMLElement>("[data-week-day]"));
  const hint = board.querySelector<HTMLElement>("[data-week-hint]")!;
  const confirmBox = board.querySelector<HTMLElement>("[data-week-confirm]")!;
  const dateOf = (el: HTMLElement) => el.dataset.weekDay!;
  const cardFor = (date: string) => cards.find((c) => dateOf(c) === date);

  let active: string | null = null;
  let pending: { from: string; to: string; dragged: boolean } | null = null;
  let drag: { card: HTMLElement; id: number; x: number; y: number; ghost: HTMLElement | null; over: string | null } | null = null;
  let suppressClick = false;
  let done = false;

  const activate = (from: string | null, dragging = false) => {
    active = from;
    board.classList.toggle("is-moving", from !== null);
    for (const c of cards) {
      const warning = from === null ? undefined : moves[from]?.[dateOf(c)];
      c.classList.toggle("is-picked", from !== null && dateOf(c) === from);
      c.classList.toggle("drop-ok", warning === "");
      c.classList.toggle("drop-warn", Boolean(warning));
      c.classList.remove("drop-over");
      if (c.hasAttribute("data-draggable")) c.setAttribute("aria-pressed", String(from !== null && dateOf(c) === from));
    }
    const name = from === null ? "" : (cardFor(from)?.dataset.weekLabel ?? "");
    hint.textContent =
      from === null
        ? hint.dataset.defaultHint!
        : dragging
          ? `Drop ${name} on a highlighted day.`
          : `Tap a highlighted day for ${name}.`;
  };

  const closeConfirm = () => {
    pending = null;
    confirmBox.hidden = true;
    board.classList.remove("is-confirming");
    cards.forEach((c) => c.classList.remove("drop-target"));
    activate(null);
  };

  // The caller redraws the week after each move, so these cards take only one.
  const accept = (from: string, to: string, approved: boolean, dragged: boolean) => {
    if (done) return;
    done = true;
    stage({ from, to, approved, dragged });
  };

  const drop = (from: string, to: string, dragged: boolean) => {
    const warning = moves[from]?.[to];
    if (warning === undefined) {
      activate(null);
    } else if (warning === "") {
      activate(null);
      accept(from, to, false, dragged);
    } else {
      pending = { from, to, dragged };
      activate(from);
      cardFor(to)?.classList.add("drop-target");
      confirmBox.querySelector<HTMLElement>("[data-week-confirm-text]")!.textContent = warning;
      confirmBox.classList.toggle("at-top", cards.findIndex((c) => dateOf(c) === to) > 3);
      confirmBox.hidden = false;
      board.classList.add("is-confirming");
      confirmBox.querySelector<HTMLElement>("[data-week-cancel]")?.focus({ preventScroll: true });
    }
  };

  const targetAt = (x: number, y: number): string | null => {
    const hit = cards.find((c) => {
      const r = c.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    return hit && active !== null && moves[active]?.[dateOf(hit)] !== undefined ? dateOf(hit) : null;
  };

  const lift = (d: NonNullable<typeof drag>) => {
    const r = d.card.getBoundingClientRect();
    const ghost = d.card.cloneNode(true) as HTMLElement;
    ghost.className = d.card.className + " week-ghost";
    for (const attr of ["data-week-day", "data-draggable", "data-droppable", "aria-current"]) ghost.removeAttribute(attr);
    ghost.setAttribute("aria-hidden", "true");
    ghost.tabIndex = -1;
    Object.assign(ghost.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
    document.body.append(ghost);
    d.ghost = ghost;
    activate(dateOf(d.card), true);
  };

  const endDrag = () => {
    drag?.ghost?.remove();
    drag = null;
  };

  cards.forEach((card) => {
    card.addEventListener("click", () => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      if (pending || done) return;
      const date = dateOf(card);
      if (active !== null) {
        if (date === active) activate(null);
        else if (moves[active]?.[date] !== undefined) drop(active, date, false);
      } else if (card.hasAttribute("data-draggable")) {
        activate(date);
      }
    });

    if (!card.hasAttribute("data-draggable")) return;
    card.addEventListener("pointerdown", (ev) => {
      suppressClick = false;
      if (pending || done || drag || !ev.isPrimary || ev.button !== 0) return;
      drag = { card, id: ev.pointerId, x: ev.clientX, y: ev.clientY, ghost: null, over: null };
      card.setPointerCapture(ev.pointerId);
    });
    card.addEventListener("pointermove", (ev) => {
      if (!drag || drag.id !== ev.pointerId) return;
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!drag.ghost) {
        if (Math.hypot(dx, dy) < DRAG_START_PX) return;
        lift(drag);
      }
      ev.preventDefault();
      drag.ghost!.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.03)`;
      const over = targetAt(ev.clientX, ev.clientY);
      if (over !== drag.over) {
        drag.over = over;
        cards.forEach((c) => c.classList.toggle("drop-over", dateOf(c) === over));
      }
    });
    card.addEventListener("pointerup", (ev) => {
      if (!drag || drag.id !== ev.pointerId) return;
      const lifted = drag.ghost !== null;
      const from = dateOf(card);
      const to = lifted ? targetAt(ev.clientX, ev.clientY) : null;
      endDrag();
      if (!lifted) return;
      suppressClick = true;
      // The click that follows a drag lands on this card; if none comes, do not eat the next tap.
      window.setTimeout(() => (suppressClick = false), 0);
      if (to) drop(from, to, true);
      else activate(null);
    });
    const cancel = (ev: PointerEvent) => {
      if (!drag || drag.id !== ev.pointerId) return;
      const lifted = drag.ghost !== null;
      endDrag();
      if (lifted) activate(null);
    };
    card.addEventListener("pointercancel", cancel);
    card.addEventListener("lostpointercapture", cancel);
  });

  board.querySelector("[data-week-cancel]")?.addEventListener("click", closeConfirm);
  board.querySelector("[data-week-approve]")?.addEventListener("click", () => {
    if (pending) accept(pending.from, pending.to, true, pending.dragged);
  });
  // Escape backs out of the move first; a second Escape closes the week.
  board.closest<HTMLElement>("[data-week-card]")?.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || (!pending && active === null)) return;
    ev.preventDefault();
    ev.stopPropagation();
    endDrag();
    closeConfirm();
  });
}

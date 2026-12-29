import type { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import type { BetaSessionEventCategory, BetaSessionEventRecord } from "../db/schema.ts";
import { loadRedactionSecrets, newId, pruneOldest, redactBetaValue } from "./redact.ts";

/** Ring buffer: keep the newest 2,000 session events. */
export const BETA_SESSION_EVENT_CAP = 2000;
const PRUNE_EVERY = 25;

let boundDb: FitnessDb | null = null;
let chain: Promise<void> = Promise.resolve();
let writesSincePrune = 0;
const lastSignature = new Map<string, string>();

export function bindBetaSessionDb(db: FitnessDb | null): void {
  boundDb = db;
}

export interface BetaSessionEventInput {
  category: BetaSessionEventCategory;
  name: string;
  detail?: unknown;
  /** When set, an event identical to the previous one with the same key is skipped. */
  dedupeKey?: string;
  now?: Date;
}

async function writeEvent(db: FitnessDb, input: BetaSessionEventInput): Promise<void> {
  const secrets = await loadRedactionSecrets(db);
  const detail = redactBetaValue(input.detail ?? null, secrets);
  if (input.dedupeKey) {
    const sig = JSON.stringify(detail);
    if (lastSignature.get(input.dedupeKey) === sig) return;
    lastSignature.set(input.dedupeKey, sig);
  }
  const record: BetaSessionEventRecord = {
    id: newId(),
    created_at: formatIsoWithOffset(input.now ?? new Date()),
    category: input.category,
    name: String(redactBetaValue(input.name, secrets)),
    detail
  };
  await db.add("beta_session_events", record);
  writesSincePrune += 1;
  if (writesSincePrune >= PRUNE_EVERY || (await db.count("beta_session_events")) > BETA_SESSION_EVENT_CAP) {
    writesSincePrune = 0;
    await pruneOldest(db, "beta_session_events", BETA_SESSION_EVENT_CAP);
  }
}

/**
 * Queues a local session event write and returns immediately, so UI rendering
 * and animations never wait on IndexedDB. Failures are swallowed.
 */
export function recordBetaSessionEvent(input: BetaSessionEventInput, db: FitnessDb | null = boundDb): void {
  if (!db) return;
  chain = chain.then(() => writeEvent(db, input)).catch(() => undefined);
}

/** Waits for queued writes (used before building a report and in tests). */
export async function flushBetaSessionEvents(): Promise<void> {
  let prev: Promise<void>;
  do {
    prev = chain;
    await prev;
  } while (prev !== chain);
}

export async function listBetaSessionEvents(db: FitnessDb): Promise<BetaSessionEventRecord[]> {
  const all = await db.getAll("beta_session_events");
  return all.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function resetBetaSessionDedupeForTests(): void {
  lastSignature.clear();
}

const SECRET_FIELD_RE = /key|token|secret|password|code|verifier/i;

function describeTarget(el: Element): Record<string, unknown> {
  const target = el.closest<HTMLElement>("button, a, summary, input, select, textarea, [data-action], [data-nav], label") ?? (el as HTMLElement);
  const out: Record<string, unknown> = { tag: target.tagName.toLowerCase() };
  const ds = target.dataset ?? {};
  if (ds.action) out.action = ds.action;
  if (ds.nav) out.nav = ds.nav;
  if (ds.submenu) out.submenu = ds.submenu;
  const form = target.closest("form");
  if (form?.dataset.form) out.form = form.dataset.form;
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
    out.field = target.name || target.id || null;
    out.input_type = target instanceof HTMLInputElement ? target.type : target.tagName.toLowerCase();
    // Never record typed values; only the resulting checked state of toggles.
    if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) {
      out.checked = target.checked;
    }
    if (SECRET_FIELD_RE.test(String(out.field ?? "")) || (target instanceof HTMLInputElement && target.type === "password")) {
      out.secret_field = true;
    }
  } else {
    const label = (target.getAttribute("aria-label") ?? target.textContent ?? "").replace(/\s+/g, " ").trim();
    if (label) out.label = label.slice(0, 80);
  }
  return out;
}

function visibleText(el: Element | null, max = 1500): string | null {
  if (!el) return null;
  const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export interface RenderSnapshotState {
  tab: string;
  settingsSubmenu?: string;
  onboardingStep?: number;
  notifications?: ReadonlyArray<{ level: string; text: string }>;
}

let lastNav: string | null = null;
let lastNotifications = "";

/** Records navigation changes, notices, widget snapshots and the visible screen after a render. */
export function captureRenderSnapshot(root: HTMLElement, state: RenderSnapshotState): void {
  try {
    const nav = JSON.stringify([state.tab, state.tab === "settings" ? state.settingsSubmenu ?? "menu" : null, state.tab === "onboarding" ? state.onboardingStep ?? null : null]);
    if (nav !== lastNav) {
      const prev = lastNav ? (JSON.parse(lastNav) as unknown[]) : null;
      lastNav = nav;
      recordBetaSessionEvent({
        category: "navigation",
        name: state.tab === "settings" ? "settings:" + (state.settingsSubmenu ?? "menu") : state.tab,
        detail: { tab: state.tab, settings_submenu: state.settingsSubmenu ?? null, onboarding_step: state.onboardingStep ?? null, previous: prev }
      });
    }

    const notes = (state.notifications ?? []).map((n) => ({ level: n.level, text: n.text }));
    const notesSig = JSON.stringify(notes.slice(0, 5));
    if (notesSig !== lastNotifications) {
      lastNotifications = notesSig;
      if (notes.length > 0) {
        recordBetaSessionEvent({ category: "notice", name: "notifications", detail: { latest: notes.slice(0, 5) } });
      }
    }

    if (state.tab === "home") {
      const widgets = Array.from(root.querySelectorAll<HTMLElement>(".widget-panel"));
      for (const w of widgets) {
        const title = (w.querySelector(".widget-title")?.textContent ?? "widget").replace(/\s+/g, " ").trim();
        recordBetaSessionEvent({
          category: "widget",
          name: title,
          detail: { title, text: visibleText(w, 1200) },
          dedupeKey: "widget:" + title
        });
      }
      const main = root.querySelector("main");
      const planHeading = main
        ? Array.from(main.querySelectorAll<HTMLElement>("h2, h3, .card")).find((el) => /today/i.test(el.querySelector("h2, h3")?.textContent ?? el.textContent ?? ""))
        : undefined;
      if (planHeading) {
        const card = planHeading.closest(".card") ?? planHeading;
        recordBetaSessionEvent({
          category: "widget",
          name: "Today's Plan",
          detail: { text: visibleText(card, 1500) },
          dedupeKey: "widget:today-plan"
        });
      }
    }

    recordBetaSessionEvent({
      category: "screen",
      name: "visible_output",
      detail: { tab: state.tab, text: visibleText(root.querySelector("main"), 4000) },
      dedupeKey: "screen"
    });
  } catch {
    // Capture must never break rendering.
  }
}

let installed = false;

/** Installs passive listeners for taps, form submits, changes, and uncaught errors. */
export function installBetaSessionCapture(db: FitnessDb): void {
  bindBetaSessionDb(db);
  if (installed || typeof document === "undefined") return;
  installed = true;

  document.addEventListener(
    "click",
    (ev) => {
      const t = ev.target;
      if (t instanceof Element) recordBetaSessionEvent({ category: "interaction", name: "tap", detail: describeTarget(t) });
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    "submit",
    (ev) => {
      const t = ev.target;
      if (t instanceof HTMLFormElement) {
        recordBetaSessionEvent({
          category: "interaction",
          name: "form_submit",
          detail: { form: t.dataset.form ?? t.id ?? null, fields: Array.from(t.elements).map((e) => (e as HTMLInputElement).name).filter(Boolean) }
        });
      }
    },
    { capture: true, passive: true }
  );
  document.addEventListener(
    "change",
    (ev) => {
      const t = ev.target;
      if (t instanceof Element) recordBetaSessionEvent({ category: "interaction", name: "change", detail: describeTarget(t) });
    },
    { capture: true, passive: true }
  );
  window.addEventListener("error", (ev) => {
    recordBetaSessionEvent({
      category: "error",
      name: "uncaught_error",
      detail: { message: ev.message, source: ev.filename ? ev.filename.split("/").pop() : null, line: ev.lineno, column: ev.colno }
    });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const reason: unknown = ev.reason;
    recordBetaSessionEvent({
      category: "error",
      name: "unhandled_rejection",
      detail: { message: reason instanceof Error ? reason.message : String(reason) }
    });
  });
}

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PREVIEW_MS,
  ingestNotice,
  markNotificationsRead,
  marqueePlan,
  notificationCounts,
  pillLayout,
  renderNotificationBell,
  renderNotificationSheet
} from "./notificationCenter.ts";
import type { AppState } from "./state.ts";

const make = (patch: Partial<AppState> = {}) =>
  ({ tab: "history", notice: null, persistence: { persisted: true }, waitingSwUpdate: null, ...patch }) as unknown as AppState;
const say = (state: AppState, text: string, type: "ok" | "warn" | "error" = "ok", now = 0) => {
  state.notice = { type, text };
  ingestNotice(state, now);
};

describe("Notification Center", () => {
  it("moves each status message into the list and previews it for 10 seconds, restarting for a newer one", () => {
    const state = make();
    say(state, "Set updated.", "ok", 1000);
    expect(state.notice).toBeNull();
    expect(state.notificationPreview).toMatchObject({ text: "Set updated.", until: 1000 + PREVIEW_MS });
    expect(PREVIEW_MS).toBe(10_000);
    const first = state.notificationPreview!.id;
    say(state, "Export failed.", "error", 5000);
    expect(state.notificationPreview).toMatchObject({ text: "Export failed.", level: "danger", until: 15_000 });
    expect(state.notificationPreview!.id).not.toBe(first);
    expect(state.notifications!.map((n) => n.text)).toEqual(["Export failed.", "Set updated."]);
    // The same message again moves up instead of piling up.
    say(state, "Set updated.", "ok", 6000);
    expect(state.notifications).toHaveLength(2);
  });

  it("counts unread messages plus everything waiting for an action", () => {
    const state = make({ tab: "home", homeNoticeCount: 2 });
    say(state, "Saved.");
    expect(notificationCounts(state)).toEqual({ rows: 3, badge: 3 });
    state.tab = "prs";
    expect(notificationCounts(state)).toEqual({ rows: 1, badge: 1 });
    markNotificationsRead(state);
    expect(notificationCounts(state)).toEqual({ rows: 1, badge: 0 });
    expect(renderNotificationBell(state, false)).not.toContain("notif-badge");
    expect(renderNotificationBell(make(), false)).toBe("");
  });

  it("lists messages and the former banners in the sheet, with their actions", () => {
    const state = make({ notificationsOpen: true, waitingSwUpdate: () => {}, persistence: { persisted: false } as never });
    say(state, "<b>Saved</b>");
    say(state, "Second.");
    expect(state.notificationPreview).toBeFalsy();
    const html = renderNotificationSheet(state);
    expect(html).toContain("Notifications (4)");
    for (const a of ["apply-sw-update", "request-persist", "dismiss-notification", "clear-notifications"]) expect(html).toContain(`data-action="${a}"`);
    expect(html).toContain("&lt;b&gt;Saved&lt;/b&gt;");
    const empty = make({ notificationsOpen: true });
    expect(renderNotificationSheet(empty)).toBe("");
    expect(empty.notificationsOpen).toBe(false);
  });

  it("keeps the pill inside the header and off the title at every phone width", () => {
    for (const width of [320, 375, 390, 430, 768]) {
      const brandLeft = Math.max(14, width / 2 - 346);
      const right = width - brandLeft + 4;
      for (const bellRight of [right, right - 42]) {
        for (const textWidth of [40, 150, 900]) {
          const titleLeft = width / 2 - 55;
          const p = pillLayout({ brandLeft, titleLeft, titleWidth: 110, bellRight, textWidth, leftControlRight: null });
          const left = bellRight - p.width;
          expect(left).toBeGreaterThanOrEqual(titleLeft + p.titleShift + 110 + 10);
          expect(titleLeft + p.titleShift).toBeGreaterThanOrEqual(brandLeft - 1);
          const w = pillLayout({ brandLeft, titleLeft, titleWidth: 110, bellRight, textWidth, leftControlRight: 80 });
          expect(bellRight - w.width).toBeGreaterThanOrEqual(90);
        }
      }
    }
  });

  it("scrolls only text that does not fit, and reaches the end before the pill closes", () => {
    expect(marqueePlan(120, 180)).toBeNull();
    for (const extra of [20, 120, 400]) {
      const plan = marqueePlan(180 + extra, 180)!;
      expect(plan.distance).toBe(extra);
      expect(plan.durationMs + 1300).toBeLessThan(PREVIEW_MS);
    }
  });

  it("leaves no notice bar above the page", () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
    const main = read("../main.ts");
    expect(main).not.toMatch(/noticeRow|noticeBanner|persistenceBanner|swBanner|dismiss-notice/);
    expect(main).toContain("ingestNotice(state);");
    // Nothing else draws state.notice itself.
    const views = readdirSync(new URL("./", import.meta.url)).filter((f) => f.endsWith("View.ts"));
    for (const f of views) expect(read("./" + f), f).not.toContain("state.notice");
  });
});

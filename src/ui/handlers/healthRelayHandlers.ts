import { DEFAULT_HAE_RELAY_URL } from "../../data/healthAutoExportSync.ts";
import {
  clearHealthAutoExportRelay,
  normalizeRelayUrl,
  saveAndTestHealthAutoExportRelay,
  syncHealthAutoExportFromRelay
} from "../../data/healthAutoExportSync.ts";
import { getAppSetting } from "../../data/settingsStore.ts";
import { healthRelayUiState } from "../healthRelayView.ts";
import type { HandlerContext } from "./context.ts";

export function wireHealthRelayHandlers({ root, state, render }: HandlerContext): void {
  const form = root.querySelector<HTMLFormElement>('[data-form="hae-relay"]');
  if (!form) return;
  const urlInput = form.querySelector<HTMLInputElement>('[name="hae_relay_url"]');
  const tokenInput = form.querySelector<HTMLInputElement>('[name="hae_relay_token"]');
  const ui = healthRelayUiState(state.db);

  const run = async (label: string, action: () => Promise<void>) => {
    if (ui.busy) return;
    ui.busy = label;
    const buttons = Array.from(form.querySelectorAll<HTMLButtonElement>("button"));
    buttons.forEach((button) => { button.disabled = true; });
    if (urlInput) urlInput.disabled = true;
    if (tokenInput) tokenInput.disabled = true;
    const status = root.querySelector<HTMLElement>("[data-hae-relay-status]");
    if (status) status.textContent = label;
    try {
      await action();
    } catch {
      state.notice = { type: "error", text: "Could not update the Health Auto Export relay settings." };
    } finally {
      ui.busy = null;
      await render(root, state);
    }
  };

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const url = urlInput?.value ?? "";
    const token = tokenInput?.value ?? "";
    void run("Saving and testing relay…", async () => {
      ui.draftUrl = url;
      const result = await saveAndTestHealthAutoExportRelay(state.db, url, token);
      if (result.ok) ui.draftUrl = null;
      else {
        const saved = (await getAppSetting<string>(state.db, "hae_relay_url", "")) || DEFAULT_HAE_RELAY_URL;
        try {
          if (saved && normalizeRelayUrl(url) === saved) ui.draftUrl = null;
        } catch {
          // Keep the invalid URL in the field so the user can correct it.
        }
      }
      state.notice = { type: result.ok ? "ok" : "error", text: result.message };
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-sync"]')?.addEventListener("click", () => {
    const url = urlInput?.value ?? "";
    const token = tokenInput?.value ?? "";
    void run("Syncing Apple Health…", async () => {
      const saved = (await getAppSetting<string>(state.db, "hae_relay_url", "")) || DEFAULT_HAE_RELAY_URL;
      let normalized = "";
      try { normalized = normalizeRelayUrl(url); } catch { /* reported below */ }
      if (token.trim() || normalized !== saved) {
        ui.draftUrl = url;
        state.notice = { type: "warn", text: "Tap Save & Test to save your relay changes before syncing." };
        return;
      }
      const result = await syncHealthAutoExportFromRelay(state.db, { force: true });
      if (result.status === "synced") {
        const { metrics_added, workouts_added } = result.imported.summary;
        state.notice = { type: "ok", text: `Apple Health synced: ${metrics_added} new metrics and ${workouts_added} new workouts.` };
      } else if (result.status === "up_to_date") {
        state.notice = { type: "ok", text: "Apple Health is up to date." };
      } else if (result.status === "error") {
        state.notice = { type: "error", text: result.message };
      } else if (result.status === "unconfigured") {
        state.notice = { type: "warn", text: "Save your relay URL and sync token first." };
      }
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-clear"]')?.addEventListener("click", () => {
    void run("Clearing relay settings…", async () => {
      await clearHealthAutoExportRelay(state.db);
      ui.draftUrl = null;
      state.notice = { type: "ok", text: "Automatic sync disconnected on this device. Imported health data was kept." };
    });
  });
}

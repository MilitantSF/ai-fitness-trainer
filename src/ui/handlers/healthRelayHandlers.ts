import { DEFAULT_HAE_RELAY_URL } from "../../data/healthAutoExportSync.ts";
import {
  clearHealthAutoExportRelay,
  generateAndRegisterSyncToken,
  getSavedSyncCode,
  syncCodeHeaderValue,
  testSavedHealthAutoExportConnection,
  normalizeRelayUrl,
  saveAndTestHealthAutoExportRelay,
  syncHealthAutoExportFromRelay
} from "../../data/healthAutoExportSync.ts";
import { getAppSetting } from "../../data/settingsStore.ts";
import { healthRelayUiState } from "../healthRelayView.ts";
import type { HandlerContext } from "./context.ts";

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the older copy method.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

const MASKED_SYNC_CODE = "••••••••••••";

export function wireHealthRelayHandlers(ctx: HandlerContext): void {
  const { root } = ctx;
  const copyButtons = typeof root.querySelectorAll === "function"
    ? Array.from(root.querySelectorAll<HTMLButtonElement>('[data-action="copy-text"]'))
    : [];
  copyButtons.forEach((button) => {
    button.addEventListener("click", async () => {
      const target = button.dataset.copyTarget ? document.getElementById(button.dataset.copyTarget) : null;
      const text = target?.textContent?.trim() ?? "";
      const ok = text ? await copyText(text) : false;
      const original = button.textContent;
      button.textContent = ok ? "Copied" : "Copy failed";
      window.setTimeout(() => {
        button.textContent = original;
      }, 1600);
    });
  });

  // Onboarding and Settings can each show the setup form; wire every one on screen.
  const first = root.querySelector<HTMLFormElement>('[data-form="hae-relay"]');
  const forms = !first
    ? []
    : typeof root.querySelectorAll === "function"
      ? Array.from(root.querySelectorAll<HTMLFormElement>('[data-form="hae-relay"]'))
      : [first];
  if (first && !forms.includes(first)) forms.unshift(first);
  forms.forEach((form) => wireRelayForm(form, ctx));
}

function wireRelayForm(form: HTMLFormElement, { root, state, render }: HandlerContext): void {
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
    const scope = form.parentElement ?? root;
    const statuses = typeof scope.querySelectorAll === "function"
      ? Array.from(scope.querySelectorAll<HTMLElement>("[data-hae-relay-status]"))
      : [scope.querySelector<HTMLElement>("[data-hae-relay-status]")].filter((el): el is HTMLElement => Boolean(el));
    statuses.forEach((status) => {
      status.textContent = label;
    });
    try {
      await action();
    } catch {
      state.notice = { type: "error", text: "Could not update Apple Health sync. Please try again." };
    } finally {
      ui.busy = null;
      await render(root, state);
    }
  };

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const url = urlInput?.value || DEFAULT_HAE_RELAY_URL;
    const token = tokenInput?.value ?? "";
    void run("Saving and testing…", async () => {
      ui.draftUrl = url;
      const result = await saveAndTestHealthAutoExportRelay(state.db, url, token);
      if (result.ok) ui.draftUrl = null;
      else {
        const saved = (await getAppSetting<string>(state.db, "hae_relay_url", "")) || DEFAULT_HAE_RELAY_URL;
        try {
          if (saved && normalizeRelayUrl(url) === saved) ui.draftUrl = null;
        } catch {
          // Keep the invalid URL in the field so it can be corrected.
        }
      }
      state.notice = { type: result.ok ? "ok" : "error", text: result.message };
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-sync"]')?.addEventListener("click", () => {
    const url = urlInput?.value || DEFAULT_HAE_RELAY_URL;
    const token = tokenInput?.value ?? "";
    void run("Syncing Apple Health…", async () => {
      const saved = (await getAppSetting<string>(state.db, "hae_relay_url", "")) || DEFAULT_HAE_RELAY_URL;
      let normalized = "";
      try { normalized = normalizeRelayUrl(url); } catch { /* reported below */ }
      if (token.trim() || normalized !== saved) {
        ui.draftUrl = url;
        state.notice = { type: "warn", text: "Tap Save & Test to save your changes before syncing." };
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
        state.notice = { type: "warn", text: "Tap Create my sync code first." };
      }
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-create-sync-code"]')?.addEventListener("click", () => {
    void run("Creating your sync code…", async () => {
      const result = await generateAndRegisterSyncToken(state.db);
      state.notice = { type: result.ok ? "ok" : "error", text: result.message };
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-test"]')?.addEventListener("click", () => {
    void run("Testing connection…", async () => {
      const result = await testSavedHealthAutoExportConnection(state.db);
      state.notice = { type: result.ok ? "ok" : "error", text: result.message };
    });
  });

  const codeDisplay = form.querySelector<HTMLElement>("[data-hae-sync-code-display]");
  form.querySelector<HTMLButtonElement>('[data-action="hae-sync-code-toggle"]')?.addEventListener("click", (ev) => {
    const button = ev.currentTarget as HTMLButtonElement;
    void (async () => {
      if (!codeDisplay) return;
      const shown = button.getAttribute("aria-pressed") === "true";
      if (shown) {
        codeDisplay.textContent = MASKED_SYNC_CODE;
        codeDisplay.setAttribute("aria-label", "Sync code hidden");
        button.setAttribute("aria-pressed", "false");
        button.textContent = "Show";
        return;
      }
      const token = await getSavedSyncCode(state.db);
      if (!token) return;
      codeDisplay.textContent = syncCodeHeaderValue(token);
      codeDisplay.setAttribute("aria-label", "Sync code header value");
      button.setAttribute("aria-pressed", "true");
      button.textContent = "Hide";
    })();
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-sync-code-copy"]')?.addEventListener("click", (ev) => {
    const button = ev.currentTarget as HTMLButtonElement;
    void (async () => {
      const token = await getSavedSyncCode(state.db);
      const ok = token ? await copyText(syncCodeHeaderValue(token)) : false;
      const original = "Copy";
      button.textContent = ok ? "Copied" : "Copy failed";
      window.setTimeout(() => {
        button.textContent = original;
      }, 1600);
    })();
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-clear"]')?.addEventListener("click", () => {
    const confirmed =
      typeof globalThis.confirm !== "function" ||
      globalThis.confirm("Disconnect Apple Health automatic sync on this phone? Your already imported health data will be kept.");
    if (!confirmed) return;
    void run("Disconnecting Apple Health…", async () => {
      await clearHealthAutoExportRelay(state.db);
      ui.draftUrl = null;
      state.notice = { type: "ok", text: "Apple Health automatic sync disconnected on this phone. Imported health data was kept." };
    });
  });
}

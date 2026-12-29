import { DEFAULT_HAE_RELAY_URL } from "../../data/healthAutoExportSync.ts";
import {
  clearHealthAutoExportRelay,
  ensureSyncCode,
  generateAndRegisterSyncToken,
  getSavedSyncCode,
  syncCodeHeaderValue,
  testSavedHealthAutoExportConnection,
  normalizeRelayUrl,
  saveAndTestHealthAutoExportRelay,
  syncHealthAutoExportFromRelay
} from "../../data/healthAutoExportSync.ts";
import { getAppSetting, loadIntegrationSettings } from "../../data/settingsStore.ts";
import { appleHealthHasReceivedData, healthRelayUiState, markSetupLinkUsed } from "../healthRelayView.ts";
import { buildHaeSetupLink, type HaeSetupKind } from "../../data/healthAutoExportDeepLink.ts";
import type { FitnessDb } from "../../db/client.ts";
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

/**
 * Setup links built after a sync code was just created. Kept in memory only, never in the page,
 * so the follow-up tap can open Health Auto Export directly from the user's gesture.
 */
const readySetupLinks = new Map<HaeSetupKind, string>();

/** Saved sync code and service URL loaded ahead of the tap, so opening the link stays inside the user's gesture. */
const preloaded = new WeakMap<FitnessDb, { token: string | null; url: string }>();

async function preloadSyncCode(db: FitnessDb): Promise<void> {
  try {
    const [token, url] = await Promise.all([
      getSavedSyncCode(db),
      getAppSetting<string>(db, "hae_relay_url", "")
    ]);
    preloaded.set(db, { token, url });
  } catch {
    preloaded.delete(db);
  }
}

function wireSetupButtons(form: HTMLFormElement, ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const section = (typeof form.closest === "function" ? form.closest<HTMLElement>(".hae-relay") : null) ?? form;
  const ui = healthRelayUiState(state.db);
  const buttons = typeof section.querySelectorAll === "function"
    ? Array.from(section.querySelectorAll<HTMLButtonElement>('[data-action="hae-setup-link"]')).filter((b) => b.dataset?.action === "hae-setup-link")
    : [];
  const label = (kind: HaeSetupKind) => (kind === "workouts" ? "Set up Workouts" : "Set up Health Metrics");

  const showHint = (text: string) => {
    const hint = section.querySelector<HTMLElement>("[data-hae-setup-hint]");
    if (!hint) return;
    hint.textContent = text;
    hint.hidden = false;
  };

  const openLink = (link: string) => {
    markSetupLinkUsed();
    window.location.href = link;
  };

  // Offer a direct follow-up tap for any link prepared after code creation.
  buttons.forEach((button) => {
    const kind: HaeSetupKind = button.dataset?.haeSetup === "workouts" ? "workouts" : "metrics";
    if (readySetupLinks.has(kind)) button.textContent = "Open Health Auto Export";
  });

  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      const kind: HaeSetupKind = button.dataset?.haeSetup === "workouts" ? "workouts" : "metrics";
      const ready = readySetupLinks.get(kind);
      if (ready) {
        readySetupLinks.delete(kind);
        button.textContent = label(kind);
        openLink(ready);
        return;
      }
      if (ui.busy) return;
      const cached = preloaded.get(state.db);
      if (cached?.token) {
        // Saved code is already in memory, so the link opens synchronously inside this tap.
        openLink(buildHaeSetupLink(kind, cached.token, cached.url));
        return;
      }
      void (async () => {
        const saved = await getSavedSyncCode(state.db);
        const relayUrl = await getAppSetting<string>(state.db, "hae_relay_url", "");
        preloaded.set(state.db, { token: saved, url: relayUrl });
        if (saved) {
          // Existing code: reuse it. Build the link now and open it.
          openLink(buildHaeSetupLink(kind, saved, relayUrl));
          return;
        }
        ui.busy = "Creating your sync code…";
        button.disabled = true;
        showHint("Creating your sync code…");
        let link: string | null = null;
        try {
          const ensured = await ensureSyncCode(state.db);
          if (!ensured.token) {
            state.notice = { type: "error", text: ensured.message };
          } else {
            const url = await getAppSetting<string>(state.db, "hae_relay_url", "");
            link = buildHaeSetupLink(kind, ensured.token, url);
          }
        } finally {
          ui.busy = null;
        }
        if (link) {
          readySetupLinks.set(kind, link);
          state.notice = {
            type: "ok",
            text: `Your sync code is ready. Tap "Open Health Auto Export" to ${kind === "workouts" ? "set up Workouts" : "set up Health Metrics"}.`
          };
        }
        await render(root, state);
      })().catch(async () => {
        ui.busy = null;
        state.notice = { type: "error", text: "Could not prepare the Health Auto Export setup. Please try again." };
        await render(root, state);
      });
    });
  });
}

function wireRelayForm(form: HTMLFormElement, ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  void preloadSyncCode(state.db);
  wireSetupButtons(form, ctx);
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
        const current = await loadIntegrationSettings(state.db);
        state.notice = appleHealthHasReceivedData(current)
          ? { type: "ok", text: "Apple Health is up to date." }
          : {
              type: "warn",
              text: "Waiting for data. Nothing has arrived from Health Auto Export yet. Finish setup there, tap Run Now, then check again in about a minute."
            };
      } else if (result.status === "error") {
        state.notice = { type: "error", text: result.message };
      } else if (result.status === "unconfigured") {
        state.notice = { type: "warn", text: "Tap Set up Health Metrics first." };
      }
    });
  });

  form.querySelector<HTMLButtonElement>('[data-action="hae-create-sync-code"]')?.addEventListener("click", () => {
    void run("Creating your sync code…", async () => {
      if (await getSavedSyncCode(state.db)) {
        state.notice = { type: "ok", text: "Your sync code is already saved. Use the setup buttons to open Health Auto Export." };
        return;
      }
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

  const codeDisplays = typeof form.querySelectorAll === "function"
    ? Array.from(form.querySelectorAll<HTMLElement>("[data-hae-sync-code-display]"))
    : [];
  if (codeDisplays.length === 0) {
    const single = form.querySelector<HTMLElement>("[data-hae-sync-code-display]");
    if (single) codeDisplays.push(single);
  }
  const codeDisplay = codeDisplays[0] ?? null;
  form.querySelector<HTMLButtonElement>('[data-action="hae-sync-code-toggle"]')?.addEventListener("click", (ev) => {
    const button = ev.currentTarget as HTMLButtonElement;
    void (async () => {
      if (!codeDisplay) return;
      const shown = button.getAttribute("aria-pressed") === "true";
      if (shown) {
        codeDisplays.forEach((el) => {
          el.textContent = MASKED_SYNC_CODE;
          el.setAttribute("aria-label", "Sync code hidden");
        });
        button.setAttribute("aria-pressed", "false");
        button.textContent = "Show";
        return;
      }
      const token = await getSavedSyncCode(state.db);
      if (!token) return;
      const value = syncCodeHeaderValue(token);
      codeDisplays.forEach((el) => {
        el.textContent = value;
        el.setAttribute("aria-label", "Sync code header value");
      });
      button.setAttribute("aria-pressed", "true");
      button.textContent = "Hide";
    })();
  });

  const copyButtonsForCode = (typeof form.querySelectorAll === "function"
    ? Array.from(form.querySelectorAll<HTMLButtonElement>('[data-action="hae-sync-code-copy"]')).filter((b) => b.dataset?.action === "hae-sync-code-copy")
    : []
  );
  if (copyButtonsForCode.length === 0) {
    const single = form.querySelector<HTMLButtonElement>('[data-action="hae-sync-code-copy"]');
    if (single) copyButtonsForCode.push(single);
  }
  copyButtonsForCode.forEach((copyButton) => copyButton.addEventListener("click", (ev) => {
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
  }));

  form.querySelector<HTMLButtonElement>('[data-action="hae-relay-clear"]')?.addEventListener("click", () => {
    const confirmed =
      typeof globalThis.confirm !== "function" ||
      globalThis.confirm("Disconnect Apple Health automatic sync on this phone? Your already imported health data will be kept.");
    if (!confirmed) return;
    void run("Disconnecting Apple Health…", async () => {
      await clearHealthAutoExportRelay(state.db);
      readySetupLinks.clear();
      preloaded.delete(state.db);
      ui.draftUrl = null;
      state.notice = { type: "ok", text: "Apple Health automatic sync disconnected on this phone. Imported health data was kept." };
    });
  });
}

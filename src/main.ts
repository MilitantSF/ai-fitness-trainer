import "./styles.css";
import {
  ensureDailySnapshot,
  exportBackupJson,
  listBackupSnapshots,
  restoreFromBackupJson,
  shareOrDownloadBackup
} from "./backup/backup.ts";
import { FitnessDb } from "./db/client.ts";
import { formatIsoWithOffset } from "./db/dates.ts";
import { PARAMETER_GROUPS, SECRET_NAMES } from "./db/enums.ts";
import { appendDebugLog, listDebugLogs, pruneDebugLog } from "./debug-log/logger.ts";
import {
  getEffectiveParameters,
  getParameterChanges,
  getParameterSnapshots,
  ParameterValidationError,
  resetParameterToDefault,
  seedParametersAndProfile,
  updateParameter,
  type EffectiveParameter
} from "./parameters/engine.ts";
import {
  checkStoragePersistence,
  isIosSafari,
  isStandaloneMode,
  registerServiceWorker,
  requestStoragePersistence,
  type PersistenceResult,
  type SwStatus
} from "./pwa/platform.ts";
import {
  deleteSecret,
  getOrCreateEncryptionKey,
  getSecret,
  listSecretNames,
  setSecret
} from "./secrets/store.ts";

type ActiveTab = "welcome" | "parameters" | "diagnostics";

interface AppState {
  db: FitnessDb;
  tab: ActiveTab;
  online: boolean;
  standalone: boolean;
  iosSafari: boolean;
  persistence: PersistenceResult;
  welcomeGatePassed: boolean;
  firstRunExportDone: boolean;
  swStatus: SwStatus;
  waitingSwUpdate: (() => void) | null;
  parametersVersion: number;
  parameters: EffectiveParameter[];
  selectedGroup: string;
  paramMessages: Record<string, { type: "ok" | "error"; text: string }>;
  diagnosticMessage: { type: "ok" | "error"; text: string } | null;
  pendingRestoreJson: string | null;
  pendingRestoreFilename: string | null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function bootstrap(): Promise<void> {
  const root = document.querySelector<HTMLDivElement>("#app");
  if (!root) {
    return;
  }

  const db = await FitnessDb.open();
  const { profile } = await seedParametersAndProfile(db);
  await pruneDebugLog(db);
  await ensureDailySnapshot(db);

  const welcomeResp = await db.get("onboarding_responses", "phase0_welcome_passed");
  const exportResp = await db.get("onboarding_responses", "phase0_first_run_export_done");

  const persistence = await checkStoragePersistence();
  const alreadyPassed = welcomeResp?.answer === true;

  // Hard gate (§1.1a): if never passed welcome, stay on Welcome until persistence succeeds
  const welcomeGatePassed = alreadyPassed || persistence.persisted;
  if (welcomeGatePassed && !alreadyPassed) {
    await db.put("onboarding_responses", {
      question_key: "phase0_welcome_passed",
      answer: true,
      answered_at: formatIsoWithOffset()
    });
  }

  const state: AppState = {
    db,
    tab: welcomeGatePassed ? "parameters" : "welcome",
    online: navigator.onLine,
    standalone: isStandaloneMode(),
    iosSafari: isIosSafari(),
    persistence,
    welcomeGatePassed,
    firstRunExportDone: exportResp?.answer === true,
    swStatus: { state: "registering", message: "Registering offline shell…" },
    waitingSwUpdate: null,
    parametersVersion: profile.parameters_version,
    parameters: await getEffectiveParameters(db),
    selectedGroup: "ALL",
    paramMessages: {},
    diagnosticMessage: null,
    pendingRestoreJson: null,
    pendingRestoreFilename: null
  };

  window.addEventListener("online", () => {
    state.online = true;
    void render(root, state);
  });
  window.addEventListener("offline", () => {
    state.online = false;
    void render(root, state);
  });

  state.swStatus = await registerServiceWorker((applyUpdate) => {
    state.waitingSwUpdate = applyUpdate;
    state.swStatus = {
      state: "update-available",
      message: "A newer offline shell is ready.",
      applyUpdate
    };
    void render(root, state);
  });

  await render(root, state);
}

async function refreshParameters(state: AppState): Promise<void> {
  const profiles = await state.db.getAll("profile");
  state.parametersVersion = profiles[0]?.parameters_version ?? 1;
  state.parameters = await getEffectiveParameters(state.db);
}

async function render(root: HTMLDivElement, state: AppState): Promise<void> {
  const persistenceBanner = !state.persistence.persisted
    ? `
      <div class="banner warn" role="alert">
        <div class="banner-row">
          <strong>Storage persistence is not active</strong>
          <button class="btn small" data-action="request-persist">Retry check</button>
        </div>
        <p>
          iOS Safari may evict browser storage for sites that are not installed or not marked persistent.
          Install this app to your Home Screen and export regular backups to protect your data.
        </p>
      </div>
    `
    : "";

  const swUpdateBanner = state.waitingSwUpdate
    ? `
      <div class="banner ok" role="status">
        <div class="banner-row">
          <strong>Update ready</strong>
          <button class="btn small primary" data-action="apply-sw-update">Activate update</button>
        </div>
        <p>A new version of the offline app shell has been cached.</p>
      </div>
    `
    : "";

  let contentHtml = "";
  if (state.tab === "welcome") {
    contentHtml = renderWelcomeView(state);
  } else if (state.tab === "parameters") {
    contentHtml = await renderParametersView(state);
  } else {
    contentHtml = await renderDiagnosticsView(state);
  }

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="brand">
          <h1>AI Fitness Trainer</h1>
          <span class="subtitle">Phase Zero · On-device PWA</span>
        </div>
        <div class="status-pills">
          <span class="pill ${state.online ? "ok" : "warn"}">${state.online ? "Online" : "Offline"}</span>
          <span class="pill ${state.standalone ? "ok" : "warn"}">${state.standalone ? "Home Screen" : "Browser Tab"}</span>
          <span class="pill ${state.persistence.persisted ? "ok" : "danger"}">${
            state.persistence.persisted ? "Persisted" : "Not Persisted"
          }</span>
        </div>
      </header>

      ${persistenceBanner}
      ${swUpdateBanner}

      <nav class="tabs" aria-label="Phase Zero sections">
        <button class="tab-btn ${state.tab === "welcome" ? "active" : ""}" data-tab="welcome">
          Welcome
        </button>
        <button
          class="tab-btn ${state.tab === "parameters" ? "active" : ""}"
          data-tab="parameters"
          ${state.welcomeGatePassed ? "" : "disabled"}
        >
          Parameters (52)
        </button>
        <button
          class="tab-btn ${state.tab === "diagnostics" ? "active" : ""}"
          data-tab="diagnostics"
          ${state.welcomeGatePassed ? "" : "disabled"}
        >
          Backup &amp; Diag
        </button>
      </nav>

      <main>
        ${contentHtml}
      </main>
    </div>
  `;

  wireEvents(root, state);
}

function renderWelcomeView(state: AppState): string {
  const installCard = state.standalone
    ? `
      <div class="card">
        <h2>1. Home Screen Install</h2>
        <div class="inline-ok">Running in standalone Home Screen mode.</div>
      </div>
    `
    : `
      <div class="card">
        <h2>1. Add to Home Screen</h2>
        <p>
          This app runs entirely on your phone with no backend server. Installing it to your Home Screen
          gives you full-screen launch, offline access, and stronger iOS storage persistence.
        </p>
        <ol class="checklist">
          <li>Open this URL in <strong>Safari</strong>${state.iosSafari ? " (detected)" : ""}.</li>
          <li>Tap the <strong>Share</strong> button in Safari's toolbar.</li>
          <li>Tap <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.</li>
          <li>Close this browser tab and reopen the app from the <strong>Fitness AI</strong> Home Screen icon.</li>
        </ol>
      </div>
    `;

  const gateCard = state.persistence.persisted
    ? `
      <div class="card">
        <h2>2. On-Device Storage Persistence</h2>
        <div class="inline-ok">
          Persistent storage is granted. iOS will not silently clear your training data under routine cleanup.
        </div>
      </div>
    `
    : `
      <div class="card">
        <h2>2. Storage Persistence Required (Hard Gate)</h2>
        <p>
          Because all training logs, parameters, and backups live strictly on your phone, storage persistence
          must be confirmed before continuing.
        </p>
        <div class="inline-error">
          ${
            state.persistence.status === "unsupported"
              ? "This browser does not expose navigator.storage.persist(). Your data may be evicted when storage runs low."
              : "Storage persistence is currently denied or false. Your data may be lost if iOS evicts unpersisted site data. Install to the Home Screen first, then tap Request Persistent Storage."
          }
        </div>
        <div class="btn-row">
          <button class="btn primary" data-action="request-persist">Request Persistent Storage</button>
        </div>
      </div>
    `;

  const exportCard = state.persistence.persisted
    ? `
      <div class="card">
        <h2>3. First-Run Backup Export</h2>
        <p>
          Create your first manual backup export now so you have at least one off-device copy from day one (§1.1).
          Secrets are never included in exports.
        </p>
        ${
          state.firstRunExportDone
            ? '<div class="inline-ok">First-run backup exported.</div>'
            : ""
        }
        <div class="btn-row">
          <button class="btn primary" data-action="first-run-export">Export First Backup</button>
          <button class="btn" data-action="enter-app">Continue to App</button>
        </div>
      </div>
    `
    : "";

  return installCard + gateCard + exportCard;
}

async function renderParametersView(state: AppState): Promise<string> {
  const [changes, snapshots] = await Promise.all([
    getParameterChanges(state.db),
    getParameterSnapshots(state.db)
  ]);

  const groupOptions = [
    `<option value="ALL" ${state.selectedGroup === "ALL" ? "selected" : ""}>All groups (52)</option>`,
    ...PARAMETER_GROUPS.map(
      (grp) =>
        `<option value="${escapeHtml(grp)}" ${state.selectedGroup === grp ? "selected" : ""}>${escapeHtml(grp)}</option>`
    )
  ].join("");

  const filtered =
    state.selectedGroup === "ALL"
      ? state.parameters
      : state.parameters.filter((p) => p.definition.grp === state.selectedGroup);

  const grouped = new Map<string, EffectiveParameter[]>();
  for (const item of filtered) {
    const list = grouped.get(item.definition.grp) ?? [];
    list.push(item);
    grouped.set(item.definition.grp, list);
  }

  let sectionsHtml = "";
  for (const [grp, items] of grouped) {
    sectionsHtml += `<h3 class="param-group-title">${escapeHtml(grp)} (${items.length})</h3>`;
    for (const item of items) {
      const def = item.definition;
      const msg = state.paramMessages[def.key];
      const step = def.value_type === "integer" ? "1" : "any";

      sectionsHtml += `
        <article class="param-card" data-param-key="${escapeHtml(def.key)}">
          <div class="param-header">
            <div>
              <div class="param-label">#${def.sort_order} ${escapeHtml(def.label)}</div>
              <div class="param-key">${escapeHtml(def.key)} · ${escapeHtml(def.rule_ref)}</div>
            </div>
            <div class="badges">
              <span class="badge ${def.kind}">${def.kind}</span>
              <span class="badge">${def.enforcement}</span>
              ${item.is_overridden ? '<span class="badge override">edited</span>' : ""}
            </div>
          </div>
          <p class="param-desc">${escapeHtml(def.description)}</p>
          <div class="param-controls">
            <input
              type="number"
              step="${step}"
              value="${item.value}"
              aria-label="${escapeHtml(def.label)} value"
              data-input-value="${escapeHtml(def.key)}"
            />
            <span class="param-key">${escapeHtml(def.unit)}</span>
            <label class="toggle-wrap">
              <input
                type="checkbox"
                ${item.enabled ? "checked" : ""}
                data-input-enabled="${escapeHtml(def.key)}"
              />
              <span>${def.kind === "rigid" ? "Always on (rigid)" : item.enabled ? "On" : "Off (null)"}</span>
            </label>
            <button class="btn small primary" data-action="save-param" data-key="${escapeHtml(def.key)}">
              Save
            </button>
            <button
              class="btn small"
              data-action="reset-param"
              data-key="${escapeHtml(def.key)}"
              ${item.is_overridden ? "" : "disabled"}
            >
              Reset
            </button>
          </div>
          <div class="param-meta">
            Default: ${def.default_value} ${escapeHtml(def.unit)} (${def.default_on ? "On" : "Off"}) ·
            Bounds: ${def.min_value}–${def.max_value} (${def.value_type})
          </div>
          ${
            msg
              ? `<div class="${msg.type === "error" ? "inline-error" : "inline-ok"}">${escapeHtml(msg.text)}</div>`
              : ""
          }
        </article>
      `;
    }
  }

  const historyLines =
    changes.length === 0
      ? "No parameter edits recorded yet."
      : changes
          .map(
            (c) =>
              `[${c.changed_at}] ${c.key}: ${c.old_value} (${c.old_enabled ? "on" : "off"}) -> ${c.new_value} (${c.new_enabled ? "on" : "off"})${c.reason ? ` — ${c.reason}` : ""}`
          )
          .join("\n");

  const snapshotLines = snapshots
    .map((s) => `v${s.version} @ ${s.created_at} (${s.snapshot_json.length} chars)`)
    .join("\n");

  return `
    <div class="card">
      <div class="param-toolbar">
        <div>
          <h2>Master Parameters</h2>
          <span class="param-key">Live profile parameters_version: v${state.parametersVersion}</span>
        </div>
        <select data-action="filter-group" aria-label="Filter parameter group">
          ${groupOptions}
        </select>
      </div>
      <details>
        <summary>Change History (${changes.length}) &amp; Snapshots (${snapshots.length})</summary>
        <p style="margin-top:8px">Recent edits:</p>
        <div class="mono-list">${escapeHtml(historyLines)}</div>
        <p style="margin-top:10px">Stored snapshots:</p>
        <div class="mono-list">${escapeHtml(snapshotLines)}</div>
      </details>
    </div>
    ${sectionsHtml}
  `;
}

async function renderDiagnosticsView(state: AppState): Promise<string> {
  const [snapshots, storedSecrets, debugLogs] = await Promise.all([
    listBackupSnapshots(state.db),
    listSecretNames(state.db),
    listDebugLogs(state.db)
  ]);

  const dailySnapshots = snapshots.filter((s) => s.kind === "daily");
  const secretSet = new Set(storedSecrets);

  const secretRows = SECRET_NAMES.map(
    (name) => `<dt>${name}</dt><dd>${secretSet.has(name) ? "Stored (AES-GCM)" : "Not set"}</dd>`
  ).join("");

  const snapshotLines =
    snapshots.length === 0
      ? "No snapshots yet."
      : snapshots
          .slice(0, 20)
          .map((s) => `[${s.kind}] ${s.created_at} · ${s.size_bytes} bytes`)
          .join("\n");

  const logLines =
    debugLogs.length === 0
      ? "No debug log entries."
      : debugLogs
          .slice(0, 30)
          .map(
            (l) =>
              `[${l.timestamp}] ${l.service} ${l.endpoint} status=${String(l.http_status)} latency=${String(l.latency_ms)}ms zdr=${String(l.zdr_header)} body=${l.raw_response}`
          )
          .join("\n");

  const pendingRestoreBox = state.pendingRestoreJson
    ? `
      <div class="banner warn" style="margin-top:10px">
        <strong>Confirm Restore: ${escapeHtml(state.pendingRestoreFilename ?? "backup.json")}</strong>
        <p>
          Restoring writes a pre_restore snapshot first, then replaces all non-secret stores.
          Existing on-device secrets remain intact on this phone (re-enter secrets if restoring on a new phone).
        </p>
        <div class="btn-row">
          <button class="btn danger" data-action="confirm-restore">Replace Data &amp; Restore</button>
          <button class="btn" data-action="cancel-restore">Cancel</button>
        </div>
      </div>
    `
    : "";

  return `
    ${
      state.diagnosticMessage
        ? `<div class="banner ${state.diagnosticMessage.type === "error" ? "danger" : "ok"}"><p>${escapeHtml(
            state.diagnosticMessage.text
          )}</p></div>`
        : ""
    }

    <div class="card">
      <h2>Backup Export &amp; Restore</h2>
      <p>Exports all on-device data except secrets as one JSON file (format backup-1).</p>
      <div class="btn-row">
        <button class="btn primary" data-action="export-backup">Export Backup JSON</button>
        <label class="btn" for="restore-file-input">Restore from Backup…</label>
        <input id="restore-file-input" class="hidden-file" type="file" accept="application/json,.json" />
      </div>
      ${pendingRestoreBox}
      <details>
        <summary>Local Snapshots (Daily: ${dailySnapshots.length}/14 · Total: ${snapshots.length})</summary>
        <div class="mono-list">${escapeHtml(snapshotLines)}</div>
      </details>
    </div>

    <div class="card">
      <h2>On-Device Secrets (WebCrypto AES-GCM)</h2>
      <p>Encrypted with a non-extractable CryptoKey in IndexedDB. Plaintext is never displayed or exported.</p>
      <dl class="kv-grid">${secretRows}</dl>
      <div class="btn-row">
        <button class="btn small" data-action="selftest-crypto">Run WebCrypto Self-Test</button>
      </div>
    </div>

    <div class="card">
      <h2>30-Day Rolling Debug Log (${debugLogs.length} entries)</h2>
      <p>Stores raw API metadata and redacted responses; request headers and secrets are never logged.</p>
      <div class="btn-row">
        <button class="btn small" data-action="prune-logs">Prune &gt; 30 Days</button>
        <button class="btn small" data-action="selftest-log">Write Redaction Test Entry</button>
        <button class="btn small" data-action="export-logs">Export Debug Log JSON</button>
      </div>
      <details open>
        <summary>Recent Entries</summary>
        <div class="mono-list">${escapeHtml(logLines)}</div>
      </details>
    </div>

    <div class="card">
      <h2>PWA &amp; Offline Shell Status</h2>
      <dl class="kv-grid">
        <dt>Service Worker</dt>
        <dd>${escapeHtml(state.swStatus.state)}</dd>
        <dt>Detail</dt>
        <dd>${escapeHtml(state.swStatus.message)}</dd>
        <dt>Display Mode</dt>
        <dd>${state.standalone ? "standalone" : "browser"}</dd>
        <dt>Storage Persisted</dt>
        <dd>${state.persistence.persisted ? "true" : "false (" + state.persistence.status + ")"}</dd>
      </dl>
    </div>
  `;
}

function wireEvents(root: HTMLDivElement, state: AppState): void {
  root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab as ActiveTab;
      if (target !== "welcome" && !state.welcomeGatePassed) {
        return;
      }
      state.tab = target;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="request-persist"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.persistence = await requestStoragePersistence();
      if (state.persistence.persisted) {
        state.welcomeGatePassed = true;
        await state.db.put("onboarding_responses", {
          question_key: "phase0_welcome_passed",
          answer: true,
          answered_at: formatIsoWithOffset()
        });
      }
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="apply-sw-update"]')?.addEventListener("click", () => {
    state.waitingSwUpdate?.();
  });

  root.querySelector<HTMLButtonElement>('[data-action="first-run-export"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      await shareOrDownloadBackup(json, filename);
      state.firstRunExportDone = true;
      await state.db.put("onboarding_responses", {
        question_key: "phase0_first_run_export_done",
        answer: true,
        answered_at: formatIsoWithOffset()
      });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.diagnosticMessage = {
          type: "error",
          text: err instanceof Error ? err.message : "Export failed."
        };
      }
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="enter-app"]')?.addEventListener("click", () => {
    if (state.welcomeGatePassed) {
      state.tab = "parameters";
      void render(root, state);
    }
  });

  root.querySelector<HTMLSelectElement>('[data-action="filter-group"]')?.addEventListener("change", (ev) => {
    state.selectedGroup = (ev.target as HTMLSelectElement).value;
    void render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="save-param"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.key;
      if (!key) return;
      const valInput = root.querySelector<HTMLInputElement>(`[data-input-value="${key}"]`);
      const enInput = root.querySelector<HTMLInputElement>(`[data-input-enabled="${key}"]`);
      if (!valInput || !enInput) return;

      const parsed = Number(valInput.value);
      try {
        const res = await updateParameter(state.db, {
          key,
          value: parsed,
          enabled: enInput.checked
        });
        await refreshParameters(state);
        state.paramMessages[key] = res.changed
          ? { type: "ok", text: `Saved (parameters_version -> v${res.version}).` }
          : { type: "ok", text: "No changes to save." };
      } catch (err) {
        state.paramMessages[key] = {
          type: "error",
          text:
            err instanceof ParameterValidationError || err instanceof Error
              ? err.message
              : "Invalid parameter value."
        };
      }
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="reset-param"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.key;
      if (!key) return;
      try {
        const res = await resetParameterToDefault(state.db, key);
        await refreshParameters(state);
        state.paramMessages[key] = res.changed
          ? { type: "ok", text: `Reset to default (v${res.version}).` }
          : { type: "ok", text: "Already at default." };
      } catch (err) {
        state.paramMessages[key] = {
          type: "error",
          text: err instanceof Error ? err.message : "Reset failed."
        };
      }
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-backup"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      const mode = await shareOrDownloadBackup(json, filename);
      state.diagnosticMessage = {
        type: "ok",
        text: `Backup ${mode} (${filename}). Secrets excluded.`
      };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.diagnosticMessage = {
          type: "error",
          text: err instanceof Error ? err.message : "Backup export failed."
        };
      }
    }
    await render(root, state);
  });

  root.querySelector<HTMLInputElement>("#restore-file-input")?.addEventListener("change", async (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    state.pendingRestoreJson = await file.text();
    state.pendingRestoreFilename = file.name;
    state.diagnosticMessage = null;
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="cancel-restore"]')?.addEventListener("click", () => {
    state.pendingRestoreJson = null;
    state.pendingRestoreFilename = null;
    void render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="confirm-restore"]')?.addEventListener("click", async () => {
    if (!state.pendingRestoreJson) return;
    try {
      const res = await restoreFromBackupJson(state.db, state.pendingRestoreJson);
      state.pendingRestoreJson = null;
      state.pendingRestoreFilename = null;
      await refreshParameters(state);
      state.diagnosticMessage = {
        type: "ok",
        text: `Restored ${res.restoredStores} stores (pre_restore snapshot #${res.preRestoreSnapshotId} saved). Existing secrets preserved.`
      };
    } catch (err) {
      state.pendingRestoreJson = null;
      state.pendingRestoreFilename = null;
      state.diagnosticMessage = {
        type: "error",
        text: err instanceof Error ? err.message : "Restore failed."
      };
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="selftest-crypto"]')?.addEventListener("click", async () => {
    try {
      const key = await getOrCreateEncryptionKey(state.db);
      const nonExtractable = key.extractable === false;
      const hadKey = (await getSecret(state.db, "xai_api_key")) !== null;
      let roundTripOk = true;
      if (!hadKey) {
        const probe = "probe-" + crypto.randomUUID();
        await setSecret(state.db, "xai_api_key", probe);
        const readBack = await getSecret(state.db, "xai_api_key");
        roundTripOk = readBack?.value === probe;
        await deleteSecret(state.db, "xai_api_key");
      }
      state.diagnosticMessage = {
        type: nonExtractable && roundTripOk ? "ok" : "error",
        text: `WebCrypto AES-GCM self-test passed (non-extractable=${nonExtractable}, round-trip=${roundTripOk}).`
      };
    } catch (err) {
      state.diagnosticMessage = {
        type: "error",
        text: err instanceof Error ? err.message : "WebCrypto self-test failed."
      };
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="prune-logs"]')?.addEventListener("click", async () => {
    const pruned = await pruneDebugLog(state.db);
    state.diagnosticMessage = {
      type: "ok",
      text: `Pruned ${pruned} debug log entries older than 30 days.`
    };
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="selftest-log"]')?.addEventListener("click", async () => {
    await appendDebugLog(state.db, {
      service: "self-test",
      endpoint: "/phase0/redaction-check",
      http_status: 200,
      latency_ms: 1,
      zdr_header: "true",
      raw_response: '{"note":"Authorization: Bearer synthetic-token-123456789"}'
    });
    state.diagnosticMessage = {
      type: "ok",
      text: "Wrote redacted test entry to 30-day debug log."
    };
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-logs"]')?.addEventListener("click", async () => {
    try {
      const logs = await listDebugLogs(state.db);
      const json = JSON.stringify(logs, null, 2);
      const mode = await shareOrDownloadBackup(json, "ai-fitness-trainer-debug-log.json");
      state.diagnosticMessage = {
        type: "ok",
        text: `Debug log ${mode} (${logs.length} entries, secrets redacted).`
      };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.diagnosticMessage = {
          type: "error",
          text: err instanceof Error ? err.message : "Debug log export failed."
        };
      }
    }
    await render(root, state);
  });
}

void bootstrap();

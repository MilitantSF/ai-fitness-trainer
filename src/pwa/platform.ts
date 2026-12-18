export interface PersistenceResult {
  supported: boolean;
  persisted: boolean;
  status: "persisted" | "denied" | "unsupported";
}

export interface StorageLike {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

export interface WindowLike {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: {
    standalone?: boolean;
    userAgent?: string;
    storage?: StorageLike;
  };
}

export function isStandaloneMode(win: WindowLike = globalThis as unknown as WindowLike): boolean {
  const navStandalone = win.navigator?.standalone === true;
  const mediaStandalone =
    typeof win.matchMedia === "function" &&
    win.matchMedia("(display-mode: standalone)").matches;
  return navStandalone || mediaStandalone;
}

export function isIosSafari(win: WindowLike = globalThis as unknown as WindowLike): boolean {
  const ua = win.navigator?.userAgent ?? "";
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS/i.test(ua);
  return isIos && isSafari;
}

/**
 * Checks whether storage is currently marked persistent without prompting.
 * Used on every app launch for the recurring banner (§1.1b).
 */
export async function checkStoragePersistence(
  storage: StorageLike | undefined = globalThis.navigator?.storage
): Promise<PersistenceResult> {
  if (!storage || typeof storage.persisted !== "function") {
    return { supported: false, persisted: false, status: "unsupported" };
  }
  try {
    const persisted = await storage.persisted();
    return {
      supported: true,
      persisted,
      status: persisted ? "persisted" : "denied"
    };
  } catch {
    return { supported: true, persisted: false, status: "denied" };
  }
}

/**
 * Requests persistent storage and then verifies persisted() (§1.1a).
 * Both persist() === true AND persisted() === true are required to pass the hard gate.
 */
export async function requestStoragePersistence(
  storage: StorageLike | undefined = globalThis.navigator?.storage
): Promise<PersistenceResult> {
  if (
    !storage ||
    typeof storage.persist !== "function" ||
    typeof storage.persisted !== "function"
  ) {
    return { supported: false, persisted: false, status: "unsupported" };
  }

  try {
    const granted = await storage.persist();
    const verified = await storage.persisted();
    const persisted = granted && verified;
    return {
      supported: true,
      persisted,
      status: persisted ? "persisted" : "denied"
    };
  } catch {
    return { supported: true, persisted: false, status: "denied" };
  }
}

export interface SwStatus {
  state: "unsupported" | "registering" | "active" | "update-available" | "error";
  message: string;
  applyUpdate?: () => void;
}

export async function registerServiceWorker(
  onUpdateAvailable: (applyUpdate: () => void) => void
): Promise<SwStatus> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return {
      state: "unsupported",
      message: "Service workers are not supported in this browser."
    };
  }

  try {
    const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });

    const notifyWaiting = (worker: ServiceWorker) => {
      onUpdateAvailable(() => {
        worker.postMessage({ type: "SKIP_WAITING" });
      });
    };

    if (registration.waiting) {
      notifyWaiting(registration.waiting);
    }

    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      if (!installing) {
        return;
      }
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          notifyWaiting(installing);
        }
      });
    });

    navigator.serviceWorker.addEventListener("controllerchange", () => {
      window.location.reload();
    });

    return {
      state: registration.waiting ? "update-available" : "active",
      message: registration.waiting
        ? "A newer offline shell is ready to activate."
        : "Offline shell active."
    };
  } catch (err) {
    return {
      state: "error",
      message: err instanceof Error ? err.message : "Service worker registration failed."
    };
  }
}

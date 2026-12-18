import { describe, expect, it } from "vitest";
import {
  checkStoragePersistence,
  isIosSafari,
  isStandaloneMode,
  requestStoragePersistence
} from "./platform.ts";

describe("PWA standalone detection and storage persistence (§1.1, §4.1)", () => {
  it("detects standalone mode via navigator.standalone or display-mode media query", () => {
    expect(isStandaloneMode({ navigator: { standalone: true } })).toBe(true);
    expect(
      isStandaloneMode({
        navigator: { standalone: false },
        matchMedia: () => ({ matches: true })
      })
    ).toBe(true);
    expect(
      isStandaloneMode({
        navigator: { standalone: false },
        matchMedia: () => ({ matches: false })
      })
    ).toBe(false);
  });

  it("identifies iOS Safari user agents accurately", () => {
    expect(
      isIosSafari({
        navigator: {
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        }
      })
    ).toBe(true);
    expect(
      isIosSafari({
        navigator: {
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1"
        }
      })
    ).toBe(false);
  });

  it("handles storage persistence granted, denied, and unsupported states", async () => {
    expect(await requestStoragePersistence(undefined)).toEqual({
      supported: false,
      persisted: false,
      status: "unsupported"
    });

    expect(
      await requestStoragePersistence({
        persist: async () => true,
        persisted: async () => true
      })
    ).toEqual({
      supported: true,
      persisted: true,
      status: "persisted"
    });

    // Denied if persist() returns true but persisted() remains false
    expect(
      await requestStoragePersistence({
        persist: async () => true,
        persisted: async () => false
      })
    ).toEqual({
      supported: true,
      persisted: false,
      status: "denied"
    });

    expect(
      await checkStoragePersistence({
        persisted: async () => false
      })
    ).toEqual({
      supported: true,
      persisted: false,
      status: "denied"
    });
  });
});

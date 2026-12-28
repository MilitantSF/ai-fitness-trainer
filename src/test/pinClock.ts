import { vi } from "vitest";

/**
 * Test helper: makes the device clock read noon (local) on the given YYYY-MM-DD, so tests that
 * pin a fixture "today" keep it now that the training day follows the real calendar date.
 * Only Date is faked; timers stay real.
 */
export function pinClock(day: string, hour = 12): void {
  const [y, m, d] = day.split("-").map(Number);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(y!, (m ?? 1) - 1, d ?? 1, hour, 0, 0));
}

export function unpinClock(): void {
  vi.useRealTimers();
}

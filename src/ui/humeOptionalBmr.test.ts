import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, DB_VERSION, type HumeEntryRecord } from "../db/schema.ts";
import { HUME_SEGMENTS } from "../db/enums.ts";
import { upgradeStoredData } from "../db/upgrade.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import {
  getLatestHumeEntry,
  saveHumeEntry,
  updateHumeEntry,
  type HumeEntryInput,
  type HumeSegmentInput
} from "../data/hume.ts";
import { computeSevenDayTrendsAndReadings } from "../data/trends.ts";
import { buildGrokRequestPayload } from "../grok/requestBuilder.ts";
import { exportBackupJson, restoreFromBackupJson } from "../backup/backup.ts";
import { redactBetaValue, redactSerialized } from "../beta/redact.ts";
import { buildBetaReport } from "../beta/report.ts";
import { setSecret } from "../secrets/store.ts";
import { parseHumeFormData, renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { renderHistoryView } from "./historyView.ts";
import { renderHomeView } from "./homeView.ts";
import { renderSettingsView } from "./settingsView.ts";
import { createRestTimerState } from "./restTimer.ts";
import type { AppState } from "./state.ts";
import { pinClock, unpinClock } from "../test/pinClock.ts";

const DAY = "2026-12-19";
const NOW = new Date("2026-12-19T08:00:00-08:00");
const EMPTY_BMR = "<dt>BMR</dt><dd>—</dd>";

const base: HumeEntryInput = {
  measured_at: "2026-12-19T07:00:00-08:00",
  body_fat_pct: 18,
  lean_mass: 140,
  skeletal_muscle_mass: 80,
  visceral_fat: 6
};

function form(extra: Record<string, string> = {}): FormData {
  const fd = new FormData();
  const values = {
    body_fat_pct: "18",
    lean_mass: "140",
    skeletal_muscle_mass: "80",
    visceral_fat: "6",
    ...extra
  };
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

function label(html: string, name: string): string {
  const found = html.split("<label>").find((part) => part.split("</label>")[0]!.includes('name="' + name + '"'));
  if (!found) throw new Error("Missing field " + name);
  return found.split("</label>")[0]!;
}

function bmrTile(html: string): string {
  const start = html.indexOf("<dt>BMR</dt>");
  return html.slice(start, html.indexOf("</div>", start));
}

describe("Optional Hume BMR", () => {
  let factory: IDBFactory;
  let db: FitnessDb;

  beforeEach(async () => {
    factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    await seedParametersAndProfile(db);
    const profile = (await db.getAll("profile"))[0]!;
    pinClock(DAY);
    await db.put("profile", { ...profile, current_training_day: DAY });
  });

  afterEach(() => {
    db.close();
    unpinClock();
  });

  async function state(patch: Partial<AppState> = {}): Promise<AppState> {
    return {
      db,
      tab: "home",
      online: true,
      standalone: true,
      persistence: { persisted: true, status: "persisted" },
      onboardingCompleted: true,
      onboardingStep: 8,
      swStatus: { state: "active", message: "" },
      parametersVersion: 3,
      parameters: await getEffectiveParameters(db),
      selectedParamGroup: "ALL",
      paramMessages: {},
      activeSession: null,
      fallbackSheet: null,
      fallbackCandidates: [],
      expandedHistoryLogId: null,
      restTimer: createRestTimerState(),
      workoutWheel: [],
      settingsSubmenu: "integrations",
      ...patch
    } as unknown as AppState;
  }

  it("makes BMR, body fat, skeletal muscle, visceral fat, and weight optional while keeping lean mass required", () => {
    const html = renderHumeEntryForm();
    const bmr = label(html, "bmr");
    expect(bmr.startsWith("BMR (kcal)<input")).toBe(true);
    expect(bmr).not.toContain("required");
    expect(bmr).not.toContain("*");
    expect(bmr).toContain('min="500"');
    for (const name of ["weight_lb", "body_fat_pct", "skeletal_muscle_mass", "visceral_fat", "bmr"]) {
      expect(label(html, name)).not.toContain("required");
      expect(label(html, name).split("<input")[0]).not.toContain("*");
    }
    expect(label(html, "lean_mass")).toContain("required");
    expect(label(html, "lean_mass").split("<input")[0]).toContain("*");
  });

  it.each([
    ["blank", { bmr: "" }],
    ["whitespace", { bmr: "   " }],
    ["absent", {}]
  ] as [string, Record<string, string>][])("saves an entry as null when BMR is %s", async (_name, extra) => {
    const parsed = parseHumeFormData(form(extra));
    expect(parsed.bmr).toBeNull();
    const saved = await saveHumeEntry(db, parsed, NOW);
    expect(saved.entry.bmr).toBeNull();
    expect((await db.get("hume_entries", saved.entry.id!))!.bmr).toBeNull();
    const editing = label(renderHumeEntryForm(saved), "bmr");
    expect(editing).toContain('value=""');
  });

  it("still saves, clears, and adds a provided BMR", async () => {
    const saved = await saveHumeEntry(db, parseHumeFormData(form({ bmr: "1910.4" })), NOW);
    expect(saved.entry.bmr).toBe(1910);
    expect((await db.get("hume_entries", saved.entry.id!))!.bmr).toBe(1910);

    const cleared = await updateHumeEntry(db, saved.entry.id!, parseHumeFormData(form({ bmr: "" })));
    expect(cleared.entry.bmr).toBeNull();
    expect((await db.get("hume_entries", saved.entry.id!))!.bmr).toBeNull();

    const added = await updateHumeEntry(db, saved.entry.id!, parseHumeFormData(form({ bmr: "1850" })));
    expect(added.entry.bmr).toBe(1850);

    const omitted = await saveHumeEntry(db, base, NOW);
    expect(omitted.entry.bmr).toBeNull();
  });

  it.each(["0", "-1", "abc", "Infinity", "NaN"])("rejects invalid form BMR %s on save and update", async (value) => {
    const parsed = parseHumeFormData(form({ bmr: value }));
    await expect(saveHumeEntry(db, parsed, NOW)).rejects.toThrow(/BMR must be a positive number/);
    expect(await db.count("hume_entries")).toBe(0);

    const existing = await saveHumeEntry(db, { ...base, bmr: 1900 }, NOW);
    await expect(updateHumeEntry(db, existing.entry.id!, parsed)).rejects.toThrow(/BMR must be a positive number/);
    expect((await db.get("hume_entries", existing.entry.id!))!.bmr).toBe(1900);
  });

  it("validates stored BMR, allows optional totals to be blank/null, and still requires lean mass", async () => {
    await expect(saveHumeEntry(db, parseHumeFormData(form({ lean_mass: "", bmr: "" })), NOW)).rejects.toThrow();
    const blankOpt = parseHumeFormData(form({ body_fat_pct: "", skeletal_muscle_mass: "", visceral_fat: "", bmr: "" }));
    expect(blankOpt.body_fat_pct).toBeNull();
    expect(blankOpt.skeletal_muscle_mass).toBeNull();
    expect(blankOpt.visceral_fat).toBeNull();
    expect(blankOpt.bmr).toBeNull();
    const savedBlank = await saveHumeEntry(db, blankOpt, NOW);
    expect(savedBlank.entry.visceral_fat).toBeNull();
    expect(savedBlank.entry.skeletal_muscle_mass).toBeNull();
    expect(savedBlank.entry.body_fat_pct).toBeNull();
    const record: HumeEntryRecord = {
      measured_at: base.measured_at!,
      weight_lb: null,
      body_fat_pct: 18,
      lean_mass: 140,
      skeletal_muscle_mass: 80,
      visceral_fat: 6,
      bmr: null,
      is_partial: true
    };
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "1900", undefined]) {
      await expect(db.add("hume_entries", { ...record, bmr: bad } as unknown as HumeEntryRecord)).rejects.toThrow(
        /hume_entries\.bmr/
      );
    }
    await expect(db.add("hume_entries", record)).resolves.toBeDefined();
  });

  it("bases is_partial only on segmental data", async () => {
    const partial = await saveHumeEntry(db, { ...base, bmr: null }, NOW);
    expect(partial.entry.is_partial).toBe(true);

    const segments: HumeSegmentInput[] = HUME_SEGMENTS.map((segment) => ({
      segment,
      lean_lb: 10,
      lean_indicator: "Standard",
      fat_pct: 15,
      fat_indicator: "Standard"
    }));
    const full = await saveHumeEntry(db, { ...base, bmr: null, segments }, NOW);
    expect(full.entry.is_partial).toBe(false);
    expect(renderHumeSummaryMetrics(full)).toContain("4 metrics and 5 segments");
    const updated = await updateHumeEntry(db, partial.entry.id!, { ...base, bmr: 1800, segments });
    expect(updated.entry.is_partial).toBe(false);
  });

  it("displays a null BMR as a dash on every Hume screen and skips the missing comparison", async () => {
    const older = await saveHumeEntry(db, { ...base, measured_at: "2026-12-12T07:00:00-08:00", bmr: 1900 }, NOW);
    const latest = await saveHumeEntry(db, { ...base, bmr: null }, NOW);

    const html = renderHumeSummaryMetrics(latest, older);
    expect(html).toContain(EMPTY_BMR + "</div>");
    expect(html).not.toMatch(/null|NaN|undefined/);
    expect(html).toContain("4 main metrics");

    const reverse = renderHumeSummaryMetrics(older, latest);
    expect(bmrTile(reverse)).toBe("<dt>BMR</dt><dd>1900 <small>kcal</small></dd>");

    const earlier = await saveHumeEntry(db, { ...base, measured_at: "2026-12-05T07:00:00-08:00", bmr: 1800 }, NOW);
    expect(bmrTile(renderHumeSummaryMetrics(older, earlier))).toContain("data-delta");

    expect(await renderHomeView(await state({ homeSheet: "hume" }))).toContain(EMPTY_BMR);
    expect(await renderHistoryView(await state())).toContain(EMPTY_BMR);
    expect(await renderSettingsView(await state())).toContain(EMPTY_BMR);
  });

  it("sends null and numeric BMR to Grok in the same readings field", async () => {
    const saved = await saveHumeEntry(db, { ...base, bmr: null }, NOW);
    const { readings } = await computeSevenDayTrendsAndReadings(db, DAY, NOW);
    expect(readings.body!.hume).toEqual({
      measured_at: base.measured_at,
      body_fat_pct: 18,
      lean_mass: 140,
      skeletal_muscle_mass: 80,
      visceral_fat: 6,
      bmr: null,
      is_partial: true
    });
    const { payload } = await buildGrokRequestPayload(db, DAY, 1, { now: NOW });
    expect(payload.readings.body!.hume!.bmr).toBeNull();

    await updateHumeEntry(db, saved.entry.id!, { ...base, bmr: 1750 });
    const after = await buildGrokRequestPayload(db, DAY, 1, { now: NOW });
    expect(after.payload.readings.body!.hume!.bmr).toBe(1750);
  });

  it("loads existing numeric records after reopening without a database version change", async () => {
    const legacy: HumeEntryRecord = {
      measured_at: base.measured_at!,
      weight_lb: null,
      body_fat_pct: 18,
      lean_mass: 140,
      skeletal_muscle_mass: 80,
      visceral_fat: 6,
      bmr: 1920,
      is_partial: true
    };
    // Write the old shape directly, as an earlier version of the app stored it.
    await new Promise<void>((resolve, reject) => {
      const tx = db.raw.transaction("hume_entries", "readwrite");
      tx.objectStore("hume_entries").add(legacy);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    db = await FitnessDb.open(DB_NAME, factory);
    await upgradeStoredData(db);

    expect(DB_VERSION).toBe(2);
    expect(db.raw.version).toBe(2);
    const loaded = (await getLatestHumeEntry(db))!;
    expect(loaded.entry).toMatchObject(legacy);
    expect(renderHumeSummaryMetrics(loaded)).toContain("<dd>1920 <small>kcal</small></dd>");
    const { readings } = await computeSevenDayTrendsAndReadings(db, DAY, NOW);
    expect(readings.body!.hume!.bmr).toBe(1920);
    await db.put("hume_entries", loaded.entry);
  });

  it("backs up, restores, and redacts both null and numeric BMR entries", async () => {
    await saveHumeEntry(db, { ...base, measured_at: "2026-12-12T07:00:00-08:00", bmr: 1900 }, NOW);
    await saveHumeEntry(db, { ...base, bmr: null }, NOW);
    await setSecret(db, "xai_api_key", "xai-test-secret-value-123456");
    const before = await db.getAll("hume_entries");
    const { json } = await exportBackupJson(db);

    await db.put("hume_entries", { ...before[0]!, bmr: 1500 });
    await restoreFromBackupJson(db, json, NOW);
    await upgradeStoredData(db);
    expect(await db.getAll("hume_entries")).toEqual(before);

    const { readings } = await computeSevenDayTrendsAndReadings(db, DAY, NOW);
    const redacted = redactBetaValue(
      { readings, hume_entries: before, api_key: "xai-test-secret-value-123456" },
      ["xai-test-secret-value-123456"]
    ) as { readings: typeof readings; hume_entries: HumeEntryRecord[]; api_key: string };
    expect(redacted.readings.body!.hume!.bmr).toBeNull();
    expect(redacted.hume_entries.map((e) => e.bmr)).toEqual(before.map((e) => e.bmr));
    expect(redacted.api_key).toBe("[REDACTED]");
    expect(JSON.parse(redactSerialized(JSON.stringify(redacted), [])).readings.body.hume.bmr).toBeNull();
    const report = await buildBetaReport(db, NOW);
    expect(() => JSON.parse(report.json)).not.toThrow();
    expect(report.json).not.toContain("xai-test-secret-value-123456");
  });
});

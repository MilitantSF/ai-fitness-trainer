import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { getSecret, setSecret } from "../secrets/store.ts";
import {
  buildOuraAuthUrl,
  disconnectOura,
  evaluateSuspectNight,
  generateCodeChallenge,
  generateCodeVerifier,
  handleOuraOAuthCallback,
  selectPrimarySleepPeriod,
  syncOuraData
} from "./oura.ts";
import { DEFAULT_HAE_RELAY_URL } from "./healthAutoExportSync.ts";
import { importHealthAutoExportJson, toCanonicalValue } from "./healthAutoExport.ts";
import {
  getLatestHumeEntry,
  saveHumeEntry,
  shouldShowWeeklyHumePrompt,
  updateHumeEntry
} from "./hume.ts";
import { computeSevenDayTrendsAndReadings, getDataQualityStatus } from "./trends.ts";
import { loadIntegrationSettings, setAppSetting } from "./settingsStore.ts";

describe("Phase 2 — Devices & Data", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }

  describe("Oura Ring OAuth2 PKCE + Sync", () => {
    it("generates PKCE S256 challenge and exchanges authorization code into encrypted secrets", async () => {
      const d = await openFresh();
      const verifier = generateCodeVerifier();
      const challenge = await generateCodeChallenge(verifier);
      expect(verifier.length).toBeGreaterThan(30);
      expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);

      const { url, session } = await buildOuraAuthUrl("client-123", "https://example.github.io/app/");
      expect(url).toContain("code_challenge_method=S256");
      expect(url).toContain("client_id=client-123");
      expect(url).toContain("scope=daily+personal");

      const mockFetch: typeof fetch = async (input) => {
        expect(String(input)).toBe(DEFAULT_HAE_RELAY_URL + "/oura/token");
        return new Response(
          JSON.stringify({
            access_token: "oura-access-abc",
            refresh_token: "oura-refresh-xyz",
            expires_in: 86400
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const res = await handleOuraOAuthCallback(d, `?code=authcode99&state=${session.state}`, {
        fetchImpl: mockFetch,
        pkceSession: session
      });

      expect(res.handled).toBe(true);
      expect(res.ok).toBe(true);
      expect((await getSecret(d, "oura_access_token"))?.value).toBe("oura-access-abc");
      expect((await getSecret(d, "oura_refresh_token"))?.value).toBe("oura-refresh-xyz");
      const settings = await loadIntegrationSettings(d);
      expect(settings.oura_status).toBe("connected");
    });

    it("rotates single-use refresh token on 401 and syncs daily readiness/sleep/periods", async () => {
      const d = await openFresh();
      await setSecret(d, "oura_access_token", "expired-tok");
      await setSecret(d, "oura_refresh_token", "old-refresh-tok");
      await setAppSetting(d, "oura_client_id", "client-123");

      let firstReadinessCall = true;
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === DEFAULT_HAE_RELAY_URL + "/oura/token") {
          return new Response(
            JSON.stringify({
              access_token: "fresh-tok",
              refresh_token: "new-refresh-tok",
              expires_in: 3600
            }),
            { status: 200 }
          );
        }
        if (url.includes("daily_readiness")) {
          if (firstReadinessCall) {
            firstReadinessCall = false;
            return new Response("Unauthorized", { status: 401 });
          }
          return new Response(
            JSON.stringify({
              data: [{ day: "2026-12-18", score: 84, temperature_deviation: -0.1 }]
            }),
            { status: 200 }
          );
        }
        if (url.includes("daily_sleep")) {
          return new Response(
            JSON.stringify({ data: [{ day: "2026-12-18", score: 81 }] }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                day: "2026-12-18",
                type: "sleep",
                total_sleep_duration: 1800,
                time_in_bed: 2000,
                efficiency: 90,
                average_hrv: 40,
                lowest_heart_rate: 56
              },
              {
                day: "2026-12-18",
                type: "long_sleep",
                total_sleep_duration: 27000,
                time_in_bed: 29000,
                efficiency: 93,
                average_hrv: 62,
                lowest_heart_rate: 49
              }
            ]
          }),
          { status: 200 }
        );
      };

      const sync = await syncOuraData(d, {
        fetchImpl: mockFetch,
        delayImpl: async () => {},
        now: new Date("2026-12-19T08:00:00-08:00")
      });

      expect(sync.ok).toBe(true);
      expect(sync.daysSynced).toBe(1);
      expect((await getSecret(d, "oura_access_token"))?.value).toBe("fresh-tok");
      expect((await getSecret(d, "oura_refresh_token"))?.value).toBe("new-refresh-tok");

      const rows = await d.getAll("oura_daily");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.readiness_score).toBe(84);
      expect(rows[0]!.sleep_score).toBe(81);
      expect(rows[0]!.total_sleep_sec).toBe(27000);
      expect(rows[0]!.hrv_avg).toBe(62);
      expect(rows[0]!.suspect).toBe(false);

      await disconnectOura(d);
      expect(await getSecret(d, "oura_access_token")).toBeNull();
    });

    it("detects CORS/network failures and suspect nights cleanly", async () => {
      const d = await openFresh();
      await setSecret(d, "oura_access_token", "tok");
      const corsFetch: typeof fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      const res = await syncOuraData(d, { fetchImpl: corsFetch, delayImpl: async () => {} });
      expect(res.ok).toBe(false);
      expect(res.corsBlocked).toBe(true);
      expect(res.status).toBe("cors_blocked");

      const suspect = evaluateSuspectNight(
        { total_sleep_sec: 7200, stage_seconds: { time_in_bed: 9000 }, efficiency: 95, sleep_score: 42 },
        { timeInBedMinHours: 4, sleepMinHours: 3, efficiencyAbovePct: 90, sleepScoreBelow: 50 }
      );
      expect(suspect.suspect).toBe(true);
      expect(suspect.reasons.length).toBeGreaterThanOrEqual(2);

      const chosen = selectPrimarySleepPeriod([
        { day: "2026-12-18", type: "long_sleep", total_sleep_duration: 20000, deleted: true },
        { day: "2026-12-18", type: "long_sleep", total_sleep_duration: 25000 }
      ]);
      expect(chosen.get("2026-12-18")?.total_sleep_duration).toBe(25000);
    });
  });

  describe("Health Auto Export JSON Bridge", () => {
    it("converts units to canonical lb/s/ms and deduplicates on repeated imports", async () => {
      const d = await openFresh();
      expect(toCanonicalValue("weight_body_mass", 80, "kg").canonical).toBeCloseTo(176.37, 1);
      expect(toCanonicalValue("sleep_analysis", 7.5, "hr").canonical).toBe(27000);
      expect(toCanonicalValue("heart_rate_variability", 0.055, "s").canonical).toBe(55);

      const sample = JSON.stringify({
        data: {
          metrics: [
            {
              name: "weight_body_mass",
              units: "kg",
              data: [{ date: "2026-12-18 07:30:00 -0800", qty: 80, source: "Apple Health" }]
            },
            {
              name: "resting_heart_rate",
              units: "bpm",
              data: [{ date: "2026-12-18 07:30:00 -0800", qty: 52, source: "Apple Watch" }]
            },
            {
              name: "heart_rate_variability",
              units: "ms",
              data: [{ date: "2026-12-18 07:30:00 -0800", qty: 61, source: "Apple Watch" }]
            }
          ],
          workouts: [
            {
              name: "Rowing",
              start: "2026-12-18 17:00:00 -0800",
              end: "2026-12-18 17:20:00 -0800",
              duration: 1200,
              activeEnergyBurned: { qty: 210, units: "kcal" },
              avgHeartRate: { qty: 142 }
            }
          ]
        }
      });

      const first = await importHealthAutoExportJson(d, sample, "export1.json", new Date("2026-12-19T08:00:00-08:00"));
      expect(first.summary.metrics_added).toBe(3);
      expect(first.summary.workouts_added).toBe(1);
      expect(first.summary.metrics_skipped).toBe(0);

      // Re-importing the exact same file must deduplicate cleanly
      const second = await importHealthAutoExportJson(d, sample, "export1.json", new Date("2026-12-19T09:00:00-08:00"));
      expect(second.summary.metrics_added).toBe(0);
      expect(second.summary.metrics_skipped).toBe(3);
      expect(second.summary.workouts_added).toBe(0);
      expect(second.summary.workouts_skipped).toBe(1);

      const body = await d.getAll("body_metrics");
      expect(body).toHaveLength(1);
      expect(body[0]!.weight_lb).toBeCloseTo(176.37, 1);
    });
  });

  describe("Weekly Hume Pod Entry (5 metrics + 5 segments)", () => {
    it("saves partial and full 5-segment entries using Torso (never trunk) and validates ranges", async () => {
      const d = await openFresh();

      await expect(
        saveHumeEntry(d, {
          weight_lb: 20, // out of 50-600 range
          body_fat_pct: 16,
          lean_mass: 155,
          skeletal_muscle_mass: 90,
          visceral_fat: 6,
          bmr: 1900
        })
      ).rejects.toThrow(/50 and 600/);

      const partial = await saveHumeEntry(
        d,
        {
          weight_lb: 185,
          body_fat_pct: 16.4,
          lean_mass: 154.7,
          skeletal_muscle_mass: 91.2,
          visceral_fat: 6,
          bmr: 1910
        },
        new Date("2026-12-10T08:00:00-08:00")
      );
      expect(partial.entry.is_partial).toBe(true);
      expect(partial.segments).toHaveLength(0);

      // 9 days later -> weekly prompt should trigger unless dismissed
      const promptDue = await shouldShowWeeklyHumePrompt(d, false, new Date("2026-12-19T08:00:00-08:00"));
      expect(promptDue.show).toBe(true);
      const promptDismissed = await shouldShowWeeklyHumePrompt(d, true, new Date("2026-12-19T08:00:00-08:00"));
      expect(promptDismissed.show).toBe(false);

      const full = await updateHumeEntry(d, partial.entry.id!, {
        weight_lb: 184,
        body_fat_pct: 16.1,
        lean_mass: 155.1,
        skeletal_muscle_mass: 91.8,
        visceral_fat: 6,
        bmr: 1915,
        segments: [
          { segment: "Right Arm", lean_lb: 10.2, lean_indicator: "High", fat_pct: 14, fat_indicator: "Low" },
          { segment: "Left Arm", lean_lb: 10.0, lean_indicator: "Standard", fat_pct: 14.5, fat_indicator: "Standard" },
          { segment: "Torso", lean_lb: 72.5, lean_indicator: "High", fat_pct: 17.2, fat_indicator: "Standard" },
          { segment: "Right Leg", lean_lb: 26.4, lean_indicator: "Standard", fat_pct: 15.1, fat_indicator: "Standard" },
          { segment: "Left Leg", lean_lb: 26.2, lean_indicator: "Standard", fat_pct: 15.2, fat_indicator: "Standard" }
        ]
      });
      expect(full.entry.is_partial).toBe(false);
      expect(full.segments.map((s) => s.segment)).toEqual([
        "Right Arm",
        "Left Arm",
        "Torso",
        "Right Leg",
        "Left Leg"
      ]);
      const latest = await getLatestHumeEntry(d);
      expect(latest?.entry.body_fat_pct).toBe(16.1);
    });
  });

  describe("Data Quality & 7-Day Trends", () => {
    it("computes 7-day rolling means, baselines, and missing_sources accurately", async () => {
      const d = await openFresh();
      const now = new Date("2026-12-19T08:00:00-08:00");

      const initialQuality = await getDataQualityStatus(d, now);
      expect(initialQuality.missing_sources).toEqual(["oura", "healthkit", "body"]);
      expect(initialQuality.banners.length).toBe(3);

      await d.put("oura_daily", {
        day: "2026-12-18",
        readiness_score: 80,
        sleep_score: 78,
        hrv_avg: 60,
        resting_hr: 50,
        total_sleep_sec: 26000,
        stage_seconds: null,
        efficiency: 91,
        temp_deviation: 0.1,
        suspect: false,
        suspect_reasons: [],
        oura_status: "ok",
        raw_json: null,
        fetched_at: "2026-12-19T07:00:00-08:00"
      });
      await d.put("oura_daily", {
        day: "2026-12-19",
        readiness_score: 90,
        sleep_score: 86,
        hrv_avg: 70,
        resting_hr: 48,
        total_sleep_sec: 28000,
        stage_seconds: null,
        efficiency: 93,
        temp_deviation: -0.1,
        suspect: false,
        suspect_reasons: [],
        oura_status: "ok",
        raw_json: null,
        fetched_at: "2026-12-19T07:30:00-08:00"
      });

      const { trends_7d, readings, quality } = await computeSevenDayTrendsAndReadings(d, "2026-12-19", now);
      expect(quality.oura_stale).toBe(false);
      expect(quality.missing_sources).toEqual(["healthkit", "body"]);
      expect(trends_7d.readiness?.mean_7d).toBe(85);
      expect(trends_7d.readiness?.baseline.n).toBe(2);
      expect(trends_7d.hrv?.mean_7d).toBe(65);
      expect(readings.oura?.readiness_score).toBe(90);
    });
  });
});

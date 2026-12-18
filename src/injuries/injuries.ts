import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import {
  assertPainRating,
  BODY_AREAS,
  isEnumValue,
  type BodyArea,
  type InjurySeverity,
  type InjurySource,
  type InjuryStatus
} from "../db/enums.ts";
import type { InjuryRecord } from "../db/schema.ts";
import { getEffectiveParameter } from "../parameters/engine.ts";

export interface AddInjuryInput {
  body_area: BodyArea;
  severity: InjurySeverity;
  source: InjurySource;
  status?: InjuryStatus;
  description?: string | null;
  restrictions?: string[];
}

export interface PainToInjurySuggestion {
  body_area: BodyArea;
  report_count: number;
  latest_date: string;
  latest_rating: number | null;
}

export const BODY_AREA_LABELS: Record<BodyArea, string> = {
  neck: "Neck",
  shoulder_l: "Left Shoulder",
  shoulder_r: "Right Shoulder",
  elbow_l: "Left Elbow",
  elbow_r: "Right Elbow",
  wrist_l: "Left Wrist",
  wrist_r: "Right Wrist",
  upper_back: "Upper Back",
  lower_back: "Lower Back",
  hip_l: "Left Hip",
  hip_r: "Right Hip",
  knee_l: "Left Knee",
  knee_r: "Right Knee",
  ankle_l: "Left Ankle",
  ankle_r: "Right Ankle",
  chest: "Chest",
  core: "Core",
  other: "Other"
};

export async function addInjury(
  db: FitnessDb,
  input: AddInjuryInput,
  now: Date = new Date()
): Promise<InjuryRecord> {
  const ts = formatIsoWithOffset(now);
  const status: InjuryStatus = input.status ?? "active";
  const record: InjuryRecord = {
    body_area: input.body_area,
    description: input.description?.trim() ? input.description.trim() : null,
    severity: input.severity,
    status,
    source: input.source,
    restrictions: (input.restrictions ?? []).map((r) => r.trim()).filter(Boolean),
    reported_at: ts,
    resolved_at: status === "resolved" ? ts : null,
    rating_history: []
  };
  const id = await db.add("injuries", record);
  record.id = Number(id);
  return record;
}

export async function updateInjuryStatus(
  db: FitnessDb,
  injuryId: number,
  status: InjuryStatus,
  now: Date = new Date()
): Promise<InjuryRecord> {
  const existing = await db.get("injuries", injuryId);
  if (!existing) {
    throw new Error(`Injury #${injuryId} not found.`);
  }
  const updated: InjuryRecord = {
    ...existing,
    status,
    resolved_at: status === "resolved" ? formatIsoWithOffset(now) : null
  };
  await db.put("injuries", updated);
  return updated;
}

/**
 * Records a 1–10 feel-good pain rating on an injury (§4.4, §4.6).
 * Rating 9 or 10 auto-clears the injury flag with zero friction (status = "resolved",
 * resolved_at recorded) while preserving full rating_history[].
 */
export async function rateInjury(
  db: FitnessDb,
  injuryId: number,
  painRating: number,
  context: "set" | "pre_workout",
  now: Date = new Date()
): Promise<{ injury: InjuryRecord; autoCleared: boolean }> {
  assertPainRating("pain_rating", painRating);
  const existing = await db.get("injuries", injuryId);
  if (!existing) {
    throw new Error(`Injury #${injuryId} not found.`);
  }

  const ts = formatIsoWithOffset(now);
  const autoCleared = painRating >= 9;
  const updated: InjuryRecord = {
    ...existing,
    status: autoCleared ? "resolved" : existing.status === "resolved" ? "active" : existing.status,
    resolved_at: autoCleared ? ts : existing.status === "resolved" ? null : existing.resolved_at,
    rating_history: [
      ...existing.rating_history,
      {
        rated_at: ts,
        pain_rating: painRating,
        context
      }
    ]
  };

  await db.put("injuries", updated);
  return { injury: updated, autoCleared };
}

export async function listInjuries(db: FitnessDb): Promise<InjuryRecord[]> {
  const all = await db.getAll("injuries");
  const order: Record<InjuryStatus, number> = { active: 0, recovering: 1, resolved: 2 };
  return all.sort((a, b) => {
    const statusDiff = order[a.status] - order[b.status];
    if (statusDiff !== 0) return statusDiff;
    return Date.parse(b.reported_at) - Date.parse(a.reported_at);
  });
}

export async function getFlaggedInjuries(db: FitnessDb): Promise<InjuryRecord[]> {
  const all = await listInjuries(db);
  return all.filter((i) => i.status === "active" || i.status === "recovering");
}

/**
 * Checks whether any body area has been pain-flagged >= pain_reports_to_restrict times
 * (default 2) within pain_window_days (default 7) without an active/recovering injury
 * record yet (§4.5). User decides whether to accept and add source = "pain_flag".
 */
export async function findPainToInjurySuggestions(
  db: FitnessDb,
  now: Date = new Date()
): Promise<PainToInjurySuggestion[]> {
  const [thresholdParam, windowParam, history, flaggedInjuries] = await Promise.all([
    getEffectiveParameter(db, "pain_reports_to_restrict"),
    getEffectiveParameter(db, "pain_window_days"),
    db.getAll("movement_history"),
    getFlaggedInjuries(db)
  ]);

  const threshold = thresholdParam.enabled ? thresholdParam.value : 2;
  const windowDays = windowParam.enabled ? windowParam.value : 7;
  const cutoffMs = now.getTime() - windowDays * 24 * 60 * 60 * 1000;

  const alreadyFlagged = new Set<BodyArea>(flaggedInjuries.map((i) => i.body_area));
  const counts = new Map<BodyArea, { count: number; latestDate: string; latestRating: number | null }>();

  for (const row of history) {
    if (!row.pain_flag_area || !isEnumValue(BODY_AREAS, row.pain_flag_area)) {
      continue;
    }
    // Ratings 9–10 mean cleared/recovered, not a pain report
    if (row.pain_rating !== null && row.pain_rating >= 9) {
      continue;
    }
    const rowMs = Date.parse(`${row.date}T12:00:00Z`);
    if (Number.isNaN(rowMs) || rowMs < cutoffMs) {
      continue;
    }
    if (alreadyFlagged.has(row.pain_flag_area)) {
      continue;
    }

    const prev = counts.get(row.pain_flag_area);
    if (!prev) {
      counts.set(row.pain_flag_area, {
        count: 1,
        latestDate: row.date,
        latestRating: row.pain_rating
      });
    } else {
      prev.count += 1;
      if (row.date >= prev.latestDate) {
        prev.latestDate = row.date;
        prev.latestRating = row.pain_rating;
      }
    }
  }

  const suggestions: PainToInjurySuggestion[] = [];
  for (const [body_area, info] of counts) {
    if (info.count >= threshold) {
      suggestions.push({
        body_area,
        report_count: info.count,
        latest_date: info.latestDate,
        latest_rating: info.latestRating
      });
    }
  }
  return suggestions.sort((a, b) => b.report_count - a.report_count);
}

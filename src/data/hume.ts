import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import {
  HUME_FAT_INDICATORS,
  HUME_LEAN_INDICATORS,
  HUME_SEGMENTS,
  isEnumValue,
  type HumeFatIndicator,
  type HumeLeanIndicator,
  type HumeSegment
} from "../db/enums.ts";
import type { HumeEntryRecord, HumeSegmentRecord } from "../db/schema.ts";

export interface HumeSegmentInput {
  segment: HumeSegment;
  lean_lb: number;
  lean_indicator?: HumeLeanIndicator;
  fat_pct: number;
  fat_indicator?: HumeFatIndicator;
}

export interface HumeEntryInput {
  measured_at?: string;
  weight_lb?: number | null;
  body_fat_pct?: number | null;
  /** Total lean mass in lb. When omitted/null and all 5 segments are provided, derived as the sum of the 5 lean segments. */
  lean_mass?: number | null;
  skeletal_muscle_mass?: number | null;
  visceral_fat?: number | null;
  bmr?: number | null;
  segments?: HumeSegmentInput[] | null;
}

export function deriveTotalLeanMass(segments: readonly Pick<HumeSegmentInput, "lean_lb">[]): number {
  const sum = segments.reduce((acc, seg) => acc + seg.lean_lb, 0);
  return Math.round(sum * 100) / 100;
}

export interface HumeEntryWithSegments {
  entry: HumeEntryRecord;
  segments: HumeSegmentRecord[];
}

export function validateHumeInput(input: HumeEntryInput): void {
  if (input.weight_lb !== undefined && input.weight_lb !== null) {
    if (typeof input.weight_lb !== "number" || !Number.isFinite(input.weight_lb) || input.weight_lb < 50 || input.weight_lb > 600) {
      throw new Error("Weight must be between 50 and 600 lb.");
    }
  }
  if (input.body_fat_pct !== undefined && input.body_fat_pct !== null) {
    if (typeof input.body_fat_pct !== "number" || !Number.isFinite(input.body_fat_pct) || input.body_fat_pct < 2 || input.body_fat_pct > 75) {
      throw new Error("Body fat percentage must be between 2% and 75%.");
    }
  }
  if (input.skeletal_muscle_mass !== undefined && input.skeletal_muscle_mass !== null) {
    if (typeof input.skeletal_muscle_mass !== "number" || !Number.isFinite(input.skeletal_muscle_mass) || input.skeletal_muscle_mass <= 0) {
      throw new Error("Skeletal muscle mass must be a positive number.");
    }
  }
  if (input.visceral_fat !== undefined && input.visceral_fat !== null) {
    if (typeof input.visceral_fat !== "number" || !Number.isFinite(input.visceral_fat) || input.visceral_fat < 0) {
      throw new Error("Visceral fat must be 0 or greater.");
    }
  }
  if (input.bmr !== undefined && input.bmr !== null) {
    if (typeof input.bmr !== "number" || !Number.isFinite(input.bmr) || input.bmr <= 0) {
      throw new Error("BMR must be a positive number.");
    }
  }

  const segments = input.segments ?? [];
  if (segments.length > 0) {
    for (const seg of segments) {
      if (!isEnumValue(HUME_SEGMENTS, seg.segment)) {
        throw new Error(`Invalid Hume segment: ${String(seg.segment)}. Allowed: ${HUME_SEGMENTS.join(", ")}`);
      }
      if (seg.lean_indicator !== undefined && !isEnumValue(HUME_LEAN_INDICATORS, seg.lean_indicator)) {
        throw new Error(`Invalid lean indicator for ${seg.segment}: ${String(seg.lean_indicator)}`);
      }
      if (seg.fat_indicator !== undefined && !isEnumValue(HUME_FAT_INDICATORS, seg.fat_indicator)) {
        throw new Error(`Invalid fat indicator for ${seg.segment}: ${String(seg.fat_indicator)}`);
      }
      if (typeof seg.lean_lb !== "number" || !Number.isFinite(seg.lean_lb) || seg.lean_lb < 0) {
        throw new Error(`Lean mass for ${seg.segment} must be >= 0.`);
      }
      if (typeof seg.fat_pct !== "number" || !Number.isFinite(seg.fat_pct) || seg.fat_pct < 0 || seg.fat_pct > 90) {
        throw new Error(`Fat % for ${seg.segment} must be between 0 and 90.`);
      }
    }
  }

  const providedSegNames = new Set(segments.map((s) => s.segment));
  const hasAllFiveSegments = HUME_SEGMENTS.every((s) => providedSegNames.has(s));
  const resolvedLean =
    input.lean_mass !== undefined && input.lean_mass !== null
      ? input.lean_mass
      : hasAllFiveSegments
        ? deriveTotalLeanMass(segments)
        : Number.NaN;
  if (typeof resolvedLean !== "number" || !Number.isFinite(resolvedLean) || resolvedLean <= 0) {
    throw new Error("Lean mass must be a positive number.");
  }
}

export async function saveHumeEntry(
  db: FitnessDb,
  input: HumeEntryInput,
  now: Date = new Date()
): Promise<HumeEntryWithSegments> {
  validateHumeInput(input);

  const segmentsInput = input.segments ?? [];
  const providedSegNames = new Set(segmentsInput.map((s) => s.segment));
  const hasAllFiveSegments = HUME_SEGMENTS.every((s) => providedSegNames.has(s));

  const measuredAt = input.measured_at ?? formatIsoWithOffset(now);
  const resolvedLean =
    input.lean_mass != null ? Math.round(input.lean_mass * 100) / 100 : deriveTotalLeanMass(segmentsInput);
  const entry: HumeEntryRecord = {
    measured_at: measuredAt,
    weight_lb: input.weight_lb ?? null,
    body_fat_pct: input.body_fat_pct == null ? null : Math.round(input.body_fat_pct * 100) / 100,
    lean_mass: resolvedLean,
    skeletal_muscle_mass: input.skeletal_muscle_mass == null ? null : Math.round(input.skeletal_muscle_mass * 100) / 100,
    visceral_fat: input.visceral_fat == null ? null : Math.round(input.visceral_fat * 100) / 100,
    bmr: input.bmr == null ? null : Math.round(input.bmr),
    is_partial: !hasAllFiveSegments
  };

  const entryId = Number(await db.add("hume_entries", entry));
  entry.id = entryId;

  const savedSegments: HumeSegmentRecord[] = [];
  for (const seg of segmentsInput) {
    const segRec: HumeSegmentRecord = {
      entry_id: entryId,
      segment: seg.segment,
      lean_lb: Math.round(seg.lean_lb * 100) / 100,
      lean_indicator: seg.lean_indicator ?? "Standard",
      fat_pct: Math.round(seg.fat_pct * 100) / 100,
      fat_indicator: seg.fat_indicator ?? "Standard"
    };
    const segId = Number(await db.add("hume_segments", segRec));
    segRec.id = segId;
    savedSegments.push(segRec);
  }

  // Also record weight / body fat / lean mass in body_metrics (manual)
  await db.add("body_metrics", {
    measured_at: measuredAt,
    weight_lb: entry.weight_lb,
    body_fat_pct: entry.body_fat_pct,
    lean_mass_lb: entry.lean_mass,
    source: "manual"
  });

  return { entry, segments: savedSegments };
}

export async function updateHumeEntry(
  db: FitnessDb,
  entryId: number,
  input: HumeEntryInput
): Promise<HumeEntryWithSegments> {
  validateHumeInput(input);
  const existing = await db.get("hume_entries", entryId);
  if (!existing) {
    throw new Error(`Hume entry ${entryId} not found.`);
  }

  const segmentsInput = input.segments ?? [];
  const providedSegNames = new Set(segmentsInput.map((s) => s.segment));
  const hasAllFiveSegments = HUME_SEGMENTS.every((s) => providedSegNames.has(s));

  const resolvedLean =
    input.lean_mass != null ? Math.round(input.lean_mass * 100) / 100 : deriveTotalLeanMass(segmentsInput);
  const updated: HumeEntryRecord = {
    ...existing,
    measured_at: input.measured_at ?? existing.measured_at,
    weight_lb: input.weight_lb !== undefined ? input.weight_lb : existing.weight_lb,
    body_fat_pct: input.body_fat_pct == null ? null : Math.round(input.body_fat_pct * 100) / 100,
    lean_mass: resolvedLean,
    skeletal_muscle_mass: input.skeletal_muscle_mass == null ? null : Math.round(input.skeletal_muscle_mass * 100) / 100,
    visceral_fat: input.visceral_fat == null ? null : Math.round(input.visceral_fat * 100) / 100,
    bmr: input.bmr == null ? null : Math.round(input.bmr),
    is_partial: !hasAllFiveSegments
  };
  await db.put("hume_entries", updated);

  // Replace segments for this entry
  const oldSegments = (await db.getAll("hume_segments")).filter((s) => s.entry_id === entryId);
  for (const s of oldSegments) {
    if (s.id !== undefined) await db.delete("hume_segments", s.id);
  }

  const savedSegments: HumeSegmentRecord[] = [];
  for (const seg of segmentsInput) {
    const segRec: HumeSegmentRecord = {
      entry_id: entryId,
      segment: seg.segment,
      lean_lb: Math.round(seg.lean_lb * 100) / 100,
      lean_indicator: seg.lean_indicator ?? "Standard",
      fat_pct: Math.round(seg.fat_pct * 100) / 100,
      fat_indicator: seg.fat_indicator ?? "Standard"
    };
    const segId = Number(await db.add("hume_segments", segRec));
    segRec.id = segId;
    savedSegments.push(segRec);
  }

  return { entry: updated, segments: savedSegments };
}

export async function deleteHumeEntry(db: FitnessDb, entryId: number): Promise<void> {
  const existing = await db.get("hume_entries", entryId);
  if (!existing) return;
  const oldSegments = (await db.getAll("hume_segments")).filter((s) => s.entry_id === entryId);
  for (const s of oldSegments) {
    if (s.id !== undefined) await db.delete("hume_segments", s.id);
  }
  await db.delete("hume_entries", entryId);
}

export async function listHumeEntriesWithSegments(db: FitnessDb): Promise<HumeEntryWithSegments[]> {
  const [entries, segments] = await Promise.all([
    db.getAll("hume_entries"),
    db.getAll("hume_segments")
  ]);

  const byEntry = new Map<number, HumeSegmentRecord[]>();
  for (const s of segments) {
    const list = byEntry.get(s.entry_id) ?? [];
    list.push(s);
    byEntry.set(s.entry_id, list);
  }

  return entries
    .sort((a, b) => Date.parse(b.measured_at) - Date.parse(a.measured_at))
    .map((entry) => ({
      entry,
      segments: byEntry.get(entry.id!) ?? []
    }));
}

export async function getLatestHumeEntry(db: FitnessDb): Promise<HumeEntryWithSegments | null> {
  const all = await listHumeEntriesWithSegments(db);
  return all[0] ?? null;
}

/**
 * Weekly Hume prompt rule (§2.4):
 * Shows once every 7 days counted from the last saved entry (or from onboarding if none).
 * Dismissing ("Later") hides it for the current app open; it reappears on next app open until saved.
 */
export async function shouldShowWeeklyHumePrompt(
  db: FitnessDb,
  dismissedThisOpen: boolean,
  now: Date = new Date()
): Promise<{ show: boolean; daysSinceLast: number | null }> {
  if (dismissedThisOpen) return { show: false, daysSinceLast: null };

  const latest = await getLatestHumeEntry(db);
  if (latest) {
    const elapsedDays = (now.getTime() - Date.parse(latest.entry.measured_at)) / (24 * 60 * 60 * 1000);
    return { show: elapsedDays >= 7, daysSinceLast: Math.floor(elapsedDays) };
  }

  // Only people who already use a Hume Pod get the weekly reminder.
  return { show: false, daysSinceLast: null };
}

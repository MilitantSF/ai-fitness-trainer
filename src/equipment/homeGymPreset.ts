import preload from "../../equipment-preload.json";
import type { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { EQUIPMENT_LOAD_BASES, isEnumValue, type EquipmentLoadBasis } from "../db/enums.ts";
import type { EquipmentLoadMode, EquipmentProfile, EquipmentRecord } from "../db/schema.ts";

/**
 * CL-22: one-tap "Load Home Gym Preset". equipment-preload.json is the single
 * source of truth; nothing is loaded automatically on boot.
 */

interface PreloadItem {
  index: number;
  name: string;
  brand: string | null;
  model_number: string | null;
  is_cardio: boolean;
  load_basis: string;
  load_options_lb: number[] | null;
  load_modes?: unknown;
  profile: EquipmentProfile;
}

export interface HomeGymPresetItem {
  preset_id: string;
  name: string;
  brand: string | null;
  model_number: string | null;
  is_cardio: boolean;
  load_basis: EquipmentLoadBasis;
  load_options_lb: number[] | null;
  load_modes: EquipmentLoadMode[] | null;
  profile: EquipmentProfile;
}

export function presetIdForName(name: string): string {
  return (
    "home-gym-" +
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
  );
}

export function normalizeEquipmentName(name: string): string {
  return name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function copyLoadMode(m: EquipmentLoadMode): EquipmentLoadMode {
  return {
    id: m.id,
    label: m.label,
    load_basis: m.load_basis,
    min_load_lb: m.min_load_lb,
    max_load_lb: m.max_load_lb,
    increment_lb: m.increment_lb,
    load_options_lb: [...m.load_options_lb]
  };
}

export function copyLoadModes(
  modes: readonly EquipmentLoadMode[] | null | undefined
): EquipmentLoadMode[] | null {
  return modes && modes.length > 0 ? modes.map(copyLoadMode) : null;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/** Parses per-station load modes from equipment-preload.json; throws on malformed data. */
export function parseLoadModes(raw: unknown, itemName: string): EquipmentLoadMode[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    throw new Error("equipment-preload.json: load_modes for " + itemName + " must be an array.");
  }
  if (raw.length === 0) return null;
  return raw.map((entry, i) => {
    const m = entry as Record<string, unknown>;
    const where = "equipment-preload.json: load_modes[" + i + "] for " + itemName;
    if (
      typeof m !== "object" ||
      m === null ||
      typeof m.id !== "string" ||
      typeof m.label !== "string" ||
      !isEnumValue(EQUIPMENT_LOAD_BASES, m.load_basis) ||
      !isPositiveNumber(m.min_load_lb) ||
      !isPositiveNumber(m.max_load_lb) ||
      !isPositiveNumber(m.increment_lb) ||
      !Array.isArray(m.load_options_lb) ||
      m.load_options_lb.length === 0 ||
      !m.load_options_lb.every(isPositiveNumber)
    ) {
      throw new Error(where + " is malformed.");
    }
    return {
      id: m.id,
      label: m.label,
      load_basis: m.load_basis,
      min_load_lb: m.min_load_lb,
      max_load_lb: m.max_load_lb,
      increment_lb: m.increment_lb,
      load_options_lb: [...(m.load_options_lb as number[])]
    };
  });
}

/** Returns the per-station modes of a record, or null when it has none. */
export function getLoadModes(e: Pick<EquipmentRecord, "load_modes">): EquipmentLoadMode[] | null {
  return e.load_modes && e.load_modes.length > 0 ? e.load_modes : null;
}

function formatLb(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/**
 * Human-readable per-station summary, e.g.
 * "Functional Trainer Pulleys (2:1): 5\u2013150 lb (5 lb steps) \u00b7 Lat Pulldown & Low Row (dual stack): 10\u2013300 lb (10 lb steps)".
 */
export function formatLoadModesSummary(modes: readonly EquipmentLoadMode[]): string {
  return modes
    .map(
      (m) =>
        m.label +
        ": " +
        formatLb(m.min_load_lb) +
        "\u2013" +
        formatLb(m.max_load_lb) +
        " lb (" +
        formatLb(m.increment_lb) +
        " lb steps)"
    )
    .join(" \u00b7 ");
}

function copyProfile(p: EquipmentProfile): EquipmentProfile {
  return {
    type: p.type,
    primary_movements: [...p.primary_movements],
    load_specs: p.load_specs,
    distinguishing_features: [...p.distinguishing_features],
    unknown: [...p.unknown]
  };
}

export const HOME_GYM_PRESET: readonly HomeGymPresetItem[] = (
  (preload as { items: PreloadItem[] }).items ?? []
).map((item) => ({
  preset_id: presetIdForName(item.name),
  name: item.name,
  brand: item.brand ?? null,
  model_number: item.model_number ?? null,
  is_cardio: Boolean(item.is_cardio),
  load_basis: isEnumValue(EQUIPMENT_LOAD_BASES, item.load_basis) ? item.load_basis : "none",
  load_options_lb: item.load_options_lb ? [...item.load_options_lb] : null,
  load_modes: parseLoadModes(item.load_modes, item.name),
  profile: copyProfile(item.profile)
}));

export interface LoadHomeGymPresetResult {
  added: number;
  restored: number;
  updated: number;
  alreadyPresent: number;
  total: number;
  message: string;
}

export function describePresetResult(r: Omit<LoadHomeGymPresetResult, "message">): string {
  const noun = (n: number) => (n === 1 ? "item" : "items");
  if (r.added === 0 && r.restored === 0) {
    return "All " + r.total + " preset items already loaded";
  }
  const parts: string[] = [];
  if (r.added > 0) parts.push("Loaded " + r.added + " home gym " + noun(r.added));
  if (r.restored > 0) parts.push("Restored " + r.restored + " previously removed " + noun(r.restored));
  if (r.alreadyPresent > 0) parts.push(r.alreadyPresent + " already loaded");
  return parts.join(". ");
}

function findMatch(all: EquipmentRecord[], item: HomeGymPresetItem): EquipmentRecord | undefined {
  const byId = all.filter((e) => e.preset_id === item.preset_id);
  const key = normalizeEquipmentName(item.name);
  const byName = all.filter((e) => normalizeEquipmentName(e.name) === key);
  const candidates = byId.length > 0 ? byId : byName;
  // Prefer an active record when duplicates exist.
  return candidates.find((e) => e.removed_at === null) ?? candidates[0];
}

/**
 * Idempotently loads the 9 home gym preset items into the equipment store.
 * - Missing items are added with their structured profile metadata.
 * - Items already present (by preset id or normalized name) get their structured
 *   profile, per-station load modes, and (for multi-station items) top-level
 *   load fields refreshed, and are left otherwise as the user has them.
 * - Preset items the user removed are restored (removed_at cleared).
 * Tapping repeatedly never creates duplicates.
 */
/** CL-44: named preset registry so additional equipment presets can be added cleanly. */
export interface EquipmentPresetDefinition {
  readonly id: string;
  readonly label: string;
  readonly items: readonly HomeGymPresetItem[];
}

export const EQUIPMENT_PRESETS: readonly EquipmentPresetDefinition[] = [
  {
    id: "home-gym-1",
    label: "Home Gym Preset 1",
    items: HOME_GYM_PRESET
  }
];

export function getEquipmentPreset(presetId: string): EquipmentPresetDefinition | null {
  return EQUIPMENT_PRESETS.find((p) => p.id === presetId) ?? null;
}

/**
 * CL-44: loads a named equipment preset idempotently by preset id.
 */
export async function loadEquipmentPreset(
  db: FitnessDb,
  presetId: string,
  now: Date = new Date()
): Promise<LoadHomeGymPresetResult> {
  const preset = getEquipmentPreset(presetId);
  if (!preset) {
    throw new Error(`Unknown equipment preset: ${presetId}`);
  }
  return loadPresetItems(db, preset.items, now);
}

export async function loadHomeGymPreset(
  db: FitnessDb,
  now: Date = new Date()
): Promise<LoadHomeGymPresetResult> {
  return loadPresetItems(db, HOME_GYM_PRESET, now);
}

async function loadPresetItems(
  db: FitnessDb,
  items: readonly HomeGymPresetItem[],
  now: Date = new Date()
): Promise<LoadHomeGymPresetResult> {
  const all = await db.getAll("equipment");
  const ts = formatIsoWithOffset(now);
  let added = 0;
  let restored = 0;
  let updated = 0;
  let alreadyPresent = 0;

  for (const item of items) {
    const options = item.load_options_lb;
    const structured = {
      preset_id: item.preset_id,
      brand: item.brand,
      model_number: item.model_number,
      profile: copyProfile(item.profile),
      load_modes: copyLoadModes(item.load_modes)
    };
    const match = findMatch(all, item);
    if (!match) {
      const record: EquipmentRecord = {
        name: item.name,
        is_cardio: item.is_cardio,
        load_basis: item.load_basis,
        load_options_lb: options,
        min_load: options && options.length > 0 ? options[0]! : null,
        max_load: options && options.length > 0 ? options[options.length - 1]! : null,
        added_at: ts,
        removed_at: null,
        notes: null,
        ...structured
      };
      const id = Number(await db.add("equipment", record));
      record.id = id;
      all.push(record);
      added++;
      continue;
    }

    const wasRemoved = match.removed_at !== null;
    // Multi-station items: refresh the top-level load fields too, so records
    // loaded before load_modes existed drop their merged list.
    const loadRefresh = item.load_modes
      ? {
          load_basis: item.load_basis,
          load_options_lb: options,
          min_load: options && options.length > 0 ? options[0]! : null,
          max_load: options && options.length > 0 ? options[options.length - 1]! : null
        }
      : {};
    const next: EquipmentRecord = {
      ...match,
      ...structured,
      ...loadRefresh,
      removed_at: null,
      added_at: wasRemoved ? ts : match.added_at
    };
    await db.put("equipment", next);
    Object.assign(match, next);
    if (wasRemoved) restored++;
    else {
      alreadyPresent++;
      updated++;
    }
  }

  const result = { added, restored, updated, alreadyPresent, total: items.length };
  return { ...result, message: describePresetResult(result) };
}

/** Equipment block prepared for the Phase 3 Grok prompt payload (CL-20 / CL-22). */
export interface EquipmentPromptPayload {
  equipment: Array<{
    name: string;
    is_cardio: boolean;
    load_basis: EquipmentLoadBasis;
    load_options_lb: number[] | null;
    min_load: number | null;
    max_load: number | null;
    notes: string | null;
    brand: string | null;
    model_number: string | null;
    profile: EquipmentProfile | null;
    load_modes: EquipmentLoadMode[] | null;
  }>;
}

/**
 * Serializes the active equipment list, including structured preset profiles, so
 * Phase 3 can tell Grok exactly which equipment and specs the user owns.
 */
export async function buildEquipmentPromptPayload(db: FitnessDb): Promise<EquipmentPromptPayload> {
  const all = await db.getAll("equipment");
  return {
    equipment: all
      .filter((e) => e.removed_at === null)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
      .map((e) => ({
        name: e.name,
        is_cardio: e.is_cardio,
        load_basis: e.load_basis,
        load_options_lb: e.load_options_lb ? [...e.load_options_lb] : null,
        min_load: e.min_load,
        max_load: e.max_load,
        notes: e.notes,
        brand: e.brand ?? null,
        model_number: e.model_number ?? null,
        profile: e.profile ? copyProfile(e.profile) : null,
        load_modes: copyLoadModes(e.load_modes)
      }))
  };
}

import { FitnessDb, reqPromise } from "../db/client.ts";
import { formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";
import type {
  ParameterChangeRecord,
  ParameterDefinitionRecord,
  ParameterSnapshotRecord,
  ProfileRecord,
  UserParameterRecord
} from "../db/schema.ts";
import { PARAMETER_DEFINITIONS_SEED } from "./definitions.ts";

export interface EffectiveParameter {
  definition: ParameterDefinitionRecord;
  value: number;
  enabled: boolean;
  is_overridden: boolean;
  reason: string | null;
  updated_at: string | null;
  /** Value sent to Grok: null when a soft parameter is switched off (§3.5). */
  effective_value_for_grok: number | null;
}

export interface GrokParametersSnapshot {
  version: number;
  rigid: Record<string, number>;
  soft: Record<string, number | null>;
}

export interface ParameterEditInput {
  key: string;
  value?: number;
  enabled?: boolean;
  reason?: string | null;
}

export interface ParameterEditResult {
  changed: boolean;
  version: number;
  parameter: EffectiveParameter;
  changeRecord: ParameterChangeRecord | null;
}

export class ParameterValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParameterValidationError";
  }
}

export function buildDefaultProfile(now: Date = new Date()): ProfileRecord {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return {
    id: 1,
    name: "",
    birth_date: null,
    sex: "unspecified",
    height_in: null,
    timezone: tz,
    unit_pref: "lb",
    experience: null,
    available_days_per_week: null,
    parameters_version: 1,
    onboarding_completed_at: null,
    current_training_day: formatTrainingDate(now),
    training_day_started_at: formatIsoWithOffset(now)
  };
}

function resolveEffective(
  def: ParameterDefinitionRecord,
  override?: UserParameterRecord
): EffectiveParameter {
  const value = override ? override.value : def.default_value;
  const enabled = override ? override.enabled : def.default_on;
  const effective_value_for_grok = def.kind === "soft" && !enabled ? null : value;

  return {
    definition: def,
    value,
    enabled,
    is_overridden: override !== undefined,
    reason: override?.reason ?? null,
    updated_at: override?.updated_at ?? null,
    effective_value_for_grok
  };
}

function buildSnapshotPayload(
  version: number,
  effective: readonly EffectiveParameter[]
): GrokParametersSnapshot {
  const rigid: Record<string, number> = {};
  const soft: Record<string, number | null> = {};

  for (const item of effective) {
    if (item.definition.kind === "rigid") {
      rigid[item.definition.key] = item.value;
    } else {
      soft[item.definition.key] = item.effective_value_for_grok;
    }
  }

  return { version, rigid, soft };
}

/**
 * Idempotently seeds all 52 parameter definitions, initializes the default profile at
 * parameters_version = 1, and writes the version 1 snapshot if not already present.
 */
export async function seedParametersAndProfile(
  db: FitnessDb,
  now: Date = new Date()
): Promise<{ seededCount: number; profile: ProfileRecord }> {
  const existingDefs = await db.getAll("parameter_definitions");
  const existingKeys = new Set(existingDefs.map((d) => d.key));

  for (const def of PARAMETER_DEFINITIONS_SEED) {
    if (!existingKeys.has(def.key)) {
      await db.put("parameter_definitions", { ...def });
    }
  }

  // Existing installs keep their stored definitions, so refresh the parts the app owns
  // (limits, type, copy) and bring saved overrides back inside those limits.
  const seedByKey = new Map(PARAMETER_DEFINITIONS_SEED.map((d) => [d.key, d]));
  for (const stored of existingDefs) {
    const seed = seedByKey.get(stored.key);
    if (!seed) continue;
    const { label, description, enforcement, value_type, min_value, max_value } = seed;
    const next = { ...stored, label, description, enforcement, value_type, min_value, max_value };
    if (JSON.stringify(next) !== JSON.stringify(stored)) await db.put("parameter_definitions", next);
  }
  for (const override of await db.getAll("user_parameters")) {
    const seed = seedByKey.get(override.key);
    if (!seed || !Number.isFinite(override.value)) continue;
    // CL-61: whole-number RPE. Rounding down never makes a limit looser.
    const whole = seed.unit === "rpe" ? Math.floor(override.value) : override.value;
    const value = Math.min(seed.max_value, Math.max(seed.min_value, whole));
    if (value !== override.value) await db.put("user_parameters", { ...override, value });
  }

  const allProfiles = await db.getAll("profile");
  let profile = allProfiles[0];
  if (!profile) {
    profile = buildDefaultProfile(now);
    const id = await db.put("profile", profile);
    profile = { ...profile, id: Number(id) };
  }

  const existingV1 = await db.get("parameter_snapshots", 1);
  if (!existingV1) {
    const effective = await getEffectiveParameters(db);
    const payload = buildSnapshotPayload(1, effective);
    await db.put("parameter_snapshots", {
      version: 1,
      snapshot_json: JSON.stringify(payload),
      created_at: formatIsoWithOffset(now)
    });
  }

  return {
    seededCount: await db.count("parameter_definitions"),
    profile
  };
}

export async function getEffectiveParameters(db: FitnessDb): Promise<EffectiveParameter[]> {
  const [defs, overrides] = await Promise.all([
    db.getAll("parameter_definitions"),
    db.getAll("user_parameters")
  ]);

  const overrideMap = new Map(overrides.map((o) => [o.key, o]));
  defs.sort((a, b) => a.sort_order - b.sort_order);

  return defs.map((def) => resolveEffective(def, overrideMap.get(def.key)));
}

export async function getEffectiveParameter(
  db: FitnessDb,
  key: string
): Promise<EffectiveParameter> {
  const def = await db.get("parameter_definitions", key);
  if (!def) {
    throw new ParameterValidationError(`Unknown parameter key: ${key}`);
  }
  const override = await db.get("user_parameters", key);
  return resolveEffective(def, override);
}

export async function getParametersSnapshot(db: FitnessDb): Promise<GrokParametersSnapshot> {
  const [profiles, effective] = await Promise.all([
    db.getAll("profile"),
    getEffectiveParameters(db)
  ]);
  const version = profiles[0]?.parameters_version ?? 1;
  return buildSnapshotPayload(version, effective);
}

function validateValueAndEnabled(
  def: ParameterDefinitionRecord,
  value: number,
  enabled: boolean
): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ParameterValidationError(
      `Parameter "${def.key}" requires a finite number (received ${String(value)}).`
    );
  }

  // CL-61: RPE parameters must be whole numbers (also covers definitions restored from an older backup).
  if ((def.value_type === "integer" || def.unit === "rpe") && !Number.isInteger(value)) {
    throw new ParameterValidationError(
      `Parameter "${def.key}" must be an integer (fractions are not allowed; received ${value}).`
    );
  }

  if (value < def.min_value || value > def.max_value) {
    throw new ParameterValidationError(
      `Parameter "${def.key}" must be between ${def.min_value} and ${def.max_value} ${def.unit} (received ${value}).`
    );
  }

  if (def.kind === "rigid" && !enabled) {
    throw new ParameterValidationError(
      `Rigid parameter "${def.key}" cannot be switched off.`
    );
  }
}

/**
 * Edits a parameter's value and/or enabled state.
 * - Enforces inclusive [min_value, max_value] bounds
 * - Rejects fractions / non-finite numbers for integer parameters
 * - Refuses switching off rigid parameters
 * - Ignores no-op edits
 * - On valid change: updates/deletes user_parameters, increments profile.parameters_version,
 *   writes parameter_changes history, and writes parameter_snapshots entry.
 */
export async function updateParameter(
  db: FitnessDb,
  input: ParameterEditInput,
  now: Date = new Date()
): Promise<ParameterEditResult> {
  const def = await db.get("parameter_definitions", input.key);
  if (!def) {
    throw new ParameterValidationError(`Unknown parameter key: ${input.key}`);
  }

  const currentOverride = await db.get("user_parameters", input.key);
  const current = resolveEffective(def, currentOverride);

  const nextValue = input.value !== undefined ? input.value : current.value;
  const nextEnabled = input.enabled !== undefined ? input.enabled : current.enabled;
  const nextReason = input.reason !== undefined ? input.reason : current.reason;

  validateValueAndEnabled(def, nextValue, nextEnabled);

  if (def.key === "min_training_days") {
    const available = (await db.getAll("profile"))[0]?.available_days_per_week;
    if (available != null && nextValue > available) {
      throw new ParameterValidationError(
        `Minimum training days can't be more than the ${available} days a week you set in your profile.`
      );
    }
  }

  // Ignore no-op edits (unchanged value & enabled)
  if (nextValue === current.value && nextEnabled === current.enabled) {
    const profiles = await db.getAll("profile");
    const version = profiles[0]?.parameters_version ?? 1;
    return {
      changed: false,
      version,
      parameter: current,
      changeRecord: null
    };
  }

  const timestamp = formatIsoWithOffset(now);
  const matchesDefault = nextValue === def.default_value && nextEnabled === def.default_on;

  const result = await db.runTransaction(
    [
      "profile",
      "parameter_definitions",
      "user_parameters",
      "parameter_changes",
      "parameter_snapshots"
    ],
    "readwrite",
    async (tx) => {
      const profileStore = tx.objectStore("profile");
      const defStore = tx.objectStore("parameter_definitions");
      const userParamStore = tx.objectStore("user_parameters");
      const changesStore = tx.objectStore("parameter_changes");
      const snapshotsStore = tx.objectStore("parameter_snapshots");

      const profiles = (await reqPromise(profileStore.getAll())) as ProfileRecord[];
      const profile = profiles[0] ?? buildDefaultProfile(now);
      const nextVersion = profile.parameters_version + 1;
      const updatedProfile: ProfileRecord = {
        ...profile,
        parameters_version: nextVersion
      };
      await reqPromise(profileStore.put(updatedProfile));

      let updatedOverride: UserParameterRecord | undefined;
      if (matchesDefault) {
        await reqPromise(userParamStore.delete(def.key));
      } else {
        updatedOverride = {
          key: def.key,
          value: nextValue,
          enabled: nextEnabled,
          reason: nextReason ?? null,
          updated_at: timestamp
        };
        await reqPromise(userParamStore.put(updatedOverride));
      }

      const changeRecord: ParameterChangeRecord = {
        key: def.key,
        old_value: current.value,
        new_value: nextValue,
        old_enabled: current.enabled,
        new_enabled: nextEnabled,
        reason: nextReason ?? null,
        changed_at: timestamp
      };
      const changeId = await reqPromise(changesStore.add(changeRecord));
      changeRecord.id = Number(changeId);

      const allDefs = (await reqPromise(defStore.getAll())) as ParameterDefinitionRecord[];
      const allOverrides = (await reqPromise(userParamStore.getAll())) as UserParameterRecord[];
      const overrideMap = new Map(allOverrides.map((o) => [o.key, o]));
      allDefs.sort((a, b) => a.sort_order - b.sort_order);

      const allEffective = allDefs.map((d) => resolveEffective(d, overrideMap.get(d.key)));
      const snapshotPayload = buildSnapshotPayload(nextVersion, allEffective);
      const snapshotRecord: ParameterSnapshotRecord = {
        version: nextVersion,
        snapshot_json: JSON.stringify(snapshotPayload),
        created_at: timestamp
      };
      await reqPromise(snapshotsStore.put(snapshotRecord));

      return {
        changed: true,
        version: nextVersion,
        parameter: resolveEffective(def, updatedOverride),
        changeRecord
      };
    }
  );

  return result;
}

/**
 * Resets a parameter back to its definition's default_value and default_on by removing
 * its override in user_parameters (if present), bumping version and logging history.
 */
export async function resetParameterToDefault(
  db: FitnessDb,
  key: string,
  reason: string | null = "Reset to default",
  now: Date = new Date()
): Promise<ParameterEditResult> {
  const def = await db.get("parameter_definitions", key);
  if (!def) {
    throw new ParameterValidationError(`Unknown parameter key: ${key}`);
  }
  return updateParameter(
    db,
    {
      key,
      value: def.default_value,
      enabled: def.default_on,
      reason
    },
    now
  );
}

/** Lowers the weekly minimum when the profile's day count drops below it. */
export async function capMinTrainingDays(db: FitnessDb, availableDays: number | null): Promise<void> {
  if (availableDays === null || !(await db.get("parameter_definitions", "min_training_days"))) return;
  const current = await getEffectiveParameter(db, "min_training_days");
  if (current.value <= availableDays) return;
  await updateParameter(db, {
    key: "min_training_days",
    value: availableDays,
    reason: `Lowered to match ${availableDays} days a week in your profile`
  });
}

export async function getParameterChanges(
  db: FitnessDb,
  key?: string
): Promise<ParameterChangeRecord[]> {
  const rows = key
    ? await db.getByIndex("parameter_changes", "key", key)
    : await db.getAll("parameter_changes");
  return rows.sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
}

export async function getParameterSnapshots(db: FitnessDb): Promise<ParameterSnapshotRecord[]> {
  const rows = await db.getAll("parameter_snapshots");
  return rows.sort((a, b) => b.version - a.version);
}

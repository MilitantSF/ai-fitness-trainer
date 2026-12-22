import { normalizeMovementKey } from "../catalog/catalog.ts";
import { addDaysIso } from "../db/dates.ts";
import {
  COVERAGE_GROUPS,
  DAY_KINDS,
  LOAD_BASES,
  RECOVERY_LEVELS,
  SESSION_TYPES,
  SET_TYPES,
  isEnumValue,
  type CoverageGroup
} from "../db/enums.ts";
import type { GrokResponsePayload } from "./config.ts";
import { RESPONSE_SCHEMA_VERSION } from "./config.ts";
import { isLowerBackStimulusMovement, type GrokRequestPayload } from "./requestBuilder.ts";

export interface ValidationIssue {
  rule: string;
  severity: "blocking" | "advisory";
  origin: "grok_output" | "user_override";
  movement_key: string | null;
  detail: string;
}

export interface ValidationResult {
  valid: boolean;
  blockingErrors: ValidationIssue[];
  advisoryFlags: ValidationIssue[];
  normalizedResponse: GrokResponsePayload | null;
  droppedProposal: boolean;
  normalizations: string[];
}

const WEEKDAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

function canonicalWeekday(value: string): (typeof WEEKDAY_ORDER)[number] | null {
  const v = value.trim().toLowerCase();
  for (const wd of WEEKDAY_ORDER) {
    if (v === wd || v.startsWith(wd) || (wd === "tue" && v.startsWith("tues")) || (wd === "thu" && v.startsWith("thur"))) {
      return wd;
    }
  }
  return null;
}

function sameCardio(
  a: { equipment_name: string; minutes: number; effort: string; timing: string } | null,
  b: { equipment_name: string; minutes: number; effort: string; timing: string } | null
): boolean {
  if (a === null || b === null) return a === null && b === null;
  return (
    normEquip(String(a.equipment_name ?? "")) === normEquip(String(b.equipment_name ?? "")) &&
    Number(a.minutes) === Number(b.minutes) &&
    a.effort === b.effort &&
    a.timing === b.timing
  );
}

const MEDICAL_CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(diagnos(e|is|ed)|prescrib(e|ed|ing) medication|cure(s|d)?|treat(s|ment)? (your|this) (disease|condition|injury)|medical advice|consult a doctor for diagnosis)\b/gi
];

const BODY_AREA_TO_GROUPS: Record<string, CoverageGroup[]> = {
  shoulder_l: ["shoulders", "chest", "upper_back_lats"],
  shoulder_r: ["shoulders", "chest", "upper_back_lats"],
  elbow_l: ["biceps", "triceps"],
  elbow_r: ["biceps", "triceps"],
  wrist_l: ["biceps", "triceps", "shoulders"],
  wrist_r: ["biceps", "triceps", "shoulders"],
  upper_back: ["upper_back_lats", "shoulders"],
  lower_back: ["hamstrings", "glutes", "core", "quads"],
  hip_l: ["glutes", "quads", "hamstrings"],
  hip_r: ["glutes", "quads", "hamstrings"],
  knee_l: ["quads", "hamstrings", "glutes", "calves"],
  knee_r: ["quads", "hamstrings", "glutes", "calves"],
  ankle_l: ["calves", "quads"],
  ankle_r: ["calves", "quads"],
  chest: ["chest"],
  core: ["core"]
};

function normEquip(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ");
}

function roundDownToAvailable(load: number, options: number[]): number {
  const sorted = [...options].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) return load;
  if (sorted.includes(load)) return load;
  let best: number | null = null;
  for (const opt of sorted) {
    if (opt <= load) best = opt;
    else break;
  }
  return best !== null ? best : sorted[0]!;
}

/**
 * Runs all active validators V01–V30 (excluding retired V18, V20, V25) per §3.7.
 * Adapted for dynamic movements and multi-station equipment load_modes.
 */
export function validateGrokResponse(
  rawParsed: unknown,
  request: GrokRequestPayload,
  context?: {
    pastOrStartedWeekdays?: Set<string>;
    existingWeekdaysSnapshot?: Map<string, { day_kind: string; day_label: string }>;
    lastSessionPainKeys?: Set<string>;
  }
): ValidationResult {
  const blockingErrors: ValidationIssue[] = [];
  const advisoryFlags: ValidationIssue[] = [];
  const normalizations: string[] = [];
  let droppedProposal = false;

  const block = (rule: string, detail: string, movement_key: string | null = null) => {
    blockingErrors.push({ rule, severity: "blocking", origin: "grok_output", movement_key, detail });
  };
  const advise = (
    rule: string,
    detail: string,
    movement_key: string | null = null,
    origin: "grok_output" | "user_override" = "grok_output"
  ) => {
    advisoryFlags.push({ rule, severity: "advisory", origin, movement_key, detail });
  };

  // V01: Schema & wide sanity bounds
  if (!rawParsed || typeof rawParsed !== "object") {
    block("V01", "Response is not a JSON object.");
    return { valid: false, blockingErrors, advisoryFlags, normalizedResponse: null, droppedProposal, normalizations };
  }

  const resp = structuredClone(rawParsed) as GrokResponsePayload;

  if (resp.schema_version !== RESPONSE_SCHEMA_VERSION) {
    block("V01", `Invalid schema_version: expected "${RESPONSE_SCHEMA_VERSION}", got "${String(resp.schema_version)}".`);
  }
  if (!isEnumValue(SESSION_TYPES, resp.session_type)) {
    block("V01", `Invalid session_type: ${String(resp.session_type)}.`);
  }
  if (!isEnumValue(DAY_KINDS, resp.day_kind)) {
    block("V01", `Invalid day_kind: ${String(resp.day_kind)}.`);
  }
  if (typeof resp.day_label !== "string" || resp.day_label.trim().length < 1) {
    block("V01", "day_label must be 1–60 characters.");
  } else if (resp.day_label.length > 60) {
    resp.day_label = resp.day_label.slice(0, 60).trim();
    normalizations.push("V01: truncated day_label to 60 characters.");
  }
  if (!resp.recovery_call || !isEnumValue(RECOVERY_LEVELS, resp.recovery_call.level)) {
    block("V01", "recovery_call.level must be green/yellow/red/unknown.");
  }
  if (!Array.isArray(resp.exercises) || resp.exercises.length > 20) {
    block("V01", "exercises must be an array of 0–20 items.");
  }
  if (typeof resp.grok_summary !== "string" || resp.grok_summary.trim().length < 1) {
    block("V01", "grok_summary must be 1–280 characters.");
  } else if (resp.grok_summary.length > 280) {
    resp.grok_summary = resp.grok_summary.slice(0, 279).trimEnd() + "…";
    normalizations.push("V01: truncated grok_summary to 280 characters.");
  }
  if (!resp.weekly_plan || !Array.isArray(resp.weekly_plan.days)) {
    block("V01", "weekly_plan.days must be present.");
  }

  // V02: request_id, day, rulebook_version, parameters_version echo
  if (resp.request_id !== request.request_id) {
    block("V02", `request_id mismatch: expected ${request.request_id}, got ${String(resp.request_id)}.`);
  }
  if (resp.day !== request.generated_for.day) {
    block("V02", `day mismatch: expected ${request.generated_for.day}, got ${String(resp.day)}.`);
  }
  if (resp.rulebook_version !== request.system.rulebook.rulebook_version) {
    block("V02", `rulebook_version mismatch: expected ${request.system.rulebook.rulebook_version}.`);
  }
  if (
    typeof (resp.parameters_version as unknown) === "string" &&
    /^\d+$/.test(String(resp.parameters_version).trim())
  ) {
    resp.parameters_version = Number(String(resp.parameters_version).trim());
    normalizations.push("V02: coerced parameters_version from string to integer.");
  }
  if (resp.parameters_version !== request.parameters.version) {
    block("V02", `parameters_version mismatch: expected ${request.parameters.version}, got ${String(resp.parameters_version)}.`);
  }

  // V03: methodology_version echo
  if (resp.methodology_version !== request.system.methodology.methodology_version) {
    block("V03", `methodology_version mismatch: expected ${request.system.methodology.methodology_version}.`);
  }

  // CL-51: an on-demand stretching request (today_target "stretching") must carry real
  // stretching/mobility movements — never an empty exercises[] — and stays a rest day.
  const stretchingRequested = request.stretching_session_requested === true;
  if (stretchingRequested) {
    if (!Array.isArray(resp.exercises) || resp.exercises.length === 0) {
      block(
        "V01",
        'today_target is "stretching": exercises[] must contain 5-8 concrete bodyweight stretching/mobility movements (load_basis "bodyweight", load 0), not an empty list.'
      );
    }
    if (resp.session_type === "rest" && Array.isArray(resp.exercises) && resp.exercises.length > 0) {
      resp.session_type = "mobility";
      normalizations.push('CL-51: session_type "rest" with stretching movements set to "mobility".');
    }
    if (resp.day_kind !== "rest") {
      resp.day_kind = "rest";
      normalizations.push('CL-51: optional stretching session kept as day_kind "rest".');
    }
    const todayWd = request.generated_for.weekday;
    const todayEntry = resp.weekly_plan?.days?.find?.(
      (d) => d && typeof d.weekday === "string" && (canonicalWeekday(d.weekday) ?? d.weekday) === todayWd
    );
    if (todayEntry && todayEntry.day_kind !== "rest" && !todayEntry.user_extra_day) {
      todayEntry.day_kind = "rest";
      todayEntry.hard_groups = [];
      todayEntry.leg_focused = false;
      todayEntry.core_addon = "none";
      todayEntry.core_movement = null;
      todayEntry.cardio = null;
      normalizations.push('CL-51: today weekly_plan.days entry kept as day_kind "rest" for the optional stretching session.');
    }
    if (resp.cardio_session) {
      resp.cardio_session = null;
      normalizations.push("CL-51: removed cardio_session from optional stretching session on a rest day.");
    }
  }

  // V17a: est_minutes positive
  if (typeof resp.est_minutes !== "number" || !Number.isFinite(resp.est_minutes) || resp.est_minutes <= 0) {
    block("V17a", `est_minutes must be a positive number, got ${String(resp.est_minutes)}.`);
  }

  // Equipment lookup map
  const equipByNorm = new Map(request.equipment.map((e) => [normEquip(e.name), e]));
  const cardioEquipNorm = new Set(request.equipment.filter((e) => e.is_cardio).map((e) => normEquip(e.name)));
  const progressionByKey = new Map(request.progression.map((p) => [p.movement_key, p]));
  const bannedKeys = new Set(request.constraints.banned_movement_keys);
  const bannedAreas = new Set(request.constraints.banned_body_areas);
  const soft = request.parameters.soft;
  const rigid = request.parameters.rigid;

  // Exercises validation (V04a, V04b, V05, V06, V07, V08a, V08b, V09a, V09b, V10, V12, V13, V14, V15, V16, V17b, V23)
  const seenKeys = new Set<string>();
  const exercises = Array.isArray(resp.exercises) ? resp.exercises : [];
  let totalSessionSets = 0;
  let seenAccessory = false;

  for (let i = 0; i < exercises.length; i++) {
    const ex = exercises[i]!;
    const expectedOrder = i + 1;

    // V04a: non-empty movement_name and movement_key === normalized name
    const normKey = typeof ex.movement_name === "string" ? normalizeMovementKey(ex.movement_name) : "";
    if (
      normKey &&
      ex.movement_key !== normKey &&
      typeof ex.movement_key === "string" &&
      normalizeMovementKey(ex.movement_key) === normKey
    ) {
      // Same key differing only by case/punctuation/whitespace — normalize, don't reject.
      normalizations.push(`V04a: normalized movement_key "${ex.movement_key}" to "${normKey}".`);
      ex.movement_key = normKey;
    }
    if (!normKey || ex.movement_key !== normKey) {
      block(
        "V04a",
        `Movement "${String(ex.movement_name)}" has invalid movement_key "${String(ex.movement_key)}" (expected "${normKey}").`
      );
    }

    // V04b: banned_movement_keys (Advisory)
    if (bannedKeys.has(ex.movement_key)) {
      advise("V04b", `Movement "${ex.movement_name}" is in banned_movement_keys.`, ex.movement_key);
    }

    // V08a: exercise_order contiguous from 1; no duplicate movement_key
    if (ex.exercise_order !== expectedOrder) {
      block("V08a", `exercise_order must be contiguous from 1 (got ${String(ex.exercise_order)} at index ${i}).`, ex.movement_key);
    }
    if (seenKeys.has(ex.movement_key)) {
      block("V08a", `Duplicate movement_key "${ex.movement_key}" in session.`, ex.movement_key);
    }
    seenKeys.add(ex.movement_key);

    // V05: equipment_used matches typed equipment list or bodyweight
    const usedEquip = Array.isArray(ex.equipment_used) ? ex.equipment_used : [];
    const matchedEquipRecords: typeof request.equipment = [];
    for (const eqName of usedEquip) {
      const n = normEquip(String(eqName));
      if (n === "bodyweight" || n === "none") continue;
      const found = equipByNorm.get(n);
      if (!found) {
        block("V05", `Equipment "${eqName}" for "${ex.movement_name}" is not in the user's owned equipment list.`, ex.movement_key);
      } else {
        matchedEquipRecords.push(found);
      }
    }

    // V06: Movement loads an active-injury body area (Advisory)
    const exGroups = new Set<CoverageGroup>([...(ex.primary_groups ?? []), ...(ex.secondary_groups ?? [])]);
    for (const inj of request.user.injuries) {
      const mapped = BODY_AREA_TO_GROUPS[inj.body_area] ?? [];
      if (mapped.some((g) => exGroups.has(g))) {
        advise("V06", `"${ex.movement_name}" loads active injury area "${inj.body_area}".`, ex.movement_key);
      }
    }

    // V07: Pain-flagged last session or restricted area (Advisory)
    if (context?.lastSessionPainKeys?.has(ex.movement_key)) {
      advise("V07", `"${ex.movement_name}" was pain-flagged in the previous session.`, ex.movement_key);
    }
    for (const area of bannedAreas) {
      const mapped = BODY_AREA_TO_GROUPS[area] ?? [];
      if (mapped.some((g) => exGroups.has(g))) {
        advise("V07", `"${ex.movement_name}" targets restricted pain area "${area}".`, ex.movement_key);
      }
    }

    // V23: Default order — main before accessory (Advisory)
    if (ex.category === "accessory") seenAccessory = true;
    else if (ex.category === "main" && seenAccessory) {
      advise("V23", `Main movement "${ex.movement_name}" appears after an accessory movement.`, ex.movement_key);
    }

    // Sets checks
    const sets = Array.isArray(ex.sets) ? ex.sets : [];
    if (sets.length < 1 || sets.length > 20) {
      block("V01", `Movement "${ex.movement_name}" must have 1–20 sets.`, ex.movement_key);
    }
    totalSessionSets += sets.length;

    let workingBackoffCount = 0;
    const prog = progressionByKey.get(ex.movement_key);

    for (let sIdx = 0; sIdx < sets.length; sIdx++) {
      const s = sets[sIdx]!;
      // V09a: set_number contiguous from 1; rep_min <= rep_max
      if (s.set_number !== sIdx + 1) {
        block("V09a", `set_number for "${ex.movement_name}" must be contiguous from 1.`, ex.movement_key);
      }
      if (!isEnumValue(SET_TYPES, s.set_type)) {
        block("V01", `Invalid set_type "${String(s.set_type)}" on "${ex.movement_name}".`, ex.movement_key);
      }
      if (
        typeof s.rep_min !== "number" ||
        typeof s.rep_max !== "number" ||
        s.rep_min < 1 ||
        s.rep_max > 100 ||
        s.rep_min > s.rep_max
      ) {
        block("V09a", `Invalid rep range (${s.rep_min}–${s.rep_max}) on "${ex.movement_name}".`, ex.movement_key);
      }
      if (typeof s.load !== "number" || s.load < 0 || s.load > 1500) {
        block("V01", `Load out of wide sanity bounds (0–1500) on "${ex.movement_name}".`, ex.movement_key);
      }

      // V15: load_basis enum + matches equipment's basis (supporting multi-station load_modes!)
      if (!isEnumValue(LOAD_BASES, s.load_basis)) {
        block("V15", `Invalid load_basis "${String(s.load_basis)}" on "${ex.movement_name}".`, ex.movement_key);
      } else if (matchedEquipRecords.length > 0 && s.load_basis !== "bodyweight") {
        // Check if any matched equipment defines a strict load_basis or load_modes
        const allowedBases = new Set<string>();
        for (const eq of matchedEquipRecords) {
          if (eq.load_modes && eq.load_modes.length > 0) {
            for (const mode of eq.load_modes) {
              if (mode.load_basis !== "none") allowedBases.add(mode.load_basis);
            }
          } else if (eq.load_basis !== "none") {
            allowedBases.add(eq.load_basis);
          }
        }
        if (allowedBases.size > 0 && !allowedBases.has(s.load_basis)) {
          block(
            "V15",
            `load_basis "${s.load_basis}" on "${ex.movement_name}" does not match equipment basis (${[...allowedBases].join("/")}).`,
            ex.movement_key
          );
        }
      }

      // V14: Normalise load to available load_options_lb (including matching load_modes station); never rejects
      if (s.load > 0 && matchedEquipRecords.length > 0) {
        const availablePools: number[] = [];
        for (const eq of matchedEquipRecords) {
          if (eq.load_modes && eq.load_modes.length > 0) {
            for (const mode of eq.load_modes) {
              if (mode.load_basis === s.load_basis && mode.load_options_lb.length > 0) {
                availablePools.push(...mode.load_options_lb);
              }
            }
          } else if (eq.load_options_lb && eq.load_options_lb.length > 0) {
            availablePools.push(...eq.load_options_lb);
          }
        }
        if (availablePools.length > 0) {
          const rounded = roundDownToAvailable(s.load, availablePools);
          if (rounded !== s.load) {
            normalizations.push(`V14: rounded "${ex.movement_name}" set #${s.set_number} from ${s.load} to ${rounded} lb.`);
            s.load = rounded;
          }
        }
      }

      if (s.set_type === "working" || s.set_type === "backoff") {
        workingBackoffCount += 1;
      }

      // V12: RPE caps (Advisory)
      const rpeMax = soft.rpe_max;
      if (rpeMax !== null && rpeMax !== undefined && s.rpe_target > rpeMax) {
        advise("V12", `"${ex.movement_name}" set #${s.set_number} rpe_target (${s.rpe_target}) exceeds rpe_max (${rpeMax}).`, ex.movement_key);
      }
      const maxReps = soft.max_reps_per_set;
      if (maxReps !== null && maxReps !== undefined && s.rep_max > maxReps) {
        advise("V12", `"${ex.movement_name}" rep_max (${s.rep_max}) exceeds max_reps_per_set (${maxReps}).`, ex.movement_key);
      }

      // V13: Load progression cap (Advisory)
      if (prog && s.set_type === "working") {
        if (s.load > prog.max_next_load) {
          advise(
            "V13",
            `"${ex.movement_name}" load (${s.load} lb) exceeds max_next_load (${prog.max_next_load} lb).`,
            ex.movement_key
          );
        } else if (!prog.eligible_for_increase && s.load > prog.last_load) {
          advise(
            "V13",
            `"${ex.movement_name}" load increased (${prog.last_load} -> ${s.load} lb) before progression eligibility.`,
            ex.movement_key
          );
        }
      }

      // V16: Rest range when soft values are on (Advisory)
      const restRange = ex.category === "main" ? request.goal.rest_range_sec.main : request.goal.rest_range_sec.accessory;
      if (restRange && (s.rest_sec < restRange[0] || s.rest_sec > restRange[1])) {
        advise(
          "V16",
          `"${ex.movement_name}" rest_sec (${s.rest_sec}s) outside [${restRange[0]}, ${restRange[1]}]s.`,
          ex.movement_key
        );
      }
    }

    // V10: working + backoff sets above max_sets_per_exercise (Advisory)
    const maxSetsPerEx = soft.max_sets_per_exercise;
    if (maxSetsPerEx !== null && maxSetsPerEx !== undefined && workingBackoffCount > maxSetsPerEx) {
      advise(
        "V10",
        `"${ex.movement_name}" has ${workingBackoffCount} working/backoff sets (max_sets_per_exercise = ${maxSetsPerEx}).`,
        ex.movement_key
      );
    }
  }

  // V08b: max_exercises_per_session (Advisory, off by default)
  if (soft.max_exercises_per_session !== null && soft.max_exercises_per_session !== undefined && exercises.length > soft.max_exercises_per_session) {
    advise("V08b", `Session has ${exercises.length} movements (max_exercises_per_session = ${soft.max_exercises_per_session}).`);
  }

  // V17b: session_total_sets_max (Advisory, off by default)
  if (soft.session_total_sets_max !== null && soft.session_total_sets_max !== undefined && totalSessionSets > soft.session_total_sets_max) {
    advise("V17b", `Session has ${totalSessionSets} total sets (session_total_sets_max = ${soft.session_total_sets_max}).`);
  }

  // V19a, V19b, V19c, V24, V27a, V27b, V28a, V28b, V30a, V30b on weekly_plan
  const days = resp.weekly_plan?.days ?? [];
  if (resp.weekly_plan && Array.isArray(resp.weekly_plan.days)) {
    // Normalize weekday spellings ("Monday", "MON", "Mon ") to the canonical enum.
    for (const d of days) {
      if (d && typeof d.weekday === "string") {
        const canon = canonicalWeekday(d.weekday);
        if (canon && canon !== d.weekday) {
          normalizations.push(`V19a: normalized weekday "${d.weekday}" to "${canon}".`);
          d.weekday = canon;
        }
      }
    }
    // Reorder a complete 7-day week that arrived out of order.
    if (days.length === 7) {
      const present = new Set(days.map((d) => d?.weekday));
      const inOrder = days.every((d, i) => d?.weekday === WEEKDAY_ORDER[i]);
      if (!inOrder && WEEKDAY_ORDER.every((wd) => present.has(wd))) {
        days.sort((a, b) => WEEKDAY_ORDER.indexOf(a.weekday) - WEEKDAY_ORDER.indexOf(b.weekday));
        normalizations.push("V19a: reordered weekly_plan.days into Monday → Sunday order.");
      }
    }
    // week_start must be the request's Monday; V24 spacing dates are computed from it.
    const expectedWeekStart = request.weekly_plan_context.week_start;
    if (resp.weekly_plan.week_start !== expectedWeekStart) {
      normalizations.push(
        `V19a: set weekly_plan.week_start from "${String(resp.weekly_plan.week_start)}" to "${expectedWeekStart}".`
      );
      resp.weekly_plan.week_start = expectedWeekStart;
    }
  }
  if (days.length !== 7) {
    block("V19a", `weekly_plan.days must have exactly 7 days, got ${days.length}.`);
  } else {
    let trainingDayCount = 0;
    let coreSessionsCount = 0;
    const overrideByWeekday = new Map(request.user_day_overrides.map((o) => [o.weekday, o]));

    for (let i = 0; i < 7; i++) {
      const d = days[i]!;
      const expectedWd = WEEKDAY_ORDER[i]!;
      if (d.weekday !== expectedWd) {
        block("V19a", `weekly_plan.days[${i}] must be "${expectedWd}", got "${String(d.weekday)}".`);
      }

      // Past or started days not rewritten
      if (context?.pastOrStartedWeekdays?.has(d.weekday)) {
        const prev = context.existingWeekdaysSnapshot?.get(d.weekday);
        if (prev && prev.day_kind !== d.day_kind) {
          block("V19a", `Past or started day "${d.weekday}" was rewritten (${prev.day_kind} -> ${d.day_kind}).`);
        }
      }

      if (d.day_kind === "training") trainingDayCount += 1;

      // V27a: Core structure
      if (d.core_addon !== "none" && d.core_movement === null) {
        block("V27a", `Day "${d.weekday}" has core_addon "${d.core_addon}" without core_movement.`);
      }
      if (d.core_addon === "none" && d.core_movement !== null) {
        block("V27a", `Day "${d.weekday}" has core_movement set while core_addon is "none".`);
      }
      if ((d.day_kind === "rest" || d.day_kind === "cardio_only") && d.core_addon !== "none") {
        block("V27a", `Day "${d.weekday}" (${d.day_kind}) cannot include core_addon.`);
      }
      if (d.core_addon !== "none") coreSessionsCount += 1;

      // V27b: Heavy core on leg_focused day (Advisory)
      if (d.leg_focused && d.core_addon === "heavy") {
        advise("V27b", `Day "${d.weekday}" schedules heavy core on a leg-focused day.`);
      }

      // V28a: Cardio & Warmup rigid + structural checks
      if (d.cardio) {
        if (d.day_kind === "rest") {
          block("V28a", `Day "${d.weekday}" schedules cardio on a rest day.`);
        }
        if (d.cardio.minutes < rigid.min_cardio_minutes) {
          block("V28a", `Day "${d.weekday}" cardio (${d.cardio.minutes} min) is shorter than rigid min_cardio_minutes (${rigid.min_cardio_minutes}).`);
        }
        if (!cardioEquipNorm.has(normEquip(d.cardio.equipment_name))) {
          block("V28a", `Day "${d.weekday}" cardio equipment "${d.cardio.equipment_name}" is not owned cardio equipment.`);
        }
        // V28b (Advisory)
        if (d.leg_focused) {
          advise("V28b", `Day "${d.weekday}" schedules cardio on a leg-focused day.`);
        }
        if (d.cardio.timing === "before_resistance") {
          advise("V28b", `Day "${d.weekday}" schedules cardio before_resistance.`);
        }
      }

      if (d.warmup) {
        if (d.warmup.minutes <= 0 || d.warmup.minutes > rigid.max_warmup_minutes) {
          block("V28a", `Day "${d.weekday}" warmup (${d.warmup.minutes} min) violates rigid bounds (0 < m <= ${rigid.max_warmup_minutes}).`);
        }
      }

      // V30a: Override day checks
      if (d.user_extra_day && d.user_removed_day) {
        block("V30a", `Day "${d.weekday}" cannot be both user_extra_day and user_removed_day.`);
      }
      if (d.user_removed_day && d.day_kind !== "rest") {
        block("V30a", `User-removed day "${d.weekday}" must be day_kind "rest".`);
      }
      const matchingOverride = overrideByWeekday.get(d.weekday);
      if (d.user_extra_day && matchingOverride?.kind !== "extra_day") {
        block("V30a", `Day "${d.weekday}" marked user_extra_day without matching active extra_day override.`);
      }
      if (d.user_removed_day && matchingOverride?.kind !== "remove_day") {
        block("V30a", `Day "${d.weekday}" marked user_removed_day without matching active remove_day override.`);
      }
    }

    if (resp.weekly_plan.days_per_week !== trainingDayCount) {
      // days[] is the source of truth; days_per_week is derived. V19b/V19c still judge the actual count.
      normalizations.push(
        `V19a: set weekly_plan.days_per_week from ${String(resp.weekly_plan.days_per_week)} to planned training days (${trainingDayCount}).`
      );
      resp.weekly_plan.days_per_week = trainingDayCount;
    }

    // V19b: days_per_week above max_training_days or stated availability (Advisory)
    const maxDays = soft.max_training_days;
    if (maxDays !== null && maxDays !== undefined && trainingDayCount > maxDays) {
      const hasExtra = days.some((d) => d.user_extra_day);
      advise(
        hasExtra ? "V30b" : "V19b",
        `Planned training days (${trainingDayCount}) exceed max_training_days (${maxDays}).`,
        null,
        hasExtra ? "user_override" : "grok_output"
      );
    } else if (trainingDayCount > request.user.days_per_week) {
      advise("V19b", `Planned training days (${trainingDayCount}) exceed stated availability (${request.user.days_per_week}).`);
    }

    // V19c: RIGID min_training_days unless recovery_override with reason (or user_removed_day -> V30b)
    if (trainingDayCount < rigid.min_training_days) {
      const userRemoved = days.some((d) => d.user_removed_day);
      const hasOverrideReason = Boolean(resp.recovery_override && resp.recovery_override.reason.trim().length > 0);
      if (userRemoved) {
        advise(
          "V30b",
          `User-removed day brought training days (${trainingDayCount}) below min_training_days (${rigid.min_training_days}).`,
          null,
          "user_override"
        );
      } else if (!hasOverrideReason) {
        block(
          "V19c",
          `Planned training days (${trainingDayCount}) below RIGID min_training_days (${rigid.min_training_days}) without recovery_override.reason.`
        );
      }
    }

    // V27b: weekly core sessions soft max
    if (soft.core_sessions_per_week_max !== null && soft.core_sessions_per_week_max !== undefined && coreSessionsCount > soft.core_sessions_per_week_max) {
      advise("V27b", `Weekly core sessions (${coreSessionsCount}) exceed core_sessions_per_week_max (${soft.core_sessions_per_week_max}).`);
    }

    // V24: RIGID min_gap_days_same_muscle across week boundary (Grok output)
    const hardEvents: Array<{ date: string; group: CoverageGroup; fromUserOverride: boolean }> = [];
    for (const h of request.muscle_group_history) {
      for (const g of h.hard_groups) {
        hardEvents.push({ date: h.day, group: g, fromUserOverride: false });
      }
    }
    const weekStart = resp.weekly_plan.week_start || request.weekly_plan_context.week_start;
    for (let i = 0; i < 7; i++) {
      const d = days[i]!;
      if (d.day_kind !== "training") continue;
      const iso = addDaysIso(weekStart, i);
      for (const g of d.hard_groups ?? []) {
        hardEvents.push({ date: iso, group: g, fromUserOverride: Boolean(d.user_extra_day) });
      }
    }
    const byGroup = new Map<CoverageGroup, Array<{ date: string; fromUserOverride: boolean }>>();
    for (const ev of hardEvents) {
      const list = byGroup.get(ev.group) ?? [];
      if (!list.some((x) => x.date === ev.date)) list.push({ date: ev.date, fromUserOverride: ev.fromUserOverride });
      byGroup.set(ev.group, list);
    }
    for (const [group, events] of byGroup.entries()) {
      events.sort((a, b) => a.date.localeCompare(b.date));
      for (let i = 1; i < events.length; i++) {
        const prev = events[i - 1]!;
        const curr = events[i]!;
        const diffDays = Math.round((Date.parse(curr.date) - Date.parse(prev.date)) / (24 * 60 * 60 * 1000));
        const fullDaysBetween = diffDays - 1;
        if (fullDaysBetween < rigid.min_gap_days_same_muscle) {
          if (curr.fromUserOverride) {
            advise(
              "V30b",
              `User-added day hits "${group}" hard with only ${fullDaysBetween} full day(s) gap (min_gap_days_same_muscle = ${rigid.min_gap_days_same_muscle}).`,
              null,
              "user_override"
            );
          } else {
            block(
              "V24",
              `RIGID spacing breach: "${group}" trained hard on ${prev.date} and ${curr.date} (${fullDaysBetween} full days between < ${rigid.min_gap_days_same_muscle}).`
            );
          }
        }
      }
    }

    // V28a: Today's cardio & warmup checks + match weekly plan
    const todayPlanDay = days.find((d) => d.weekday === request.generated_for.weekday);
    if (resp.cardio_session) {
      if (resp.day_kind === "rest") {
        block("V28a", "Today's cardio_session cannot be scheduled on a rest day.");
      }
      if (resp.cardio_session.minutes < rigid.min_cardio_minutes) {
        block("V28a", `Today's cardio_session (${resp.cardio_session.minutes} min) is shorter than RIGID min_cardio_minutes (${rigid.min_cardio_minutes}).`);
      }
      if (!cardioEquipNorm.has(normEquip(resp.cardio_session.equipment_name))) {
        block("V28a", `Today's cardio equipment "${resp.cardio_session.equipment_name}" is not owned cardio equipment.`);
      }
    }
    if (resp.warmup) {
      if (resp.warmup.minutes <= 0 || resp.warmup.minutes > rigid.max_warmup_minutes) {
        block("V28a", `Today's warmup (${resp.warmup.minutes} min) violates RIGID bounds (0 < m <= ${rigid.max_warmup_minutes}).`);
      }
    }
    if (todayPlanDay) {
      if (!sameCardio(resp.cardio_session ?? null, todayPlanDay.cardio ?? null)) {
        block("V28a", "Today's top-level cardio_session does not match today's entry in weekly_plan.days.");
      }
    }
  }

  // V29a & V29b: weekly_coverage has all 10 groups once each
  const cov = Array.isArray(resp.weekly_coverage) ? resp.weekly_coverage : [];
  const covGroups = new Set(cov.map((c) => c.muscle_group));
  if (cov.length !== 10 || COVERAGE_GROUPS.some((g) => !covGroups.has(g))) {
    block("V29a", "weekly_coverage must include all 10 coverage groups exactly once each.");
  } else {
    for (const row of cov) {
      if (row.stimulus === "none" || row.grok_assessment === "not_covered") {
        advise("V29b", `Coverage group "${row.muscle_group}" has no planned work this week.`);
      }
    }
  }

  // CL-60 V29c (Advisory, never blocking): lower back has no direct or compound stimulus this week.
  {
    const lb = request.lower_back_coverage;
    if (lb && lb.covered_this_week === false) {
      const todayHits = (Array.isArray(resp.exercises) ? resp.exercises : []).some(
        (ex) =>
          ex &&
          (isLowerBackStimulusMovement(String(ex.movement_name ?? "")) ||
            isLowerBackStimulusMovement(String(ex.movement_key ?? "")))
      );
      const today = request.generated_for.day;
      const ws = request.weekly_plan_context.week_start;
      const posterior: string[] = ["hamstrings", "glutes", "quads", "upper_back_lats"];
      const otherPosteriorDay = (Array.isArray(resp.weekly_plan?.days) ? resp.weekly_plan.days : []).some((d, i) => {
        if (!d || d.day_kind !== "training") return false;
        const idx = WEEKDAY_ORDER.indexOf(d.weekday);
        const date = addDaysIso(ws, idx >= 0 ? idx : i);
        // Earlier planned days this week count too: past/started days are locked in weekly_plan.days,
        // so a Legs/Pull day earlier in the week means lower back was already programmed.
        if (date === today) return false;
        return [...(d.hard_groups ?? []), ...(d.light_groups ?? [])].some((g) => posterior.includes(g));
      });
      const banned = (request.constraints.banned_body_areas ?? []).includes("lower_back");
      const painful = (request.constraints.pain_ratings ?? []).some(
        (p) => p.body_area === "lower_back" && p.pain_rating <= 6
      );
      if (!todayHits && !otherPosteriorDay && !banned && !painful) {
        advise(
          "V29c",
          "Lower back (spinal erectors) has no direct or compound posterior-chain stimulus planned for this week: nothing logged earlier this week, nothing today, and no other Pull/Legs/hinge/row/squat day is planned this week. Unless lower_back is restricted by pain or injury, include at least one movement that hits it (a compound hinge, bent-over/barbell row, or heavy squat counts; isolation is not required)."
        );
      }
    }
  }

  // CL-54: cap of 2 hard sessions per week for any muscle group (weekly_plan.days hard_groups).
  {
    const hardCounts = new Map<string, number>();
    for (const d of Array.isArray(resp.weekly_plan?.days) ? resp.weekly_plan.days : []) {
      if (!d || d.day_kind !== "training") continue;
      for (const g of new Set(d.hard_groups ?? [])) {
        hardCounts.set(g, (hardCounts.get(g) ?? 0) + 1);
      }
    }
    for (const [g, n] of hardCounts) {
      if (n > 2) {
        block(
          "V31",
          'Muscle group "' + g + '" is trained hard ' + n + ' times this week; the maximum is 2 hard sessions per week.'
        );
      }
    }
  }

  // V26a & V26b: Proposal checks (drops proposal only on V26a breach, keeps plan)
  if (resp.day_count_proposal) {
    const p = resp.day_count_proposal;
    const validStart = typeof p.proposed_start_date === "string" && p.proposed_start_date >= request.generated_for.day;
    const alreadyPending = request.proposal_context.pending_proposal !== null;
    if (
      !validStart ||
      alreadyPending ||
      typeof p.proposed_days_per_week !== "number" ||
      p.proposed_days_per_week < 1 ||
      p.proposed_days_per_week > 7 ||
      !p.proposed_split_key
    ) {
      resp.day_count_proposal = null;
      droppedProposal = true;
      normalizations.push("V26a: dropped invalid or duplicate day_count_proposal (plan kept).");
    } else {
      // V26b soft proposal thresholds (Advisory, off by default)
      const minWeeks = soft.proposal_min_weeks_on_split;
      const minAdh = soft.proposal_min_adherence_pct;
      const minProg = soft.proposal_min_main_lifts_progressed;
      if (
        (minWeeks !== null && minWeeks !== undefined && request.weekly_plan_context.weeks_on_current_split < minWeeks) ||
        (minAdh !== null && minAdh !== undefined && request.weekly_plan_context.progress.adherence_pct < minAdh) ||
        (minProg !== null && minProg !== undefined && request.weekly_plan_context.progress.main_lifts_progressed < minProg)
      ) {
        advise("V26b", "Day-count proposal sent before soft proposal thresholds were met.");
      }
    }
  }

  // V22: Medical-claims keyword screen on grok_summary (Normalise: strip text, keep plan)
  if (typeof resp.grok_summary === "string") {
    let cleaned = resp.grok_summary;
    for (const pat of MEDICAL_CLAIM_PATTERNS) {
      cleaned = cleaned.replace(pat, "").replace(/\s{2,}/g, " ").trim();
    }
    if (cleaned !== resp.grok_summary) {
      normalizations.push("V22: stripped medical-claim phrasing from grok_summary.");
      resp.grok_summary = cleaned || "Today's workout is tailored to your current goals, equipment, and recovery data.";
    }
  }

  // V21: anomaly_note stored only (Ignore)

  return {
    valid: blockingErrors.length === 0,
    blockingErrors,
    advisoryFlags,
    normalizedResponse: blockingErrors.length === 0 ? resp : null,
    droppedProposal,
    normalizations
  };
}

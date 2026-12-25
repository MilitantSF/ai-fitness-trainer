import { normalizeMovementKey } from "../catalog/catalog.ts";
import { addDaysIso } from "../db/dates.ts";
import {
  COVERAGE_GROUPS,
  DAY_KINDS,
  LOAD_BASES,
  RECOVERY_LEVELS,
  SESSION_TYPES,
  SET_TYPES,
  BODY_AREAS,
  isEnumValue,
  type BodyArea,
  type CoverageGroup
} from "../db/enums.ts";
import { loadableWeight } from "../equipment/loads.ts";
import {
  BODY_AREA_TO_GROUPS,
  MODIFIED_RPE_MAX,
  injuryActionForMovement,
  type InjuryPolicy
} from "../injuries/policy.ts";
import { inferMovementMeta, isMobilityMovement } from "../plans/movementMeta.ts";
import { drillHitsInjury } from "../plans/phases.ts";
import { workingSetsOf } from "../plans/sets.ts";
import { hardAndLightGroups } from "../plans/trainingHistory.ts";
import type { GrokResponsePayload } from "./config.ts";
import { isWarmupOnly } from "./normalize.ts";
import { RESPONSE_SCHEMA_VERSION } from "./config.ts";
import { isLowerBackStimulusMovement, type GrokRequestPayload } from "./requestBuilder.ts";

export interface ValidationIssue {
  rule: string;
  severity: "blocking" | "advisory";
  origin: "grok_output" | "user_override";
  movement_key: string | null;
  detail: string;
}

export interface ValidationContext {
  pastOrStartedWeekdays?: Set<string>;
  existingWeekdaysSnapshot?: Map<string, { day_kind: string; day_label: string }>;
  lastSessionPainKeys?: Set<string>;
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

/** Movements counted in seconds or steps, where a "rep" number above 100 is normal. */
const TIMED_MOVEMENT = /\b(hold|holds|plank|planks|stretch|hang|hangs|carry|carries|walk|wall sit|isometric|l sit|hollow)\b/;
function isTimedMovement(name: string, pattern: unknown): boolean {
  return TIMED_MOVEMENT.test(normalizeMovementKey(name)) || isMobilityMovement(name, String(pattern ?? ""));
}

/** One dumbbell held with both hands, one arm at a time, or added to a bodyweight lift. */
const SINGLE_IMPLEMENT =
  /\b(goblet|single|one arm|1 arm|suitcase|pullover|landmine|weighted|pull up|chin up|dip|dips|push up|sit up|crunch|russian twist|woodchop|wood chop|hip thrust|glute bridge|overhead (triceps )?extension|calf raise|swing|around the world|halo|plank)\b/;

function isSafelyModified(ex: GrokResponsePayload["exercises"][number], lastLoad: number | undefined): boolean {
  const working = workingSetsOf(Array.isArray(ex.sets) ? ex.sets : []);
  return (
    Boolean(ex.note?.trim()) &&
    working.every(
      (s) =>
        s.rpe_target <= MODIFIED_RPE_MAX &&
        // 15% less, with room for rounding to the nearest loadable weight.
        (!lastLoad || s.load_basis === "bodyweight" || s.load <= lastLoad * 0.87)
    )
  );
}

function normEquip(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Runs all active validators V01–V30 (excluding retired V18, V20, V25) per §3.7.
 * Adapted for dynamic movements and multi-station equipment load_modes.
 */
export function validateGrokResponse(
  rawParsed: unknown,
  request: GrokRequestPayload,
  context?: ValidationContext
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
    if (todayEntry?.cardio) todayEntry.cardio = null;
    if (resp.cardio_session) {
      resp.cardio_session = null;
      normalizations.push("CL-51: removed cardio_session from optional stretching session on a rest day.");
    }
  }

  // V17a: est_minutes positive. A rest day may say 0 minutes.
  if (resp.day_kind === "rest" && resp.est_minutes === 0) {
    resp.est_minutes = 1;
    normalizations.push("V17a: set est_minutes to 1 on a rest day.");
  }
  if (typeof resp.est_minutes !== "number" || !Number.isFinite(resp.est_minutes) || resp.est_minutes <= 0) {
    block("V17a", `est_minutes must be a positive number, got ${String(resp.est_minutes)}.`);
  }

  // Equipment lookup map
  const equipByNorm = new Map(request.equipment.map((e) => [normEquip(e.name), e]));
  const cardioEquipNorm = new Set(request.equipment.filter((e) => e.is_cardio).map((e) => normEquip(e.name)));
  const progressionByKey = new Map(request.progression.map((p) => [p.movement_key, p]));
  const bannedKeys = new Set(request.constraints.banned_movement_keys);
  const asAreas = (list: readonly string[] | undefined) =>
    new Set((list ?? []).filter((a): a is BodyArea => isEnumValue(BODY_AREAS, a)));
  const injuryPolicy: InjuryPolicy = {
    avoid: asAreas(request.constraints.banned_body_areas),
    modify: asAreas(request.constraints.modify_body_areas)
  };
  const suspended = new Set<string>([...injuryPolicy.avoid].flatMap((a) => BODY_AREA_TO_GROUPS[a]));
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

    // V06 / V07: movements that load a painful area. One advisory per movement (T14).
    const pattern = inferMovementMeta(ex.movement_name).pattern;
    const exGroups = new Set<CoverageGroup>([...(ex.primary_groups ?? []), ...(ex.secondary_groups ?? [])]);
    const loadsArea = (area: BodyArea) => {
      if (isMobilityMovement(ex.movement_name, ex.movement_pattern)) return false;
      const only: InjuryPolicy = { avoid: new Set([area]), modify: new Set() };
      if (pattern !== "other") return injuryActionForMovement(only, String(ex.movement_pattern ?? ""), ex.movement_name) === "avoid";
      return BODY_AREA_TO_GROUPS[area].some((g) => exGroups.has(g));
    };
    const avoidHits = [...injuryPolicy.avoid].filter(loadsArea);
    const modifyHits = [...injuryPolicy.modify].filter(loadsArea);
    if (avoidHits.length > 0) {
      advise("V06", `"${ex.movement_name}" loads an area rated 1-6 (${avoidHits.join(", ")}). Avoid it until the rating improves.`, ex.movement_key);
    } else if (modifyHits.length > 0 && !isSafelyModified(ex, progressionByKey.get(ex.movement_key)?.last_load)) {
      advise(
        "V06",
        `"${ex.movement_name}" loads an area rated 7-8 (${modifyHits.join(", ")}) without the lighter version: 15-20% less load, RPE 6 or below, and a reason in the note.`,
        ex.movement_key
      );
    } else if (context?.lastSessionPainKeys?.has(ex.movement_key)) {
      advise("V07", `"${ex.movement_name}" was pain-flagged in the previous session.`, ex.movement_key);
    }

    // V23: Default order — main before accessory (Advisory)
    if (isWarmupOnly(ex)) {
      // A warm-up-only opener is not an accessory.
    } else if (ex.category === "accessory") seenAccessory = true;
    else if (ex.category === "main" && seenAccessory) {
      advise("V23", `Main movement "${ex.movement_name}" appears after an accessory movement.`, ex.movement_key);
    }

    // Sets checks
    const sets = Array.isArray(ex.sets) ? ex.sets : [];
    if (sets.length < 1 || sets.length > 20) {
      block("V01", `Movement "${ex.movement_name}" must have 1–20 sets.`, ex.movement_key);
    }
    totalSessionSets += workingSetsOf(sets).length;
    const timed = isTimedMovement(ex.movement_name, ex.movement_pattern);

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
        s.rep_max > (timed ? 600 : 100) ||
        s.rep_min > s.rep_max
      ) {
        block("V09a", `Invalid rep range (${s.rep_min}–${s.rep_max}) on "${ex.movement_name}".`, ex.movement_key);
      }
      if (typeof s.load !== "number" || s.load < 0 || s.load > 1500) {
        block("V01", `Load out of wide sanity bounds (0–1500) on "${ex.movement_name}".`, ex.movement_key);
      }
      if (typeof s.rpe_target !== "number" || !Number.isFinite(s.rpe_target) || s.rpe_target < 1 || s.rpe_target > 10) {
        block("V01", `rpe_target on "${ex.movement_name}" set #${s.set_number} must be a number from 1 to 10.`, ex.movement_key);
      }
      if (typeof s.rest_sec !== "number" || !Number.isFinite(s.rest_sec) || s.rest_sec < 0) {
        block("V01", `rest_sec on "${ex.movement_name}" set #${s.set_number} must be 0 or more seconds.`, ex.movement_key);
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
        // H8: "total" also describes one dumbbell, or weight added to a bodyweight lift.
        const singleTotal =
          s.load_basis === "total" &&
          (allowedBases.has("bodyweight") ||
            (allowedBases.has("per_hand") &&
              (ex.unilateral === true || SINGLE_IMPLEMENT.test(normalizeMovementKey(ex.movement_name)))));
        if (allowedBases.size > 0 && !allowedBases.has(s.load_basis) && !singleTotal) {
          block(
            "V15",
            `load_basis "${s.load_basis}" on "${ex.movement_name}" does not match equipment basis (${[...allowedBases].join("/")}).`,
            ex.movement_key
          );
        }
      }

      // V14: every set, warm-ups included, uses a weight the owned equipment can make; never rejects.
      // Barbell totals include the bar. Unknown plate counts are never capped (H1).
      if (s.load > 0) {
        const rounded = loadableWeight(s.load, matchedEquipRecords, s.load_basis, request.equipment);
        if (rounded !== s.load) {
          normalizations.push(`V14: rounded "${ex.movement_name}" set #${s.set_number} from ${s.load} to ${rounded} lb.`);
          s.load = rounded;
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
      if (maxReps !== null && maxReps !== undefined && !timed && s.rep_max > maxReps) {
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
      if (s.set_type !== "warmup" && restRange && (s.rest_sec < restRange[0] || s.rest_sec > restRange[1])) {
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

  // V10 / V11 / V12: per-muscle volume and special-case effort caps, one advisory per rule.
  const sessionSets: Partial<Record<CoverageGroup, number>> = {};
  for (const ex of exercises) {
    const n = Array.isArray(ex.sets) ? workingSetsOf(ex.sets).length : 0;
    for (const g of new Set(ex.primary_groups ?? [])) sessionSets[g] = (sessionSets[g] ?? 0) + n;
  }
  const groupsOver = (limit: (g: CoverageGroup) => number | null | undefined) =>
    COVERAGE_GROUPS.filter((g) => {
      const max = limit(g);
      return max !== null && max !== undefined && (sessionSets[g] ?? 0) > max;
    });
  const overSession = groupsOver(() => soft.sets_per_muscle_per_session_max);
  if (overSession.length > 0) {
    advise("V10", `More than ${soft.sets_per_muscle_per_session_max} hard sets this session for: ${overSession.join(", ")}.`);
  }
  const overWeek = groupsOver((g) => request.constraints.weekly_sets_remaining?.[g]);
  if (overWeek.length > 0) {
    advise("V11", `Goes past weekly_sets_per_muscle_max (${soft.weekly_sets_per_muscle_max}) for: ${overWeek.join(", ")}.`);
  }
  const volume = request.weekly_plan_context.volume;
  if (volume) {
    const riseSets = soft.volume_rise_sets;
    const risePct = soft.volume_rise_pct;
    const rising = COVERAGE_GROUPS.filter((g) => {
      const last = volume.last_week_sets[g] ?? 0;
      const planned = (volume.this_week_sets[g] ?? 0) + (sessionSets[g] ?? 0);
      if (last === 0 || (sessionSets[g] ?? 0) === 0) return false;
      const bySets = riseSets !== null && riseSets !== undefined && planned > last + riseSets;
      const byPct = risePct !== null && risePct !== undefined && planned > last * (1 + risePct / 100);
      // Both must be passed: 20% of a small week is less than one set.
      return riseSets == null || risePct == null ? bySets || byPct : bySets && byPct;
    });
    if (rising.length > 0) advise("V11", `Weekly sets rise faster than your limit for: ${rising.join(", ")}.`);
  }
  const effortOver = (test: (ex: (typeof exercises)[number]) => number | null | undefined) =>
    exercises.filter((ex) => {
      const cap = test(ex);
      return cap !== null && cap !== undefined && workingSetsOf(Array.isArray(ex.sets) ? ex.sets : []).some((s) => s.rpe_target > cap);
    });
  const doneBefore = new Set(request.movement_history_catalog.map((h) => h.movement_key));
  const newTooHard =
    doneBefore.size === 0 ? [] : effortOver((ex) => (doneBefore.has(ex.movement_key) ? null : soft.new_exercise_rpe_max));
  if (newTooHard.length > 0) {
    advise("V12", `New exercises above RPE ${soft.new_exercise_rpe_max}: ${newTooHard.map((e) => e.movement_name).join(", ")}.`);
  }
  const highRep = soft.high_rep_threshold;
  if (highRep !== null && highRep !== undefined) {
    const tooHard = effortOver((ex) =>
      !isTimedMovement(ex.movement_name, ex.movement_pattern) && ex.sets.some((s) => s.rep_max >= highRep) ? soft.high_rep_rpe_max : null
    );
    if (tooHard.length > 0) {
      advise("V12", `High-rep sets above RPE ${soft.high_rep_rpe_max}: ${tooHard.map((e) => e.movement_name).join(", ")}.`);
    }
  }

  // V08b: max_exercises_per_session (Advisory, off by default). Core add-ons and mobility are on top.
  const isCoreExtra = (ex: (typeof exercises)[number]) =>
    isWarmupOnly(ex) ||
    isMobilityMovement(ex.movement_name, ex.movement_pattern) ||
    ((ex.primary_groups ?? []).length > 0 && ex.primary_groups.every((g) => g === "core"));
  const liftCount = exercises.filter((ex) => !isCoreExtra(ex)).length;
  if (soft.max_exercises_per_session !== null && soft.max_exercises_per_session !== undefined && liftCount > soft.max_exercises_per_session) {
    advise("V08b", `Session has ${liftCount} movements (max_exercises_per_session = ${soft.max_exercises_per_session}).`);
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
    // Overrides belong to a date, so next week's Friday never touches this Friday (H12).
    const planWeekStart = request.weekly_plan_context.week_start;
    const today = request.generated_for.day;
    const dateOf = (i: number) => addDaysIso(planWeekStart, i);
    const overrideByDate = new Map(request.user_day_overrides.map((o) => [o.date, o]));
    const lockedDays = request.weekly_plan_context.week_days ?? [];
    const orderIsFixed = request.weekly_plan_context.week_locked || request.user.preferred_split.user_chosen_days;
    const hasRecoveryReason = Boolean(resp.recovery_override && resp.recovery_override.reason?.trim().length > 0);

    // Structure: today's sections must describe the same day, with something to do on it.
    const todayEntry = days.find((d) => d.weekday === request.generated_for.weekday);
    if (!stretchingRequested) {
      if (todayEntry && todayEntry.day_kind !== resp.day_kind) {
        block("V32", `Today is "${resp.day_kind}" but its weekly_plan.days entry says "${todayEntry.day_kind}".`);
      }
      if (resp.day_kind === "training" && exercises.length === 0) {
        block("V32", "A training day must list its exercises.");
      }
      if (resp.day_kind === "cardio_only" && !resp.cardio_session) {
        block("V32", "A cardio day must include a cardio_session.");
      }
    }
    // The opener is written once, at the top level, and copied to today's entry (CL-58).
    if (todayEntry && JSON.stringify(todayEntry.warmup ?? null) !== JSON.stringify(resp.warmup ?? null)) {
      todayEntry.warmup = resp.warmup ? { ...resp.warmup } : null;
      normalizations.push("CL-58: matched today's weekly_plan warm-up to the session warm-up.");
    }

    for (let i = 0; i < 7; i++) {
      const d = days[i]!;
      const expectedWd = WEEKDAY_ORDER[i]!;
      if (d.weekday !== expectedWd) {
        block("V19a", `weekly_plan.days[${i}] must be "${expectedWd}", got "${String(d.weekday)}".`);
      }

      // Past or started days not rewritten
      if (context?.pastOrStartedWeekdays?.has(d.weekday) && !overrideByDate.has(dateOf(i))) {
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
        if (!equipByNorm.has(normEquip(String(d.warmup.equipment_name ?? "")))) {
          block("V28a", `Day "${d.weekday}" warm-up equipment "${d.warmup.equipment_name}" is not owned.`);
        }
        if (d.warmup.minutes <= 0 || d.warmup.minutes > rigid.max_warmup_minutes) {
          block("V28a", `Day "${d.weekday}" warmup (${d.warmup.minutes} min) violates rigid bounds (0 < m <= ${rigid.max_warmup_minutes}).`);
        }
      }

      const iso = dateOf(i);
      const matchingOverride = overrideByDate.get(iso);
      // V33: day order is fixed once the week is generated, or when the user chose the days.
      const locked = lockedDays[i];
      const isStretchToday = stretchingRequested && iso === today;
      if (orderIsFixed && locked && iso >= today && !matchingOverride && !isStretchToday) {
        const arranged = request.weekly_plan_context.user_arranged === true;
        const why = arranged
          ? "the user arranged this week and only they can move its days"
          : request.weekly_plan_context.week_locked
          ? "this week is already generated and changes start next Monday"
          : "the user chose these weekdays";
        const wasTraining = locked.day_kind === "training";
        if (!wasTraining && d.day_kind === "training") {
          block("V33", `Day "${d.weekday}" must stay "${locked.day_label}": ${why}.`);
        } else if (wasTraining && d.day_kind !== "training" && !hasRecoveryReason) {
          block("V33", `Day "${d.weekday}" (${locked.day_label}) was dropped without recovery_override.reason: ${why}.`);
        } else if (
          wasTraining &&
          d.day_kind === "training" &&
          locked.hard_groups.length > 0 &&
          (d.hard_groups ?? []).some((g) => g !== "core") &&
          !(d.hard_groups ?? []).some((g) => locked.hard_groups.includes(g))
        ) {
          block("V33", `Day "${d.weekday}" moved from "${locked.day_label}" to "${d.day_label}": ${why}.`);
        } else if (
          arranged &&
          // Cardio days, and a lifting day turned into core only, are the user's placement too.
          ((locked.day_kind === "rest" && d.day_kind !== "rest") ||
            (locked.day_kind === "cardio_only" &&
              d.day_kind !== "cardio_only" &&
              !(d.day_kind === "rest" && hasRecoveryReason)) ||
            (wasTraining &&
              d.day_kind === "training" &&
              locked.hard_groups.some((g) => g !== "core") &&
              (d.hard_groups ?? []).length > 0 &&
              (d.hard_groups ?? []).every((g) => g === "core")))
        ) {
          block("V33", `Day "${d.weekday}" changed from "${locked.day_label}" to "${d.day_label}": ${why}.`);
        }
      }

      // V30a: Override day checks, against the overrides the user actually saved.
      if (matchingOverride?.kind === "remove_day" && iso >= today && d.day_kind !== "rest" && !d.user_removed_day) {
        block("V30a", `The user removed "${d.weekday}"; it must be day_kind "rest".`);
      }
      if (matchingOverride?.kind === "remove_day" && d.day_kind === "rest" && !d.user_removed_day) d.user_removed_day = true;
      if (matchingOverride?.kind === "extra_day" && d.day_kind === "training" && !d.user_extra_day) d.user_extra_day = true;
      if (d.user_extra_day && d.user_removed_day) {
        block("V30a", `Day "${d.weekday}" cannot be both user_extra_day and user_removed_day.`);
      }
      if (d.user_removed_day && d.day_kind !== "rest") {
        block("V30a", `User-removed day "${d.weekday}" must be day_kind "rest".`);
      }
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
      const hasExtra = days.some((_, i) => overrideByDate.get(dateOf(i))?.kind === "extra_day");
      advise(
        hasExtra ? "V30b" : "V19b",
        `Planned training days (${trainingDayCount}) exceed max_training_days (${maxDays}).`,
        null,
        hasExtra ? "user_override" : "grok_output"
      );
    } else if (trainingDayCount > request.user.days_per_week) {
      advise("V19b", `Planned training days (${trainingDayCount}) exceed stated availability (${request.user.days_per_week}).`);
    }

    // The minimum is prorated for a first partial week and never exceeds the days available.
    const minTrainingDays = Math.min(request.parameters.rigid.min_training_days, request.constraints.weekly_days.min);
    // V19c: RIGID min_training_days unless recovery_override with reason (or user_removed_day -> V30b)
    if (trainingDayCount < minTrainingDays) {
      const userRemoved = days.some((_, i) => overrideByDate.get(dateOf(i))?.kind === "remove_day");
      if (userRemoved) {
        advise(
          "V30b",
          `User-removed day brought training days (${trainingDayCount}) below min_training_days (${minTrainingDays}).`,
          null,
          "user_override"
        );
      } else if (!hasRecoveryReason) {
        block(
          "V19c",
          `Planned training days (${trainingDayCount}) below RIGID min_training_days (${minTrainingDays}) without recovery_override.reason.`
        );
      }
    }

    // V27b: weekly core sessions soft max
    if (soft.core_sessions_per_week_max !== null && soft.core_sessions_per_week_max !== undefined && coreSessionsCount > soft.core_sessions_per_week_max) {
      advise("V27b", `Weekly core sessions (${coreSessionsCount}) exceed core_sessions_per_week_max (${soft.core_sessions_per_week_max}).`);
    }

    // V24 (2-day gap) and V31 (twice a week). Past days count only as they were really trained;
    // today counts what the exercises train, not just what Grok declared (H4, D1).
    //
    // Only a day the USER added turns a breach into an advisory (H5). That is read from the
    // overrides saved in the app. Grok's own user_extra_day flag is never trusted here.
    const userExtraDates = new Set([
      ...request.user_day_overrides.filter((o) => o.kind === "extra_day").map((o) => o.date),
      ...request.muscle_group_history.filter((h) => h.user_extra_day).map((h) => h.day)
    ]);
    const hardDates = new Map<CoverageGroup, Set<string>>();
    const addHard = (g: CoverageGroup, date: string) => {
      const set = hardDates.get(g) ?? new Set<string>();
      set.add(date);
      hardDates.set(g, set);
    };
    for (const h of request.muscle_group_history) for (const g of h.hard_groups) addHard(g, h.day);
    days.forEach((d, i) => {
      const iso = dateOf(i);
      if (iso < today || (d.day_kind !== "training" && iso !== today)) return;
      if (d.day_kind === "training") for (const g of d.hard_groups ?? []) addHard(g, iso);
      if (iso === today && resp.day_kind === "training") {
        const declared = [...(d.hard_groups ?? []), ...(resp.today_groups?.hard_groups ?? [])];
        const actual = hardAndLightGroups(
          exercises
            .filter((ex) => !isMobilityMovement(ex.movement_name, ex.movement_pattern))
            .map((ex) => ({
              category: ex.category,
              primary: ex.primary_groups ?? [],
              secondary: ex.secondary_groups ?? [],
              working_rpes: workingSetsOf(Array.isArray(ex.sets) ? ex.sets : []).map((s) => s.rpe_target)
            })),
          declared
        );
        for (const g of new Set([...declared, ...actual.hard])) addHard(g, iso);
      }
    });
    const minGap = rigid.min_gap_days_same_muscle;
    // Every pair, not just neighbors, so an allowed day in the middle can never hide a breach around it.
    const gapBreaches = (dates: string[]) =>
      dates.flatMap((prev, i) =>
        dates.slice(i + 1).flatMap((curr) => {
          const full = Math.round((Date.parse(curr) - Date.parse(prev)) / 86_400_000) - 1;
          return full < minGap ? [{ prev, curr, full }] : [];
        })
      );
    // Move Anyway covers one muscle on one pair of dates. Read from the app's record, never from Grok.
    const approvedGaps = request.weekly_plan_context.user_approved_gaps ?? [];
    const userApproved = (g: CoverageGroup, b: { prev: string; curr: string }) =>
      approvedGaps.some((a) => a.muscle_group === g && a.dates.includes(b.prev) && a.dates.includes(b.curr));
    for (const [group, set] of hardDates) {
      const all = [...set].sort();
      // Judged first without the user's extra days, so one can never hide a breach between two others.
      for (const b of gapBreaches(all.filter((d) => !userExtraDates.has(d)))) {
        if (userApproved(group, b)) {
          advise(
            "V30b",
            `You moved a workout so "${group}" is hard on ${b.prev} and ${b.curr}, ${b.full} full day(s) apart (recommended: ${minGap}).`,
            null,
            "user_override"
          );
          continue;
        }
        block(
          "V24",
          `RIGID spacing breach: "${group}" trained hard on ${b.prev} and ${b.curr} (${b.full} full days between < ${minGap}).`
        );
      }
      for (const b of gapBreaches(all)) {
        if (!userExtraDates.has(b.prev) && !userExtraDates.has(b.curr)) continue;
        advise(
          "V30b",
          `Your added day puts "${group}" hard on ${b.prev} and ${b.curr}, ${b.full} full day(s) apart (recommended: ${minGap}).`,
          null,
          "user_override"
        );
      }
      const thisWeek = all.filter((d) => d >= planWeekStart && d <= dateOf(6));
      const withoutExtra = thisWeek.filter((d) => !userExtraDates.has(d));
      if (withoutExtra.length > 2) {
        block(
          "V31",
          `Muscle group "${group}" is trained hard ${withoutExtra.length} times this week; the maximum is 2 hard sessions per week.`
        );
      } else if (thisWeek.length > 2) {
        advise(
          "V30b",
          `Your added day makes ${thisWeek.length} hard "${group}" sessions this week (recommended: 2).`,
          null,
          "user_override"
        );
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
      if (!equipByNorm.has(normEquip(String(resp.warmup.equipment_name ?? "")))) {
        block("V28a", `Today's warm-up equipment "${resp.warmup.equipment_name}" is not owned.`);
      }
      if (resp.warmup.minutes <= 0 || resp.warmup.minutes > rigid.max_warmup_minutes) {
        block("V28a", `Today's warmup (${resp.warmup.minutes} min) violates RIGID bounds (0 < m <= ${rigid.max_warmup_minutes}).`);
      }
    }
    // CL-58 (Advisory): a lifting day opens with a warm-up.
    const isLiftingDay =
      resp.day_kind === "training" &&
      !["mobility", "recovery", "rest", "cardio"].includes(resp.session_type) &&
      exercises.some((ex) => !isCoreExtra(ex));
    if (isLiftingDay && !resp.warmup && !exercises.some((ex) => (ex.sets ?? []).some((s) => s.set_type === "warmup"))) {
      advise("V28b", "Lifting day has no warm-up: no cardio opener and no lighter warm-up sets.");
    }
    // V34: warm-up drills and cool-down stretches. Absent in answers from an older version.
    const drills = Array.isArray(resp.warmup_movements) ? resp.warmup_movements : [];
    const stretches = Array.isArray(resp.cooldown_movements) ? resp.cooldown_movements : [];
    const banned = new Set((request.constraints.banned_body_areas ?? []).filter((a): a is BodyArea => isEnumValue(BODY_AREAS, a)));
    for (const m of [...drills, ...stretches]) {
      if (!String(m?.name ?? "").trim() || !String(m?.duration_or_reps ?? "").trim()) {
        block("V34", "Every warm-up and cool-down movement needs a name and a duration or reps.");
      } else if (drillHitsInjury(m.name, banned)) {
        block("V34", `"${m.name}" loads an area the user has injured.`);
      }
    }
    for (const m of drills) {
      if (m?.equipment && !equipByNorm.has(normEquip(m.equipment))) {
        block("V34", `Warm-up drill equipment "${m.equipment}" is not owned.`);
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
      // A group resting because of an injury is not a gap to fix.
      if (suspended.has(row.muscle_group)) continue;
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
        // Earlier days count only through what was logged, which covered_this_week already holds.
        if (date <= today) return false;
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

  // V26a & V26b: Proposal checks (drops proposal only on V26a breach, keeps plan)
  if (resp.day_count_proposal) {
    const p = resp.day_count_proposal;
    const validStart = typeof p.proposed_start_date === "string" && p.proposed_start_date >= request.generated_for.day;
    const alreadyPending = request.proposal_context.pending_proposal !== null;
    if (
      !validStart ||
      alreadyPending ||
      typeof p.proposed_days_per_week !== "number" ||
      p.proposed_days_per_week < 3 ||
      p.proposed_days_per_week > 6 ||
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

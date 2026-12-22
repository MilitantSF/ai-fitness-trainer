import { FitnessDb } from "../db/client.ts";
import { addDaysIso, formatIsoWithOffset } from "../db/dates.ts";
import type {
  DayOverrideKind,
  FallbackSlot,
  GoalType,
  TodayTarget
} from "../db/enums.ts";
import type {
  GrokRunRecord,
  PlanProposalRecord,
  UserDayOverrideRecord,
  ValidatorFlagRecord,
  WeeklyPlanDayRecord,
  WeeklyPlanRecord,
  WorkoutPlanRecord
} from "../db/schema.ts";
import { assembleFallbackMenu } from "../plans/fallback.ts";
import { getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { applyFixtureStretchingSession } from "../plans/stretching.ts";
import type { WeeklySkeletonDay, WorkoutPlanPayload } from "../plans/types.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import { callGrokResponsesApi, type GrokErrorClass } from "./client.ts";
import type { GrokResponsePayload } from "./config.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse, type ValidationResult } from "./validators.ts";
import { normalizeLiveResponseOrder, normalizeWholeNumberRpe } from "./normalize.ts";

export interface DailyPlanResolution {
  planRecord: WorkoutPlanRecord;
  payload: WorkoutPlanPayload;
  mode: "live" | "fixture";
  usedFallback: boolean;
  fallbackReason: string | null;
  advisoryFlagsCount: number;
  retriesUsedToday: number;
  retriesRemainingToday: number;
  zdrConfirmed: boolean | null;
}

function mapResponseToPlanPayload(
  resp: GrokResponsePayload,
  goalType: GoalType
): WorkoutPlanPayload {
  const weekStart = resp.weekly_plan.week_start;
  const skeleton: WeeklySkeletonDay[] = resp.weekly_plan.days.map((d, idx) => {
    const hard = d.hard_groups ?? [];
    let todayTarget: TodayTarget | null = null;
    let fallbackSlot: FallbackSlot = "full body";
    if (d.day_kind === "training") {
      if (d.leg_focused || hard.includes("quads") || hard.includes("hamstrings")) {
        todayTarget = "legs";
        fallbackSlot = "legs";
      } else if (hard.includes("chest") || hard.includes("shoulders") || hard.includes("triceps")) {
        todayTarget = "push";
        fallbackSlot = "push";
      } else if (hard.includes("upper_back_lats") || hard.includes("biceps")) {
        todayTarget = "pull";
        fallbackSlot = "pull";
      } else if (hard.includes("core")) {
        todayTarget = "core";
        fallbackSlot = "full body";
      }
    }
    return {
      weekday: d.weekday,
      date: addDaysIso(weekStart, idx),
      day_label: d.day_label,
      day_kind: d.day_kind,
      today_target: todayTarget,
      fallback_slot: fallbackSlot,
      hard_groups: hard
    };
  });

  const todayEntry = skeleton.find((s) => s.date === resp.day);
  return {
    source: "grok",
    day: resp.day,
    goal_type: goalType,
    session_type: resp.session_type,
    day_label: resp.day_label,
    day_kind: resp.day_kind,
    today_target: todayEntry?.today_target ?? null,
    fallback_slot: todayEntry?.fallback_slot ?? "full body",
    hard_groups: resp.today_groups.hard_groups,
    est_minutes: resp.est_minutes,
    warmup: resp.warmup,
    cardio_session: resp.cardio_session,
    exercises: resp.exercises.map((ex) => ({
      movement_name: ex.movement_name,
      movement_key: ex.movement_key,
      exercise_order: ex.exercise_order,
      category: ex.category,
      movement_pattern: ex.movement_pattern,
      equipment_used: ex.equipment_used,
      load_basis: ex.sets[0]?.load_basis ?? ex.load_basis ?? "total",
      primary_groups: ex.primary_groups,
      secondary_groups: ex.secondary_groups,
      unilateral: ex.unilateral,
      note: ex.note,
      sets: ex.sets
    })),
    grok_summary: resp.grok_summary,
    weekly_skeleton: skeleton
  };
}

async function countAttemptsToday(db: FitnessDb, day: string): Promise<number> {
  const runs = await db.getAll("grok_runs");
  return runs.filter((r) => r.idempotency_key.includes(`:${day}:`) && !r.idempotency_key.endsWith(":repair")).length;
}

/**
 * Generates or retries today's live Grok plan following the §3.11 Plan State Machine:
 * requested -> generated -> validated -> started -> completed
 * requested on error/timeout -> fallback
 * generated with blocking error -> rejected -> fallback
 * fallback -> validated if a Retry succeeds before Start
 * Never replaces a started or completed plan!
 */
export async function generateLiveDailyPlan(
  db: FitnessDb,
  currentTrainingDay: string,
  options?: {
    fetchImpl?: typeof fetch;
    now?: Date;
    forceRetry?: boolean;
    /** CL-51: on-demand optional stretching/mobility session on a rest day. */
    targetOverride?: "stretching";
  }
): Promise<DailyPlanResolution> {
  const now = options?.now ?? new Date();
  const existingPlans = (await db.getAll("workout_plans")).filter((p) => p.date === currentTrainingDay);
  const activePlan = existingPlans[existingPlans.length - 1] ?? null;

  // Never replace a started or completed plan (§3.11)
  if (activePlan && (activePlan.state === "started" || activePlan.state === "completed")) {
    const payload = activePlan.plan_json as WorkoutPlanPayload;
    const retriesUsed = await countAttemptsToday(db, currentTrainingDay);
    return {
      planRecord: activePlan,
      payload,
      mode: "live",
      usedFallback: activePlan.used_default_plan,
      fallbackReason: null,
      advisoryFlagsCount: 0,
      retriesUsedToday: retriesUsed,
      retriesRemainingToday: Math.max(0, 3 - retriesUsed),
      zdrConfirmed: (await loadIntegrationSettings(db)).zdr_confirmed
    };
  }

  const stretchingRequested = options?.targetOverride === "stretching";

  // If already validated and not a forced retry, return stored plan.
  // CL-51: a stretching request may replace a validated (unstarted) rest plan.
  if (activePlan && activePlan.state === "validated" && !options?.forceRetry && !stretchingRequested) {
    const payload = activePlan.plan_json as WorkoutPlanPayload;
    const retriesUsed = await countAttemptsToday(db, currentTrainingDay);
    return {
      planRecord: activePlan,
      payload,
      mode: "live",
      usedFallback: false,
      fallbackReason: null,
      advisoryFlagsCount: 0,
      retriesUsedToday: retriesUsed,
      retriesRemainingToday: Math.max(0, 3 - retriesUsed),
      zdrConfirmed: (await loadIntegrationSettings(db)).zdr_confirmed
    };
  }

  const attemptsBefore = await countAttemptsToday(db, currentTrainingDay);
  const attemptNo = attemptsBefore + 1;
  const { payload: reqPayload, parameters } = await buildGrokRequestPayload(
    db,
    currentTrainingDay,
    attemptNo,
    { now, ...(stretchingRequested ? { todayTargetOverride: "stretching" as const } : {}) }
  );

  const paramMap = new Map(parameters.map((p) => [p.definition.key, p]));
  const timeoutSec = paramMap.get("grok_timeout_sec")?.value ?? 120;
  const autoRetries = Math.max(0, Math.round(paramMap.get("grok_auto_retries")?.value ?? 0));
  const maxManualRetries = Math.max(1, Math.round(paramMap.get("grok_retries_per_day")?.value ?? 3));

  const instructions = renderPromptP2(parameters);

  // Create/update plan in "requested" state
  const basePlanRecord: WorkoutPlanRecord = activePlan
    ? { ...activePlan, state: "requested", attempt_no: attemptNo, parameters_version: reqPayload.parameters.version }
    : {
        date: currentTrainingDay,
        state: "requested",
        attempt_no: attemptNo,
        goal_type: reqPayload.goal.goal_type,
        session_type: reqPayload.goal.goal_type,
        day_label: "Generating Workout…",
        day_kind: "training",
        est_minutes: 45,
        plan_json: null,
        used_default_plan: false,
        fallback_kind: null,
        parameters_version: reqPayload.parameters.version,
        grok_summary: null
      };
  const planId = Number(await db.put("workout_plans", basePlanRecord));
  basePlanRecord.id = planId;

  let lastErrorReason = "Grok call failed.";
  let lastZdrConfirmed: boolean | null = null;
  let tries = 0;
  let repairUsed = false;
  const maxAutoAttempts = 1 + autoRetries;

  while (tries < maxAutoAttempts) {
    tries += 1;
    const currentAttempt = attemptNo + tries - 1;
    reqPayload.idempotency_key = `${reqPayload.generated_for.user_id}:${currentTrainingDay}:${currentAttempt}`;

    let callRes = await callGrokResponsesApi(db, instructions, reqPayload, {
      timeoutSec,
      fetchImpl: options?.fetchImpl,
      now
    });
    lastZdrConfirmed = callRes.zdrConfirmed;

    if (!callRes.ok || !callRes.parsed) {
      lastErrorReason = callRes.errorMessage ?? `Grok error (${callRes.errorClass ?? "unknown"})`;
      const runRec: GrokRunRecord = {
        idempotency_key: reqPayload.idempotency_key,
        attempt_no: currentAttempt,
        schema_version: reqPayload.schema_version,
        model: callRes.model,
        request_json: JSON.stringify(reqPayload),
        response_json: callRes.rawText,
        http_status: callRes.httpStatus,
        latency_ms: callRes.latencyMs,
        tokens: callRes.tokens,
        outcome: "error",
        error_class: callRes.errorClass,
        validation_errors: [],
        zdr_header: callRes.zdrHeader,
        parameters_version: reqPayload.parameters.version,
        flag_response: null,
        created_at: formatIsoWithOffset(now)
      };
      await db.add("grok_runs", runRec);
      continue;
    }

    // Transition to generated, then run V01-V30 validators
    basePlanRecord.state = "generated";
    await db.put("workout_plans", basePlanRecord);

    // CL-57: fix harmless main/accessory ordering slips before validation.
    const preNorm = normalizeLiveResponseOrder(callRes.parsed);
    // CL-61: whole-number RPE targets only.
    const rpeNorm = normalizeWholeNumberRpe(preNorm.value);
    let validation = validateGrokResponse(rpeNorm.value, reqPayload);
    if (preNorm.normalizations.length > 0) validation.normalizations.unshift(...preNorm.normalizations);
    if (rpeNorm.normalizations.length > 0) validation.normalizations.unshift(...rpeNorm.normalizations);
    const runRec: GrokRunRecord = {
      idempotency_key: reqPayload.idempotency_key,
      attempt_no: currentAttempt,
      schema_version: reqPayload.schema_version,
      model: callRes.model,
      request_json: JSON.stringify(reqPayload),
      response_json: callRes.rawText,
      http_status: callRes.httpStatus,
      latency_ms: callRes.latencyMs,
      tokens: callRes.tokens,
      outcome: validation.valid ? "validated" : "rejected",
      error_class: validation.valid ? null : ("blocking_error" as GrokErrorClass | string),
      validation_errors: [...validation.blockingErrors, ...validation.advisoryFlags],
      zdr_header: callRes.zdrHeader,
      parameters_version: reqPayload.parameters.version,
      flag_response: validation.normalizedResponse?.flag_response ?? null,
      created_at: formatIsoWithOffset(now)
    };
    await db.add("grok_runs", runRec);

    // One-shot validation repair retry: feed the exact blocking validator errors (and the
    // rejected JSON) back to Grok so transient structural slips self-heal before fallback.
    if ((!validation.valid || !validation.normalizedResponse) && !repairUsed) {
      repairUsed = true;
      const repairAttempt = currentAttempt;
      const rejectedJson = callRes.parsed;
      const errors = validation.blockingErrors;
      const repairInstructions =
        instructions +
        "\n\n" +
        [
          "REPAIR REQUEST: your previous JSON response (included in the input under repair.previous_response) was REJECTED by the app's guardrail validators. Return a corrected, complete JSON object matching the schema. Fix EVERY listed error; keep everything else that was valid.",
          "Errors:",
          ...errors.map((e) => `- [${e.rule}] ${e.detail}${e.movement_key ? ` (movement_key: ${e.movement_key})` : ""}`),
          "Reminder: weekly_plan.days must contain exactly 7 entries, Monday through Sunday in order (mon..sun), including every rest day (day_kind rest). weekly_plan_context.week_dates lists the 7 dates. weekly_plan.days_per_week counts training days only.",
          "Echo request_id, day, rulebook_version, methodology_version, and parameters.version exactly as in the original request."
        ].join("\n");
      const repairInput = {
        ...reqPayload,
        idempotency_key: `${reqPayload.generated_for.user_id}:${currentTrainingDay}:${repairAttempt}:repair`,
        repair: {
          validation_errors: errors.map((e) => ({ rule: e.rule, detail: e.detail, movement_key: e.movement_key })),
          previous_response: rejectedJson
        }
      };
      const repairRes = await callGrokResponsesApi(
        db,
        repairInstructions,
        repairInput as unknown as GrokRequestPayload,
        { timeoutSec, fetchImpl: options?.fetchImpl, now }
      );
      if (repairRes.zdrConfirmed !== null) lastZdrConfirmed = repairRes.zdrConfirmed;
      let repairValidation: ValidationResult | null = null;
      if (repairRes.ok && repairRes.parsed) {
        const repairPreNorm = normalizeLiveResponseOrder(repairRes.parsed);
        const repairRpeNorm = normalizeWholeNumberRpe(repairPreNorm.value);
        repairValidation = validateGrokResponse(repairRpeNorm.value, reqPayload);
        if (repairPreNorm.normalizations.length > 0) {
          repairValidation.normalizations.unshift(...repairPreNorm.normalizations);
        }
        if (repairRpeNorm.normalizations.length > 0) {
          repairValidation.normalizations.unshift(...repairRpeNorm.normalizations);
        }
      }
      await db.add("grok_runs", {
        idempotency_key: repairInput.idempotency_key,
        attempt_no: repairAttempt,
        schema_version: reqPayload.schema_version,
        model: repairRes.model,
        request_json: JSON.stringify(repairInput),
        response_json: repairRes.rawText,
        http_status: repairRes.httpStatus,
        latency_ms: repairRes.latencyMs,
        tokens: repairRes.tokens,
        outcome: repairValidation ? (repairValidation.valid ? "validated" : "rejected") : "error",
        error_class: repairValidation
          ? repairValidation.valid
            ? null
            : ("blocking_error" as GrokErrorClass | string)
          : repairRes.errorClass,
        validation_errors: repairValidation
          ? [...repairValidation.blockingErrors, ...repairValidation.advisoryFlags]
          : [],
        zdr_header: repairRes.zdrHeader,
        parameters_version: reqPayload.parameters.version,
        flag_response: repairValidation?.normalizedResponse?.flag_response ?? null,
        created_at: formatIsoWithOffset(now)
      });
      if (repairValidation) {
        validation = repairValidation;
        callRes = repairRes;
      } else if (!repairRes.ok) {
        lastErrorReason =
          "Plan rejected by guardrails: " +
          errors.map((e) => `[${e.rule}] ${e.detail}`).join("; ") +
          ` (repair retry failed: ${repairRes.errorMessage ?? repairRes.errorClass ?? "unknown"})`;
      }
    }

    if (!validation.valid || !validation.normalizedResponse) {
      basePlanRecord.state = "rejected";
      await db.put("workout_plans", basePlanRecord);
      lastErrorReason =
        "Plan rejected by guardrails: " +
        validation.blockingErrors.map((e) => `[${e.rule}] ${e.detail}`).join("; ");
      continue;
    }

    // Validated! Persist plan, weekly plan, recovery call, advisory flags, proposal
    const norm = validation.normalizedResponse;
    const planPayload = mapResponseToPlanPayload(norm, reqPayload.goal.goal_type);

    const validatedRecord: WorkoutPlanRecord = {
      ...basePlanRecord,
      state: "validated",
      attempt_no: currentAttempt,
      session_type: norm.session_type,
      day_label: norm.day_label,
      day_kind: norm.day_kind,
      est_minutes: norm.est_minutes,
      plan_json: planPayload,
      used_default_plan: false,
      fallback_kind: null,
      parameters_version: norm.parameters_version,
      grok_summary: norm.grok_summary
    };
    await db.put("workout_plans", validatedRecord);

    // Persist weekly_plans + weekly_plan_days
    const existingWeeks = (await db.getAll("weekly_plans")).filter(
      (w) => w.week_start === norm.weekly_plan.week_start
    );
    const wpRec: WeeklyPlanRecord = {
      ...(existingWeeks[0]?.id !== undefined ? { id: existingWeeks[0].id } : {}),
      week_start: norm.weekly_plan.week_start,
      days_per_week: norm.weekly_plan.days_per_week,
      split_key: norm.weekly_plan.split,
      reason: norm.weekly_plan.reason,
      cardio_note: norm.cardio_note,
      week_concern: norm.week_concern,
      recovery_override_reason: norm.recovery_override?.reason ?? null,
      parameters_version: norm.parameters_version
    };
    const wpId = Number(await db.put("weekly_plans", wpRec));

    // Replace days for this weekly_plan_id
    const oldDays = (await db.getAll("weekly_plan_days")).filter((d) => d.weekly_plan_id === wpId);
    for (const od of oldDays) {
      if (od.id !== undefined) await db.delete("weekly_plan_days", od.id);
    }
    for (const d of norm.weekly_plan.days) {
      const dayRec: WeeklyPlanDayRecord = {
        weekly_plan_id: wpId,
        weekday: d.weekday,
        day_label: d.day_label,
        day_kind: d.day_kind,
        hard_groups: d.hard_groups,
        light_groups: d.light_groups,
        leg_focused: d.leg_focused,
        core_addon: d.core_addon,
        core_movement: d.core_movement,
        warmup: d.warmup,
        cardio: d.cardio,
        user_extra_day: d.user_extra_day,
        user_removed_day: d.user_removed_day
      };
      await db.add("weekly_plan_days", dayRec);
    }

    // Persist recovery_call
    await db.add("recovery_calls", {
      day: norm.day,
      level: norm.recovery_call.level,
      reason: norm.recovery_call.reason,
      deload: norm.recovery_call.deload
    });

    // Mark previously sent advisory flags as shown_to_grok_at
    const nowIso = formatIsoWithOffset(now);
    const allFlags = await db.getAll("validator_flags");
    const sentFlagIds = new Set(reqPayload.advisory_flags.map((f) => f.flag_id));
    for (const f of allFlags) {
      if (f.id !== undefined && sentFlagIds.has(f.id)) {
        await db.put("validator_flags", {
          ...f,
          shown_to_grok_at: nowIso,
          grok_response: norm.flag_response
        });
      }
    }

    // CL-53: a newly validated plan supersedes older unacknowledged grok_output advisory flags
    // (e.g. stale V29b coverage flags from earlier refreshes) so duplicates never stack.
    for (const f of await db.getAll("validator_flags")) {
      if (f.severity === "advisory" && f.origin === "grok_output" && !f.user_ack) {
        await db.put("validator_flags", { ...f, user_ack: true });
      }
    }

    // Store new advisory flags
    for (const flag of validation.advisoryFlags) {
      const flagRec: ValidatorFlagRecord = {
        rule: flag.rule,
        severity: "advisory",
        origin: flag.origin,
        subject_date: norm.day,
        movement_key: flag.movement_key,
        detail: flag.detail,
        shown_to_user_at: nowIso,
        user_ack: false,
        shown_to_grok_at: null,
        grok_response: null
      };
      await db.add("validator_flags", flagRec);
    }

    // Store proposal if valid and present
    if (norm.day_count_proposal) {
      const propRec: PlanProposalRecord = {
        proposed_days_per_week: norm.day_count_proposal.proposed_days_per_week,
        proposed_split_key: norm.day_count_proposal.proposed_split_key,
        proposed_templates: norm.day_count_proposal.proposed_templates,
        proposed_start_date: norm.day_count_proposal.proposed_start_date,
        start_reason: norm.day_count_proposal.start_reason,
        reason: norm.day_count_proposal.reason,
        status: "pending",
        decided_at: null,
        effective_start_date: null
      };
      await db.add("plan_proposals", propRec);
    }

    const retriesUsed = await countAttemptsToday(db, currentTrainingDay);
    return {
      planRecord: validatedRecord,
      payload: planPayload,
      mode: "live",
      usedFallback: false,
      fallbackReason: null,
      advisoryFlagsCount: validation.advisoryFlags.length,
      retriesUsedToday: retriesUsed,
      retriesRemainingToday: Math.max(0, maxManualRetries - retriesUsed),
      zdrConfirmed: lastZdrConfirmed
    };
  }

  // CL-51: a failed stretching request never swaps a rest day for a lifting fallback.
  // Serve the local bodyweight stretching session instead.
  if (stretchingRequested) {
    const stretched = await applyFixtureStretchingSession(db, currentTrainingDay, {
      replaceRecord: basePlanRecord,
      source: "fallback"
    });
    const retriesUsedS = await countAttemptsToday(db, currentTrainingDay);
    return {
      planRecord: stretched.planRecord,
      payload: stretched.payload,
      mode: "live",
      usedFallback: true,
      fallbackReason: lastErrorReason + " A local bodyweight stretching session was loaded instead.",
      advisoryFlagsCount: 0,
      retriesUsedToday: retriesUsedS,
      retriesRemainingToday: Math.max(0, maxManualRetries - retriesUsedS),
      zdrConfirmed: lastZdrConfirmed
    };
  }

  // All attempts failed or rejected -> serve fallback plan (§2.8, §3.11)
  const fallbackCandidates = await assembleFallbackMenu(db, {
    day: currentTrainingDay,
    slot: "full body"
  });
  const chosenFallback = fallbackCandidates[0]!.plan;

  const fallbackRecord: WorkoutPlanRecord = {
    ...basePlanRecord,
    state: "fallback",
    session_type: chosenFallback.session_type,
    day_label: chosenFallback.day_label,
    day_kind: chosenFallback.day_kind,
    est_minutes: chosenFallback.est_minutes,
    plan_json: chosenFallback,
    used_default_plan: true,
    fallback_kind: chosenFallback.fallback_tier ?? "safe_standard",
    grok_summary: chosenFallback.grok_summary
  };
  await db.put("workout_plans", fallbackRecord);

  const retriesUsed = await countAttemptsToday(db, currentTrainingDay);
  return {
    planRecord: fallbackRecord,
    payload: chosenFallback,
    mode: "live",
    usedFallback: true,
    fallbackReason: lastErrorReason,
    advisoryFlagsCount: 0,
    retriesUsedToday: retriesUsed,
    retriesRemainingToday: Math.max(0, maxManualRetries - retriesUsed),
    zdrConfirmed: lastZdrConfirmed
  };
}

/**
 * Loads today's plan for Home view:
 * - In "fixture" mode: uses existing fixture plan generator.
 * - In "live" mode: returns existing validated/started/completed/fallback plan for today,
 *   or falls back cleanly to fixture until user taps "Generate Live Workout" (or auto-generates if requested).
 */
export async function getTodayPlanForHome(
  db: FitnessDb,
  currentTrainingDay: string
): Promise<{
  planRecord: WorkoutPlanRecord;
  payload: WorkoutPlanPayload;
  mode: "live" | "fixture";
  needsLiveGeneration: boolean;
}> {
  const settings = await loadIntegrationSettings(db);
  if (settings.app_mode === "live") {
    const existing = (await db.getAll("workout_plans")).filter((p) => p.date === currentTrainingDay);
    // Prefer the most recently written plan for the day (CL-51 stretching sessions
    // replace an earlier rest plan in place; robust to older duplicates).
    const liveExisting = existing
      .filter(
        (p) =>
          p.state === "validated" ||
          p.state === "started" ||
          p.state === "completed" ||
          p.state === "fallback"
      )
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
      .pop();
    if (liveExisting && liveExisting.plan_json) {
      // CL-51: a cached offline fixture plan shown before the first live generation is
      // routed through the fixture loader so legacy rest-day "Light Full Body" caches
      // are converted into a real rest day.
      if ((liveExisting.plan_json as WorkoutPlanPayload).source === "fixture") {
        const fx = await getOrCreateDailyFixturePlan(db, currentTrainingDay);
        return { ...fx, mode: "live", needsLiveGeneration: true };
      }
      return {
        planRecord: liveExisting,
        payload: liveExisting.plan_json as WorkoutPlanPayload,
        mode: "live",
        needsLiveGeneration: false
      };
    }
    const fixture = await getOrCreateDailyFixturePlan(db, currentTrainingDay);
    return {
      ...fixture,
      mode: "live",
      needsLiveGeneration: true
    };
  }

  const fixture = await getOrCreateDailyFixturePlan(db, currentTrainingDay);
  return {
    ...fixture,
    mode: "fixture",
    needsLiveGeneration: false
  };
}

export async function acknowledgeAdvisoryFlag(db: FitnessDb, flagId: number): Promise<void> {
  const flag = await db.get("validator_flags", flagId);
  if (!flag) return;
  await db.put("validator_flags", { ...flag, user_ack: true });
}

/** CL-53: acknowledge every pending advisory flag at once. */
export async function acknowledgeAllAdvisoryFlags(db: FitnessDb): Promise<number> {
  const pending = await listPendingAdvisoryFlags(db);
  for (const f of pending) {
    await db.put("validator_flags", { ...f, user_ack: true });
  }
  return pending.length;
}

export async function listPendingAdvisoryFlags(db: FitnessDb): Promise<ValidatorFlagRecord[]> {
  const all = await db.getAll("validator_flags");
  return all.filter((f) => f.severity === "advisory" && !f.user_ack).reverse();
}

export async function getPendingProposal(db: FitnessDb): Promise<PlanProposalRecord | null> {
  const all = await db.getAll("plan_proposals");
  return all.find((p) => p.status === "pending") ?? null;
}

export async function decideProposal(
  db: FitnessDb,
  proposalId: number,
  decision: "approved" | "declined",
  note: string | null = null,
  now: Date = new Date()
): Promise<void> {
  const prop = await db.get("plan_proposals", proposalId);
  if (!prop) return;
  const nowIso = formatIsoWithOffset(now);

  await db.put("plan_proposals", {
    ...prop,
    status: decision,
    decided_at: nowIso,
    effective_start_date: decision === "approved" ? prop.proposed_start_date : null
  });

  if (decision === "approved") {
    const profile = (await db.getAll("profile"))[0];
    if (profile) {
      await db.put("profile", {
        ...profile,
        available_days_per_week: prop.proposed_days_per_week
      });
    }
  } else {
    await db.add("user_pushback", {
      target_kind: "day_count",
      action: "declined",
      note: note ?? `Declined proposal for ${prop.proposed_days_per_week} days/week (${prop.proposed_split_key}).`,
      created_at: nowIso
    });
  }
}

export async function addUserDayOverride(
  db: FitnessDb,
  input: {
    kind: DayOverrideKind;
    date: string;
    target_muscle_groups?: string[];
    note?: string | null;
  }
): Promise<UserDayOverrideRecord> {
  const rec: UserDayOverrideRecord = {
    kind: input.kind,
    date: input.date,
    target_muscle_groups: (input.target_muscle_groups ?? []).slice(0, 3),
    note: input.note ?? null,
    status: "active"
  };
  const id = Number(await db.add("user_day_overrides", rec));
  rec.id = id;
  return rec;
}

export async function listActiveDayOverrides(db: FitnessDb): Promise<UserDayOverrideRecord[]> {
  const all = await db.getAll("user_day_overrides");
  return all.filter((o) => o.status === "active").sort((a, b) => a.date.localeCompare(b.date));
}

export async function cancelDayOverride(db: FitnessDb, overrideId: number): Promise<void> {
  const rec = await db.get("user_day_overrides", overrideId);
  if (!rec) return;
  await db.put("user_day_overrides", { ...rec, status: "cancelled" });
}

import type { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import type { GrokWorkoutCaptureRecord } from "../db/schema.ts";
import type { GrokCallResult } from "../grok/client.ts";
import type { GrokRequestPayload } from "../grok/requestBuilder.ts";
import type { ValidationResult } from "../grok/validators.ts";
import { loadRedactionSecrets, newId, pruneOldest, redactBetaText, redactBetaValue } from "./redact.ts";

/** Keep the newest 100 Grok generations locally: weeks of beta testing, bounded storage. */
export const GROK_CAPTURE_CAP = 100;

export interface GrokCaptureInput {
  request: GrokRequestPayload;
  call: Pick<GrokCallResult, "model" | "httpStatus" | "latencyMs" | "rawText" | "parsed" | "ok" | "errorClass" | "errorMessage">;
  validation: ValidationResult | null;
  attemptNo: number;
  kind: "initial" | "repair";
  now?: Date;
}

/** The user's context at generation time, without the profile name or any credential. */
export function buildContextSnapshot(req: GrokRequestPayload): Record<string, unknown> {
  const { name: _name, ...user } = req.user;
  return {
    generated_for: {
      day: req.generated_for.day,
      weekday: req.generated_for.weekday,
      timezone: req.generated_for.timezone
    },
    user,
    goal: req.goal,
    today_target: req.today_target,
    stretching_session_requested: req.stretching_session_requested ?? false,
    readings: req.readings,
    trends_7d: req.trends_7d,
    recent_logs: req.recent_logs,
    movement_history_catalog: req.movement_history_catalog,
    calibration_results: req.calibration_results,
    progression: req.progression,
    status: req.status,
    constraints: req.constraints,
    parameters: req.parameters,
    equipment: req.equipment
  };
}

function summarize(
  call: GrokCaptureInput["call"],
  validation: ValidationResult | null
): GrokWorkoutCaptureRecord["validation_summary"] {
  if (!call.ok || call.parsed === null || call.parsed === undefined) {
    const parseFailed = call.errorClass === "parse";
    return {
      outcome: parseFailed ? "parse_failed" : "error",
      passed: false,
      error_class: call.errorClass ?? null,
      error_message: call.errorMessage ?? null,
      blocking_errors: [],
      warnings: [],
      normalizations: []
    };
  }
  if (!validation) {
    return {
      outcome: "error",
      passed: false,
      error_class: call.errorClass ?? null,
      error_message: call.errorMessage ?? null,
      blocking_errors: [],
      warnings: [],
      normalizations: []
    };
  }
  return {
    outcome: validation.valid && validation.normalizedResponse ? "validated" : "rejected",
    passed: Boolean(validation.valid && validation.normalizedResponse),
    error_class: validation.valid ? null : "blocking_error",
    error_message: null,
    blocking_errors: validation.blockingErrors,
    warnings: validation.advisoryFlags,
    normalizations: validation.normalizations
  };
}

/**
 * Saves one Grok workout generation locally. Never throws: capture must not
 * change plan generation. Nothing here performs a network request.
 */
export async function captureGrokWorkoutGeneration(
  db: FitnessDb,
  input: GrokCaptureInput
): Promise<GrokWorkoutCaptureRecord | null> {
  try {
    const secrets = await loadRedactionSecrets(db);
    const { call, validation } = input;
    const summary = summarize(call, validation);
    const parsedOk = call.ok && call.parsed !== null && call.parsed !== undefined;
    const finalWorkout = parsedOk ? (validation?.normalizedResponse ?? call.parsed) : null;
    const record: GrokWorkoutCaptureRecord = {
      id: newId(),
      created_at: formatIsoWithOffset(input.now ?? new Date()),
      day: input.request.generated_for.day,
      attempt_no: input.attemptNo,
      kind: input.kind,
      model: call.model,
      http_status: call.httpStatus,
      latency_ms: call.latencyMs,
      context_snapshot: redactBetaValue(buildContextSnapshot(input.request), secrets),
      raw_output: call.rawText === null ? null : redactBetaText(call.rawText, secrets),
      parsed_workout: finalWorkout === null ? null : redactBetaValue(finalWorkout, secrets),
      validation_summary: redactBetaValue(summary, secrets) as GrokWorkoutCaptureRecord["validation_summary"]
    };
    await db.add("grok_workout_captures", record);
    await pruneOldest(db, "grok_workout_captures", GROK_CAPTURE_CAP);
    return record;
  } catch {
    return null;
  }
}

export async function listGrokWorkoutCaptures(db: FitnessDb): Promise<GrokWorkoutCaptureRecord[]> {
  const all = await db.getAll("grok_workout_captures");
  return all.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

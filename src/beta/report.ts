import type { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";
import { listDebugLogs } from "../debug-log/logger.ts";
import { listGrokWorkoutCaptures } from "./grokCapture.ts";
import { flushBetaSessionEvents, listBetaSessionEvents } from "./sessionEvents.ts";
import { loadRedactionSecrets, redactBetaValue, redactSerialized } from "./redact.ts";

export const BETA_REPORT_FORMAT = "fitness-ai-beta-report-1";

export function betaReportFilename(now: Date = new Date()): string {
  return "fitness-ai-beta-report-" + formatTrainingDate(now) + ".json";
}

export interface BetaReport {
  format: typeof BETA_REPORT_FORMAT;
  exported_at: string;
  app: { mode: string | null; training_day: string | null };
  summary: Record<string, number>;
  grok_workout_captures: unknown[];
  beta_session_events: unknown[];
  debug_log: unknown[];
  errors: unknown[];
  feedback: unknown[];
}

/**
 * Builds the shareable beta report from local IndexedDB only. Reads stores;
 * performs no network request.
 */
export async function buildBetaReport(db: FitnessDb, now: Date = new Date()): Promise<{ json: string; filename: string; summary: Record<string, number> }> {
  await flushBetaSessionEvents();
  const secrets = await loadRedactionSecrets(db);
  const [captures, events, logs, workoutLogs, flags, profiles, modeRec] = await Promise.all([
    listGrokWorkoutCaptures(db),
    listBetaSessionEvents(db),
    listDebugLogs(db),
    db.getAll("workout_logs"),
    db.getAll("validator_flags"),
    db.getAll("profile"),
    db.get("onboarding_responses", "__setting__:app_mode")
  ]);

  const sessionErrors = events.filter((e) => e.category === "error");
  const logErrors = logs.filter(
    (l) => (l.http_status !== null && l.http_status >= 400) || /"error_class"/.test(l.raw_response)
  );
  const errors = [
    ...sessionErrors.map((e) => ({ source: "session", at: e.created_at, name: e.name, detail: e.detail })),
    ...logErrors.map((l) => ({ source: "debug_log", at: l.timestamp, service: l.service, endpoint: l.endpoint, http_status: l.http_status, detail: l.raw_response }))
  ].sort((a, b) => a.at.localeCompare(b.at));

  const feedback = workoutLogs
    .filter((w) => w.state === "completed" && (w.notes || w.session_rpe !== null || w.stop_reason))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((w) => ({
      source: "workout_session",
      date: w.date,
      kind: w.kind,
      ended_at: w.ended_at,
      session_rpe: w.session_rpe,
      stop_reason: w.stop_reason,
      notes: w.notes
    }));

  const summary: Record<string, number> = {
    grok_workout_captures: captures.length,
    grok_validated: captures.filter((c) => c.validation_summary.outcome === "validated").length,
    grok_rejected_or_failed: captures.filter((c) => c.validation_summary.outcome !== "validated").length,
    beta_session_events: events.length,
    debug_log: logs.length,
    errors: errors.length,
    feedback: feedback.length,
    guardrail_flags: flags.length
  };

  const report: BetaReport = {
    format: BETA_REPORT_FORMAT,
    exported_at: formatIsoWithOffset(now),
    app: {
      mode: typeof modeRec?.answer === "string" ? modeRec.answer : null,
      training_day: profiles[0]?.current_training_day ?? null
    },
    summary,
    grok_workout_captures: captures,
    beta_session_events: events,
    debug_log: logs,
    errors,
    feedback: [...feedback, ...flags.map((f) => ({ source: "guardrail_flag", ...f }))]
  };
  summary.feedback = report.feedback.length;

  const json = redactSerialized(JSON.stringify(redactBetaValue(report, secrets), null, 2), secrets);
  return { json, filename: betaReportFilename(now), summary };
}

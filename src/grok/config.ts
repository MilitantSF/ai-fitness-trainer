import {
  CARDIO_EFFORTS,
  CORE_ADDONS,
  CORE_MOVEMENTS,
  COVERAGE_GROUPS,
  DAY_KINDS,
  LOAD_BASES,
  RECOVERY_LEVELS,
  SESSION_TYPES,
  SET_TYPES,
  type CardioEffort,
  type CoreAddon,
  type CoreMovement,
  type CoverageGroup,
  type DayKind,
  type LoadBasis,
  type RecoveryLevel,
  type SessionType,
  type SetType
} from "../db/enums.ts";

export const GROK_ENDPOINT = "https://api.x.ai/v1/responses";
export const DEFAULT_GROK_MODEL = "grok-4-1-fast-reasoning";
export const REQUEST_SCHEMA_VERSION = "req-2";
export const RESPONSE_SCHEMA_VERSION = "resp-2";
export const RULEBOOK_VERSION = "rb-2";
export const METHODOLOGY_VERSION = "meth-2";

export interface CoachReference {
  specialty: string;
  coach: string;
}

/** Advisory Methodology Reference (8 Coaches, §2.9). */
export const EIGHT_COACHES: readonly CoachReference[] = [
  { specialty: "Strength", coach: "Greg Nuckols (Stronger By Science)" },
  { specialty: "Strength", coach: "Eric Helms (3DMJ / MASS)" },
  { specialty: "Hypertrophy", coach: "Mike Israetel (Renaissance Periodization)" },
  { specialty: "Hypertrophy", coach: "Brad Schoenfeld (Lehman College)" },
  { specialty: "Cardio / Endurance", coach: "Dr. Stephen Seiler (University of Agder)" },
  { specialty: "Cardio / Endurance", coach: "Dr. Andy Galpin" },
  { specialty: "Calisthenics / Plyometrics", coach: "Dr. Steven Low (Overcoming Gravity)" },
  { specialty: "Calisthenics / Plyometrics", coach: "Daniel Vadnal" }
];

export interface GrokResponseSet {
  set_number: number;
  set_type: SetType;
  rep_min: number;
  rep_max: number;
  load: number;
  load_basis: LoadBasis;
  rest_sec: number;
  rpe_target: number;
}

export interface GrokResponseExercise {
  movement_name: string;
  movement_key: string;
  exercise_order: number;
  category: "main" | "accessory";
  movement_pattern: string;
  equipment_used: string[];
  load_basis?: LoadBasis;
  primary_groups: CoverageGroup[];
  secondary_groups: CoverageGroup[];
  unilateral: boolean;
  note: string | null;
  sets: GrokResponseSet[];
}

export interface GrokResponseWarmup {
  equipment_name: string;
  minutes: number;
}

export interface GrokResponseCardio {
  equipment_name: string;
  minutes: number;
  effort: CardioEffort;
  timing: "after_resistance" | "before_resistance" | "own_session";
}

export interface GrokResponseWeeklyDay {
  weekday: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  day_label: string;
  day_kind: DayKind;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
  leg_focused: boolean;
  core_addon: CoreAddon;
  core_movement: CoreMovement | null;
  warmup: GrokResponseWarmup | null;
  cardio: GrokResponseCardio | null;
  user_extra_day: boolean;
  user_removed_day: boolean;
}

export interface GrokResponseCoverageRow {
  muscle_group: CoverageGroup;
  stimulus: "primary" | "secondary" | "indirect" | "none";
  grok_assessment: "covered" | "light" | "not_covered";
  note: string | null;
}

export interface GrokResponseProposal {
  proposed_days_per_week: number;
  proposed_split_key: string;
  proposed_templates: unknown[];
  proposed_start_date: string;
  start_reason: string;
  reason: string;
}

export interface GrokResponseWarmupMovement {
  name: string;
  cue: string | null;
  duration_or_reps: string;
  equipment: string | null;
}

export type GrokResponseCooldownMovement = Omit<GrokResponseWarmupMovement, "equipment">;

export interface GrokResponsePayload {
  schema_version: "resp-2";
  request_id: string;
  rulebook_version: string;
  methodology_version: string;
  parameters_version: number;
  day: string;
  session_type: SessionType;
  day_label: string;
  day_kind: DayKind;
  today_groups: {
    hard_groups: CoverageGroup[];
    light_groups: CoverageGroup[];
    leg_focused: boolean;
  };
  weekly_plan: {
    week_start: string;
    days_per_week: number;
    days: GrokResponseWeeklyDay[];
    split: string;
    reason: string;
  };
  cardio_session: GrokResponseCardio | null;
  warmup: GrokResponseWarmup | null;
  /** Drills for today, after the `warmup` opener. Absent only in answers from an older version. */
  warmup_movements?: GrokResponseWarmupMovement[];
  cooldown_movements?: GrokResponseCooldownMovement[];
  weekly_coverage: GrokResponseCoverageRow[];
  cardio_note: string | null;
  day_count_proposal: GrokResponseProposal | null;
  recovery_call: {
    level: RecoveryLevel;
    reason: string;
    deload: boolean;
  };
  week_concern: string | null;
  recovery_override: { reason: string } | null;
  flag_response: string | null;
  est_minutes: number;
  exercises: GrokResponseExercise[];
  grok_summary: string;
  anomaly_note: { flag: boolean; reason: string; fields: string[] } | null;
}

const WARMUP_SCHEMA = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      required: ["equipment_name", "minutes"],
      properties: {
        equipment_name: { type: "string" },
        minutes: { type: "number" }
      }
    }
  ]
};

const NULLABLE_TEXT = { anyOf: [{ type: "null" }, { type: "string" }] };

const WARMUP_MOVEMENTS_SCHEMA = {
  type: "array",
  description:
    "Today's warm-up drills, in order, after the machine opener in warmup. 2 to 4 brief dynamic drills specific to today's muscles. Empty on rest, stretching and cardio-only days.",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["name", "cue", "duration_or_reps", "equipment"],
    properties: {
      name: { type: "string" },
      cue: NULLABLE_TEXT,
      duration_or_reps: { type: "string", description: 'Short amount such as "10 per side" or "45 sec".' },
      equipment: NULLABLE_TEXT
    }
  }
};

const COOLDOWN_MOVEMENTS_SCHEMA = {
  type: "array",
  description:
    "3 to 4 light, general stretches after the last lift, about 3 to 5 minutes in total. Empty on rest and stretching days.",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["name", "cue", "duration_or_reps"],
    properties: {
      name: { type: "string" },
      cue: NULLABLE_TEXT,
      duration_or_reps: { type: "string", description: 'Short amount such as "30 sec per side".' }
    }
  }
};

const CARDIO_SCHEMA = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      required: ["equipment_name", "minutes", "effort", "timing"],
      properties: {
        equipment_name: { type: "string" },
        minutes: { type: "number" },
        effort: { type: "string", enum: [...CARDIO_EFFORTS] },
        timing: { type: "string", enum: ["after_resistance", "before_resistance", "own_session"] }
      }
    }
  ]
};

/**
 * Strict JSON Schema for xAI Responses API text.format (workout_v2, §3.8, §3.10).
 */
export const WORKOUT_V2_RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "schema_version",
    "request_id",
    "rulebook_version",
    "methodology_version",
    "parameters_version",
    "day",
    "session_type",
    "day_label",
    "day_kind",
    "today_groups",
    "weekly_plan",
    "cardio_session",
    "warmup",
    "warmup_movements",
    "cooldown_movements",
    "weekly_coverage",
    "cardio_note",
    "day_count_proposal",
    "recovery_call",
    "week_concern",
    "recovery_override",
    "flag_response",
    "est_minutes",
    "exercises",
    "grok_summary",
    "anomaly_note"
  ],
  properties: {
    schema_version: { type: "string", enum: [RESPONSE_SCHEMA_VERSION] },
    request_id: { type: "string" },
    rulebook_version: { type: "string" },
    methodology_version: { type: "string" },
    parameters_version: { type: "integer" },
    day: { type: "string" },
    session_type: { type: "string", enum: [...SESSION_TYPES] },
    day_label: { type: "string" },
    day_kind: { type: "string", enum: [...DAY_KINDS] },
    today_groups: {
      type: "object",
      additionalProperties: false,
      required: ["hard_groups", "light_groups", "leg_focused"],
      properties: {
        hard_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
        light_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
        leg_focused: { type: "boolean" }
      }
    },
    weekly_plan: {
      type: "object",
      description:
        "The full Monday-Sunday calendar week containing generated_for.day. week_start must equal weekly_plan_context.week_start (that Monday). days_per_week is the count of TRAINING days only (day_kind training), not 7.",
      additionalProperties: false,
      required: ["week_start", "days_per_week", "days", "split", "reason"],
      properties: {
        week_start: {
          type: "string",
          description: "YYYY-MM-DD of the Monday of the current week; echo weekly_plan_context.week_start exactly."
        },
        days_per_week: {
          type: "integer",
          description:
            "Number of days in days[] whose day_kind is training (typically 3-6). NOT the number of entries in days[] (always 7)."
        },
        split: { type: "string" },
        reason: { type: "string" },
        days: {
          type: "array",
          description:
            "EXACTLY 7 entries: one for EVERY calendar day of the week, in order Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday (weekdays mon, tue, wed, thu, fri, sat, sun). Include every rest day as an entry with day_kind rest. NEVER list only the training days: e.g. a 4-day training week still has 7 entries (4 training + 3 rest). Use weekly_plan_context.week_dates for the 7 dates.",
          items: {
            type: "object",
            additionalProperties: false,
            required: [
              "weekday",
              "day_label",
              "day_kind",
              "hard_groups",
              "light_groups",
              "leg_focused",
              "core_addon",
              "core_movement",
              "warmup",
              "cardio",
              "user_extra_day",
              "user_removed_day"
            ],
            properties: {
              weekday: {
                type: "string",
                enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
                description:
                  "Weekday of this entry. days[0]=mon, days[1]=tue, days[2]=wed, days[3]=thu, days[4]=fri, days[5]=sat, days[6]=sun."
              },
              day_label: { type: "string" },
              day_kind: {
                type: "string",
                enum: [...DAY_KINDS],
                description: "training, rest, or cardio_only. Rest days must still be present as entries."
              },
              hard_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
              light_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
              leg_focused: { type: "boolean" },
              core_addon: { type: "string", enum: [...CORE_ADDONS] },
              core_movement: { anyOf: [{ type: "null" }, { type: "string", enum: [...CORE_MOVEMENTS] }] },
              warmup: WARMUP_SCHEMA,
              cardio: CARDIO_SCHEMA,
              user_extra_day: { type: "boolean" },
              user_removed_day: { type: "boolean" }
            }
          }
        }
      }
    },
    cardio_session: CARDIO_SCHEMA,
    warmup: WARMUP_SCHEMA,
    warmup_movements: WARMUP_MOVEMENTS_SCHEMA,
    cooldown_movements: COOLDOWN_MOVEMENTS_SCHEMA,
    weekly_coverage: {
      type: "array",
      description:
        "Coverage of all ten muscle groups across the ENTIRE 7-day Monday-Sunday week: completed sessions in coverage_so_far PLUS ALL planned training days in weekly_plan.days, including indirect/assisting stimulus from compound movements. NEVER score weekly_coverage from today's single workout only (e.g. on a Push or Upper Monday, lower-body groups planned later in the week are covered).",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["muscle_group", "stimulus", "grok_assessment", "note"],
        properties: {
          muscle_group: { type: "string", enum: [...COVERAGE_GROUPS] },
          stimulus: {
            type: "string",
            enum: ["primary", "secondary", "indirect", "none"],
            description:
              "Strongest stimulus this group receives across the ENTIRE Monday-Sunday week (completed + all planned training days in weekly_plan.days, including indirect compound work). Use none only if no day of the whole week works this group."
          },
          grok_assessment: {
            type: "string",
            enum: ["covered", "light", "not_covered"],
            description:
              "Assessment for the ENTIRE Monday-Sunday week (completed + all planned days), never just today. not_covered only if the group gets zero work anywhere in the full week."
          },
          note: { anyOf: [{ type: "null" }, { type: "string" }] }
        }
      }
    },
    cardio_note: { anyOf: [{ type: "null" }, { type: "string" }] },
    day_count_proposal: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "proposed_days_per_week",
            "proposed_split_key",
            "proposed_templates",
            "proposed_start_date",
            "start_reason",
            "reason"
          ],
          properties: {
            proposed_days_per_week: { type: "integer" },
            proposed_split_key: { type: "string" },
            proposed_templates: { type: "array", items: { type: "string" } },
            proposed_start_date: { type: "string" },
            start_reason: { type: "string" },
            reason: { type: "string" }
          }
        }
      ]
    },
    recovery_call: {
      type: "object",
      additionalProperties: false,
      required: ["level", "reason", "deload"],
      properties: {
        level: { type: "string", enum: [...RECOVERY_LEVELS] },
        reason: { type: "string" },
        deload: { type: "boolean" }
      }
    },
    week_concern: { anyOf: [{ type: "null" }, { type: "string" }] },
    recovery_override: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["reason"],
          properties: { reason: { type: "string" } }
        }
      ]
    },
    flag_response: { anyOf: [{ type: "null" }, { type: "string" }] },
    est_minutes: { type: "integer" },
    exercises: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "movement_name",
          "movement_key",
          "exercise_order",
          "category",
          "movement_pattern",
          "equipment_used",
          "primary_groups",
          "secondary_groups",
          "unilateral",
          "note",
          "sets"
        ],
        properties: {
          movement_name: { type: "string" },
          movement_key: { type: "string" },
          exercise_order: { type: "integer" },
          category: { type: "string", enum: ["main", "accessory"] },
          movement_pattern: { type: "string" },
          equipment_used: { type: "array", items: { type: "string" } },
          primary_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
          secondary_groups: { type: "array", items: { type: "string", enum: [...COVERAGE_GROUPS] } },
          unilateral: { type: "boolean" },
          note: { anyOf: [{ type: "null" }, { type: "string" }] },
          sets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: [
                "set_number",
                "set_type",
                "rep_min",
                "rep_max",
                "load",
                "load_basis",
                "rest_sec",
                "rpe_target"
              ],
              properties: {
                set_number: { type: "integer" },
                set_type: { type: "string", enum: [...SET_TYPES] },
                rep_min: { type: "integer" },
                rep_max: { type: "integer" },
                load: { type: "number" },
                load_basis: { type: "string", enum: [...LOAD_BASES] },
                rest_sec: { type: "integer" },
                rpe_target: { type: "integer" }
              }
            }
          }
        }
      }
    },
    grok_summary: { type: "string" },
    anomaly_note: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["flag", "reason", "fields"],
          properties: {
            flag: { type: "boolean" },
            reason: { type: "string" },
            fields: { type: "array", items: { type: "string" } }
          }
        }
      ]
    }
  }
};

import { describe, expect, it } from "vitest";
import { WORKOUT_V2_RESPONSE_SCHEMA } from "./config.ts";
import { ensureSessionPhases } from "./normalize.ts";

const request = (banned: string[] = []) =>
  ({ equipment: [{ name: "Resistance Bands" }, { name: "Rogue Echo Rower" }], constraints: { banned_body_areas: banned } }) as never;
const response = (over: object = {}) => ({
  day_kind: "training",
  session_type: "push",
  warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
  exercises: [{ movement_name: "Bench Press" }],
  today_groups: { hard_groups: ["chest"], light_groups: [] },
  cardio_session: null,
  ...over
});
const move = (name: string, equipment: string | null = null) => ({ name, cue: null, duration_or_reps: "10 reps", equipment });
const names = (list: { name: string }[]) => list.map((m) => m.name);
const run = (over: object, banned?: string[]) => ensureSessionPhases(response(over), request(banned)) as { value: any; normalizations: string[] };

describe("Warm-up and cool-down in Grok's answer", () => {
  it("asks for both lists in the response schema", () => {
    const schema = WORKOUT_V2_RESPONSE_SCHEMA as any;
    const root = schema.schema ?? schema.json_schema?.schema ?? schema;
    expect(root.required).toEqual(expect.arrayContaining(["warmup_movements", "cooldown_movements"]));
    expect(root.properties.warmup_movements.items.required).toEqual(["name", "cue", "duration_or_reps", "equipment"]);
    expect(root.properties.cooldown_movements.items.required).toEqual(["name", "cue", "duration_or_reps"]);
  });

  it("keeps a good answer as it is", () => {
    const warm = [move("Band Pull-Apart", "Resistance Bands"), move("Arm Circles")];
    const cool = ["Chest Opener", "Child's Pose", "Seated Forward Fold"].map((name) => ({ name, cue: null, duration_or_reps: "30 sec" }));
    const { value, normalizations } = run({ warmup_movements: warm, cooldown_movements: cool });
    expect(value.warmup_movements).toEqual(warm);
    expect(value.cooldown_movements).toEqual(cool);
    expect(normalizations).toEqual([]);
  });

  it("drops unowned equipment, the repeated rower and injured areas, then fills what is missing", () => {
    const { value, normalizations } = run(
      { warmup_movements: [move("Sled Push", "Prowler Sled"), move("Rogue Echo Rower", "Rogue Echo Rower"), move("Arm Circles")], cooldown_movements: [] },
      ["shoulder_l"]
    );
    expect(names(value.warmup_movements)).not.toEqual(expect.arrayContaining(["Sled Push"]));
    expect(names(value.warmup_movements)).not.toContain("Rogue Echo Rower");
    expect(names(value.warmup_movements)).not.toContain("Arm Circles");
    expect(value.warmup_movements.length).toBeGreaterThanOrEqual(2);
    expect(value.cooldown_movements.length).toBeGreaterThanOrEqual(3);
    expect(normalizations).toHaveLength(1);
  });

  it("fills an older answer without a note, and leaves rest and stretching days empty", () => {
    expect(run({}).value.warmup_movements.length).toBeGreaterThanOrEqual(2);
    expect(run({}).normalizations).toEqual([]);
    const rest = run({ day_kind: "rest", session_type: "rest", exercises: [], warmup_movements: [move("Arm Circles")] }).value;
    expect([rest.warmup_movements, rest.cooldown_movements]).toEqual([[], []]);
    const cardio = run({ exercises: [], cardio_session: { equipment_name: "Rogue Echo Rower", minutes: 30, effort: "easy" } }).value;
    expect(cardio.warmup_movements).toEqual([]);
    expect(cardio.cooldown_movements.length).toBeGreaterThanOrEqual(3);
  });
});

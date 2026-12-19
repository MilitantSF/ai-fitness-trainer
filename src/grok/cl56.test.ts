import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { renderPromptP2 } from "./prompt.ts";

describe("CL-56 two movements per primary muscle group", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  it("prompt targets 2 distinct movements per primary hard group on standard resistance days", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const prompt = renderPromptP2(await getEffectiveParameters(db));
    expect(prompt).toContain("SESSION VOLUME (CL-56)");
    expect(prompt).toContain("target 2 distinct movements per primary muscle group in today_groups.hard_groups");
    expect(prompt).toContain("Push = 2 chest + 2 shoulders + 2 triceps");
    expect(prompt).toContain("Pull = 2 upper_back_lats + 2 biceps");
    expect(prompt).toContain("Legs = 2 quads + 2 hamstrings/glutes, plus calves");
    expect(prompt).toContain("barbell, dumbbells, cables/pulleys, bench");
    expect(prompt).toContain(
      "Scale down to 1 movement per muscle only on deload, low-recovery, or light-pump days, or when parameters.soft.max_exercises_per_session is on and sets a lower cap"
    );
  });

  it("prompt says a conservative start applies to starting loads, not exercise count", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const prompt = renderPromptP2(await getEffectiveParameters(db));
    expect(prompt).toContain("applies only to STARTING LOADS/WEIGHTS");
    expect(prompt).toContain("NEVER reduces the number of exercises or session volume");
  });

  it("keeps CL-55 core guidance intact", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const prompt = renderPromptP2(await getEffectiveParameters(db));
    expect(prompt).toContain("prefer 2 distinct core movements");
    expect(prompt).toContain("program multiple core movements (3-5) paired with stretching/mobility movements");
  });
});

import { describe, expect, it } from "vitest";
import { ProbeSchedule } from "./schedule.js";

const keysOf = (eps: { key: string }[]) => eps.map((ep) => ep.key);
const endpoints = (...keys: string[]) => keys.map((key) => ({ key }));

describe("ProbeSchedule", () => {
  it("keeps the list order before any probe was timed", () => {
    const schedule = new ProbeSchedule();
    expect(keysOf(schedule.order(endpoints("a", "b", "c")))).toEqual(["a", "b", "c"]);
  });

  it("starts the slowest probes first, so a slow addon late in the list can't overrun the slot", () => {
    const schedule = new ProbeSchedule();
    schedule.record("fast", 400);
    schedule.record("medium", 12_000);
    schedule.record("slow", 95_000);
    expect(keysOf(schedule.order(endpoints("fast", "medium", "slow")))).toEqual([
      "slow",
      "medium",
      "fast",
    ]);
  });

  it("starts an addon it has never timed before every timed one", () => {
    const schedule = new ProbeSchedule();
    schedule.record("slow", 95_000);
    expect(keysOf(schedule.order(endpoints("slow", "new")))).toEqual(["new", "slow"]);
  });

  it("keeps an addon that was slow up front for a few fast cycles", () => {
    const schedule = new ProbeSchedule();
    schedule.record("butaca", 100_000);
    schedule.record("steady", 30_000);
    for (let i = 0; i < 3; i++) {
      schedule.record("butaca", 1_000);
      schedule.record("steady", 30_000);
    }
    expect(keysOf(schedule.order(endpoints("steady", "butaca")))).toEqual(["butaca", "steady"]);
    for (let i = 0; i < 20; i++) {
      schedule.record("butaca", 1_000);
      schedule.record("steady", 30_000);
    }
    expect(keysOf(schedule.order(endpoints("butaca", "steady")))).toEqual(["steady", "butaca"]);
  });

  it("forgets addons that left the list", () => {
    const schedule = new ProbeSchedule();
    schedule.record("returning", 95_000);
    schedule.record("other", 50_000);
    schedule.order(endpoints("other"));
    schedule.record("returning", 1_000);
    expect(keysOf(schedule.order(endpoints("returning", "other")))).toEqual(["other", "returning"]);
  });
});

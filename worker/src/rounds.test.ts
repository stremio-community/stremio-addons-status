import { afterEach, describe, expect, it, vi } from "vitest";
import { ProbeRounds, everySlot } from "./rounds.js";

const SLOT = 300_000;

/** A probe that stays in flight until the test settles it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("everySlot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts the next round on its slot while a slow probe still holds the previous one", async () => {
    vi.useFakeTimers({ now: 0 });
    const started: number[] = [];
    void everySlot(SLOT, () => {
      started.push(Date.now());
      return new Promise((r) => setTimeout(r, SLOT + 138_000));
    });
    await vi.advanceTimersByTimeAsync(3 * SLOT);
    expect(started).toEqual([SLOT, 2 * SLOT, 3 * SLOT]);
  });
});

describe("ProbeRounds", () => {
  const ep = (key: string) => ({ key });

  it("leaves an addon still probing from the last round out of the next one", async () => {
    const rounds = new ProbeRounds<{ key: string }>(8);
    const xpartacus = deferred();
    const probed: string[] = [];
    const first = rounds.run([ep("xpartacus"), ep("fast")], async ({ key }) => {
      probed.push(key);
      if (key === "xpartacus") await xpartacus.promise;
    });
    await flush();

    const second = await rounds.run([ep("xpartacus"), ep("fast")], async ({ key }) => {
      probed.push(key);
    });
    expect(second).toEqual([ep("xpartacus")]);
    expect(probed).toEqual(["xpartacus", "fast", "fast"]);

    xpartacus.resolve();
    expect(await first).toEqual([]);
    expect(await rounds.run([ep("xpartacus")], async () => {})).toEqual([]);
  });

  it("shares its workers across overlapping rounds", async () => {
    const rounds = new ProbeRounds<{ key: string }>(2);
    const gates = new Map<string, ReturnType<typeof deferred>>();
    let inFlight = 0;
    let peak = 0;
    const probe = async ({ key }: { key: string }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const gate = deferred();
      gates.set(key, gate);
      await gate.promise;
      inFlight--;
    };
    const first = rounds.run([ep("a"), ep("b")], probe);
    await flush();
    const second = rounds.run([ep("c"), ep("d")], probe);
    await flush();
    expect([...gates.keys()]).toEqual(["a", "b"]);

    gates.get("a")!.resolve();
    await flush();
    expect([...gates.keys()]).toEqual(["a", "b", "c"]);

    for (const key of ["b", "c"]) gates.get(key)!.resolve();
    await flush();
    gates.get("d")!.resolve();
    await Promise.all([first, second]);
    expect(peak).toBe(2);
  });
});

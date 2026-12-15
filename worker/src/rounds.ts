import pLimit from "p-limit";
import { nextSlotAfter, sleep } from "./utils.js";

/**
 * Runs every round's probes on one shared pool of workers, so a probe that outlasts its round keeps its worker while the next round starts on the others.
 * An endpoint whose probe from an earlier round is still running or queued sits the new round out, so it is never probed twice at once and the queue never holds it twice.
 */
export class ProbeRounds<T extends { key: string }> {
  private readonly limit: ReturnType<typeof pLimit>;
  private readonly pending = new Set<string>();

  constructor(concurrency: number) {
    this.limit = pLimit(concurrency);
  }

  /** Resolves once this round's probes have finished, with the endpoints it left to an earlier round. */
  async run(endpoints: readonly T[], probe: (ep: T) => Promise<void>): Promise<T[]> {
    const stillPending: T[] = [];
    const probes: Promise<void>[] = [];
    for (const ep of endpoints) {
      if (this.pending.has(ep.key)) {
        stillPending.push(ep);
        continue;
      }
      this.pending.add(ep.key);
      probes.push(this.limit(() => probe(ep)).finally(() => this.pending.delete(ep.key)));
    }
    await Promise.all(probes);
    return stillPending;
  }
}

/**
 * Starts `round` on every whole multiple of `intervalMs` without waiting for the previous round, so a round whose last probe turns slow can't make the next one skip its slot.
 * `round` handles its own errors.
 */
export async function everySlot(intervalMs: number, round: () => Promise<void>): Promise<never> {
  let slot = nextSlotAfter(Date.now(), intervalMs);
  for (;;) {
    await sleep(Math.max(0, slot - Date.now()));
    void round();
    // From the slot, not the clock, so a timer firing a millisecond early can't run the same slot twice.
    slot = nextSlotAfter(Math.max(Date.now(), slot), intervalMs);
  }
}

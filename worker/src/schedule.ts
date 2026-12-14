/**
 * How much of an addon's slowest recent probe it still owes per cycle.
 * Probe times swing from cycle to cycle, so an addon that just answered fast keeps its place near the front for a while.
 */
const DECAY = 0.9;

/**
 * Orders a cycle's probes slowest first, so a long probe can't start near the end of the cycle and run it past its slot.
 * Each addon's expected time is its slowest recent probe, decayed every cycle; an addon never timed goes first.
 */
export class ProbeSchedule {
  private readonly expected = new Map<string, number>();

  order<T extends { key: string }>(endpoints: readonly T[]): T[] {
    const keys = new Set(endpoints.map((ep) => ep.key));
    for (const key of this.expected.keys()) if (!keys.has(key)) this.expected.delete(key);
    const expectedOf = (ep: T) => this.expected.get(ep.key) ?? Number.MAX_VALUE;
    return [...endpoints].sort((a, b) => expectedOf(b) - expectedOf(a));
  }

  record(key: string, durationMs: number): void {
    const previous = this.expected.get(key) ?? 0;
    this.expected.set(key, Math.max(durationMs, previous * DECAY));
  }
}

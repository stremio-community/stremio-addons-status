import { beforeAll, describe, expect, it } from "vitest";
import {
  recordCycle,
  recordListRefresh,
  recordProbe,
  recordPush,
  startMetricsServer,
} from "./metrics.js";

const PORT = 19465;

beforeAll(() => startMetricsServer(PORT));

async function scrape(): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${PORT}/metrics`);
  expect(res.status).toBe(200);
  return res.text();
}

function sample(metrics: string, series: string): number | undefined {
  const line = metrics.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.split(" ")[1]);
}

describe("startMetricsServer", () => {
  it("serves the process's default metrics", async () => {
    expect(await scrape()).toContain("nodejs_eventloop_lag_seconds");
  });

  it("answers 404 outside /metrics", async () => {
    expect((await fetch(`http://127.0.0.1:${PORT}/`)).status).toBe(404);
  });
});

describe("worker metrics", () => {
  it("dates the last cycle and list refresh from the worker's start until one completes", async () => {
    const metrics = await scrape();
    const now = Date.now() / 1000;
    for (const series of [
      "stremio_addons_status_cycle_last_completed_timestamp_seconds",
      "stremio_addons_status_list_last_refreshed_timestamp_seconds",
    ]) {
      expect(sample(metrics, series)).toBeGreaterThan(now - 60);
      expect(sample(metrics, series)).toBeLessThanOrEqual(now);
    }
  });

  it("counts probes by verdict and mode", async () => {
    recordProbe(true, "content", 1_500);
    recordProbe(false, "liveness-only", 40_000);
    const metrics = await scrape();
    expect(
      sample(
        metrics,
        'stremio_addons_status_probe_duration_seconds_count{verdict="up",mode="content"}',
      ),
    ).toBe(1);
    expect(
      sample(
        metrics,
        'stremio_addons_status_probe_duration_seconds_sum{verdict="down",mode="liveness-only"}',
      ),
    ).toBe(40);
  });

  it("counts pushes by outcome", async () => {
    recordPush(true);
    recordPush(false);
    recordPush(false);
    const metrics = await scrape();
    expect(sample(metrics, 'stremio_addons_status_gatus_pushes_total{outcome="ok"}')).toBe(1);
    expect(sample(metrics, 'stremio_addons_status_gatus_pushes_total{outcome="failed"}')).toBe(2);
  });

  it("records a completed cycle and list refresh", async () => {
    recordCycle(90_000, 3);
    recordListRefresh(1200);
    const metrics = await scrape();
    expect(sample(metrics, "stremio_addons_status_cycle_duration_seconds")).toBe(90);
    expect(sample(metrics, "stremio_addons_status_cycle_skipped_addons")).toBe(3);
    expect(sample(metrics, "stremio_addons_status_endpoints")).toBe(1200);
  });
});

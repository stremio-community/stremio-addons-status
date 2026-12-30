import { createServer } from "node:http";
import { collectDefaultMetrics, Counter, Gauge, Histogram, register } from "prom-client";
import { logger } from "./logger.js";
import { errMsg } from "./utils.js";
import type { ProbeMode } from "./types.js";

// Never label by addon: Gatus's own metrics already carry one series per endpoint key.

const probeDuration = new Histogram({
  name: "stremio_addons_status_probe_duration_seconds",
  help: "How long each addon's probe took, by verdict and mode; its count is the probes by outcome.",
  labelNames: ["verdict", "mode"],
  buckets: [1, 2.5, 5, 10, 20, 30, 60, 120, 300],
});

const pushes = new Counter({
  name: "stremio_addons_status_gatus_pushes_total",
  help: "Verdicts pushed to Gatus, by outcome: ok, or failed when Gatus answered an error or nothing.",
  labelNames: ["outcome"],
});

const workerStartedAt = Date.now() / 1000;

const cycleCompleted = new Gauge({
  name: "stremio_addons_status_cycle_last_completed_timestamp_seconds",
  help: "Unix time the last probe cycle completed, or the worker started if none has yet.",
});
cycleCompleted.set(workerStartedAt);

const cycleDuration = new Gauge({
  name: "stremio_addons_status_cycle_duration_seconds",
  help: "How long the last completed probe cycle took.",
});

const cycleSkipped = new Gauge({
  name: "stremio_addons_status_cycle_skipped_addons",
  help: "Addons the last completed cycle left out because their probe from an earlier cycle was still running.",
});

const listRefreshed = new Gauge({
  name: "stremio_addons_status_list_last_refreshed_timestamp_seconds",
  help: "Unix time the worker last fetched the addon list, or started if it hasn't yet.",
});
listRefreshed.set(workerStartedAt);

const endpointCount = new Gauge({
  name: "stremio_addons_status_endpoints",
  help: "Addons in the last fetched list, which each cycle probes.",
});

export function recordProbe(success: boolean, mode: ProbeMode, durationMs: number): void {
  probeDuration.observe({ verdict: success ? "up" : "down", mode }, durationMs / 1000);
}

export function recordPush(ok: boolean): void {
  pushes.inc({ outcome: ok ? "ok" : "failed" });
}

export function recordCycle(durationMs: number, skipped: number): void {
  cycleCompleted.setToCurrentTime();
  cycleDuration.set(durationMs / 1000);
  cycleSkipped.set(skipped);
}

export function recordListRefresh(endpoints: number): void {
  listRefreshed.setToCurrentTime();
  endpointCount.set(endpoints);
}

/** Serves Prometheus metrics at /metrics on `port`, apart from Gatus's public port. */
export function startMetricsServer(port: number): void {
  collectDefaultMetrics();
  const server = createServer(async (req, res) => {
    if (req.url !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await register.metrics();
      res.writeHead(200, { "Content-Type": register.contentType }).end(body);
    } catch (e) {
      logger.error({ err: errMsg(e) }, "failed to collect metrics");
      res.writeHead(500).end();
    }
  });
  server.on("error", (e) => logger.error({ err: errMsg(e), port }, "metrics server failed"));
  server.listen(port);
}

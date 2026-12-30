import { config } from "./config.js";
import { fetchAllAddons } from "./api.js";
import { buildEndpoints, writeConfig, pushResult, type EndpointDescriptor } from "./gatus.js";
import { probe } from "./probe.js";
import { resetCycle } from "./idsources.js";
import { ProbeSchedule } from "./schedule.js";
import { ProbeRounds, everySlot } from "./rounds.js";
import { errMsg, sleep } from "./utils.js";
import { logger } from "./logger.js";
import {
  recordCycle,
  recordListRefresh,
  recordProbe,
  recordPush,
  startMetricsServer,
} from "./metrics.js";
import type { ProbeResult } from "./types.js";

let endpoints: EndpointDescriptor[] = [];
const schedule = new ProbeSchedule();
const rounds = new ProbeRounds<EndpointDescriptor>(config.concurrency);

async function refreshList(): Promise<void> {
  const addons = await fetchAllAddons();
  endpoints = buildEndpoints(addons);
  const wrote = await writeConfig(endpoints);
  recordListRefresh(endpoints.length);
  logger.info(
    { addons: addons.length, endpoints: endpoints.length },
    wrote ? "list refreshed; wrote endpoints config" : "list refreshed; endpoints unchanged",
  );
}

async function runCycle(): Promise<void> {
  if (endpoints.length === 0) return;
  resetCycle(); // rotate/refresh cached ID-source content each cycle
  const started = Date.now();
  let up = 0;
  let down = 0;
  let pushErrors = 0;

  const stillPending = await rounds.run(schedule.order(endpoints), async (ep) => {
    const log = logger.child({ addon: ep.addon.slug });
    const probeStarted = Date.now();
    let r: ProbeResult;
    try {
      r = await probe(ep.addon);
    } catch (e) {
      r = {
        success: false,
        durationMs: 0,
        message: `probe error: ${errMsg(e)}`,
        error: "probe",
        detail: {
          live: false,
          livenessError: `unreachable (probe error: ${errMsg(e)})`,
          manifestDetails: [],
          mode: "content",
          perResource: [],
        },
      };
    }
    const probeMs = Date.now() - probeStarted;
    schedule.record(ep.key, probeMs);
    recordProbe(r.success, r.detail.mode, probeMs);
    if (r.success) up++;
    else down++;

    // Per-addon verdict: the final UP/DOWN plus the resource breakdown behind it.
    log[r.success ? "info" : "warn"](
      {
        verdict: r.success ? "UP" : "DOWN",
        mode: r.detail.mode,
        durationMs: r.durationMs,
        error: r.error,
        streamCounts: r.detail.streamCounts,
        resources: r.detail.perResource.map((p) => `${p.resource}:${p.ok ? "ok" : "fail"}`),
        message: r.message,
      },
      `verdict ${r.success ? "UP" : "DOWN"} (${r.detail.mode})`,
    );

    try {
      const status = await pushResult(ep, r);
      recordPush(status < 400);
      if (status >= 400) {
        pushErrors++;
        log.error({ key: ep.key, status }, "push failed");
      } else {
        log.debug({ key: ep.key, status }, "pushed verdict to Gatus");
      }
    } catch (e) {
      recordPush(false);
      pushErrors++;
      log.error({ key: ep.key, err: errMsg(e) }, "push error");
    }
  });

  const durationMs = Date.now() - started;
  recordCycle(durationMs, stillPending.length);
  logger.info(
    {
      checked: up + down,
      up,
      down,
      pushErrors,
      stillPending: stillPending.map((ep) => ep.addon.slug),
      durationMs,
    },
    "cycle complete",
  );
}

function probeLoop(): Promise<never> {
  return everySlot(config.probeInterval, () =>
    runCycle().catch((e) => logger.error({ err: errMsg(e) }, "cycle error")),
  );
}

async function listLoop(): Promise<void> {
  for (;;) {
    await sleep(config.listRefresh);
    try {
      await refreshList();
    } catch (e) {
      logger.error({ err: errMsg(e) }, "list refresh error");
    }
  }
}

async function main(): Promise<void> {
  if (!config.pushToken) {
    logger.fatal("PUSH_TOKEN is required");
    process.exit(1);
  }
  logger.info(
    {
      proxy: config.proxyUrl || "none",
      concurrency: config.concurrency,
      probeInterval: config.probeInterval,
      listRefresh: config.listRefresh,
    },
    "starting worker",
  );
  if (config.metricsPort) startMetricsServer(config.metricsPort);

  // Retry initial list load until the API is reachable.
  for (;;) {
    try {
      await refreshList();
      break;
    } catch (e) {
      logger.error({ err: errMsg(e) }, "initial list refresh failed, retrying in 30s");
      await sleep(30_000);
    }
  }

  void listLoop();
  await probeLoop();
}

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

main().catch((e) => {
  logger.fatal({ err: errMsg(e) }, "fatal");
  process.exit(1);
});

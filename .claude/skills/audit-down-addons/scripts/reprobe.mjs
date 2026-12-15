// Re-probe addons with the production worker's own probe, from inside its pod, so the requests take the same WARP-then-direct routes as the checker.
// kubectl --context k8s-self-managed -n stremio-addons-status exec -i deploy/stremio-addons-status -c worker -- node --input-type=module - <uuid>... < reprobe.mjs
// Prints one JSON object per addon; the addon's base URL is replaced by `<base>` so a configured URL can't leak into what gets pasted.

process.env.LOG_LEVEL = "silent";
const dist = process.env.WORKER_DIST ?? "/repo/worker/dist";
const { fetchAllAddons } = await import(`${dist}/api.js`);
const { probe } = await import(`${dist}/probe.js`);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const wanted = new Set(process.argv.filter((a) => uuid.test(a)));
if (wanted.size === 0) throw new Error("pass at least one addon uuid");

const addons = (await fetchAllAddons()).filter((a) => wanted.has(a.uuid));
for (const missing of [...wanted].filter((u) => !addons.some((a) => a.uuid === u))) {
  console.log(JSON.stringify({ uuid: missing, error: "not listed on stremio-addons.net" }));
}

const scrub = (value, base) =>
  JSON.parse(
    JSON.stringify(value, (_, v) => (typeof v === "string" ? v.replaceAll(base, "<base>") : v)),
  );
const report = async (addon) => {
  const r = await probe(addon);
  console.log(
    JSON.stringify(
      scrub(
        {
          uuid: addon.uuid,
          name: addon.name,
          success: r.success,
          mode: r.detail.mode,
          message: r.message,
          livenessError: r.detail.livenessError,
          primary: r.detail.primary,
          configReason: r.detail.configReason,
          manifest: r.detail.manifestDetails,
          resources: r.detail.perResource,
        },
        addon.baseUrl,
      ),
    ),
  );
};

// A few at a time, like the worker, so a long batch finishes without flooding any one host.
const queue = [...addons];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let addon; (addon = queue.shift());) await report(addon);
  }),
);

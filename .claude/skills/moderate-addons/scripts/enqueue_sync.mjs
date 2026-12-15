// Enqueue the hub's own Discord sync for addons just archived or suspended by SQL, as the health page's bulk action does.
// kubectl --context k8s-self-managed -n stremio-addons-hub exec -i deploy/worker -- node --input-type=module - --moderator=<username> <uuid>... [--run] < enqueue_sync.mjs
// Without --run it only checks the state and prints the jobs it would queue.

import { Queue } from "bullmq";
import IORedis from "ioredis";
import postgres from "postgres";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuids = process.argv.filter((a) => uuidPattern.test(a));
const username = process.argv
  .find((a) => a.startsWith("--moderator="))
  ?.slice("--moderator=".length);
const run = process.argv.includes("--run");
if (uuids.length === 0 || !username)
  throw new Error("pass --moderator=<username> and at least one uuid");

const sql = postgres(process.env.POSTGRES_URL, { max: 1 });
const [mod] =
  await sql`select id, username, "discordUserId" from users where username = ${username} and role in ('mod', 'admin')`;
const rows = await sql`
  select a.id, a.uuid, a.slug, a.approved, a."archivedAt" is not null as archived, l.status, l.notes, l."userId", l.created_at > now() - interval '2 hours' as recent
  from addons a
  join lateral (select status, notes, "userId", created_at from addon_moderation_logs l where l."addonId" = a.id order by l.id desc limit 1) l on true
  where a.uuid in ${sql(uuids)}
  order by a.id`;
await sql.end();
if (!mod) throw new Error(`moderator ${username} not found, or not a mod or admin`);
if (rows.length !== uuids.length) throw new Error(`found ${rows.length} of ${uuids.length} addons`);

const jobs = new Map();
for (const r of rows) {
  if (r.userId !== mod.id || !r.recent)
    throw new Error(
      `${r.slug}: its latest log isn't this run's (by ${r.userId}, recent ${r.recent})`,
    );
  const action = r.archived
    ? "archived"
    : r.status === "suspended" && !r.approved
      ? "suspended"
      : undefined;
  if (!action) {
    console.log(`skip ${r.slug}: unarchived, and no job syncs an unarchive`);
    continue;
  }
  const key = JSON.stringify([action, r.notes]);
  if (!jobs.has(key)) jobs.set(key, { action, notes: r.notes, addonIds: [] });
  jobs.get(key).addonIds.push(r.id);
}

const connection = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue("mainQueue", {
  connection,
  defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 },
});
const moderator = {
  userId: mod.id,
  username: mod.username,
  discordUserId: mod.discordUserId ?? undefined,
};

if (!run) {
  for (const j of jobs.values())
    console.log("would queue", j.action, j.addonIds.length, JSON.stringify(j.notes));
  console.log(
    "queue",
    JSON.stringify(await queue.getJobCounts("active", "waiting", "delayed", "failed")),
  );
} else {
  for (const j of jobs.values()) {
    const job = await queue.add("syncBulkModerationToDiscordJob", { ...j, moderator });
    console.log("queued", job.id, j.action, j.addonIds.length);
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const state = await job.getState();
      if (state === "completed" || state === "failed") {
        const done = await queue.getJob(job.id);
        console.log(state, JSON.stringify(done.returnvalue), done.failedReason ?? "");
        break;
      }
    }
  }
}
await queue.close();
connection.disconnect();

---
name: moderate-addons
description: Archive, suspend or unarchive addons on stremio-addons.net through the hub database, mirroring the hub app's writes, guards and Discord sync, after a backup and the maintainer's approval of the exact list. Use when asked to archive, suspend or unarchive listed addons, or when audit-down-addons or resolve-audit hands over a moderation list.
---

# Moderate addons

The hub has no API for moderation, so this writes its database the way its own code does, then has its worker sync Discord.
Paths below are relative to this skill's directory; the notes, the guard and cluster access are in [`../audit-down-addons/reference.md`](../audit-down-addons/reference.md).

## 1. The list

Resolve every entry to (uuid, slug, action, note, evidence line): `archive`, `suspend` or `unarchive`, with the note from the reference's moderation-notes table for its case, else a custom note.
The moderator defaults to `gh api user -q .login`, and must be a hub user whose role is mod or admin.
Check the cluster before going on: `kubectl --context k8s-self-managed get ns postgres stremio-addons-hub` lists both namespaces, or you stop and say so. Every later `kubectl` call names that same context.

## 2. Approval

Ask once, showing:

- a table of addon (with listing link), action, note (marked **custom** when it isn't from the table) and evidence;
- the moderator;
- the cluster actions: one run of the `dumps` CronJob, which dumps `stremio_addons_hub` to R2; one `psql` transaction on that database (a dry run first); and `kubectl exec` into the hub worker to queue its Discord sync.

Wait for an explicit yes. Any change after it (an entry, a note, an action) goes back to the maintainer before running.

## 3. Check the hub still writes what the SQL writes

In the hub repo (`../stremio-addons-hub`, `git fetch` first), read on origin/main `setAddonArchived` (`src/server/services/addon-archive.ts`), `moderateAddon` (`src/server/services/addon-moderation.ts`) and `bulkModerateAddons` (`src/server/services/addon-bulk-moderation.ts`).
Compare them with `scripts/moderation_sql.py`: the `addons` columns set, the `addon_moderation_logs` columns and values, and the skip rules (already archived, public instances, not visible).
On any difference, stop and report it; the script needs updating first.

## 4. Guard

Rerun the guard from the reference on every archive and suspend entry. An entry that now fails it leaves the list, and the maintainer hears why before anything runs.

## 5. Back up

Run the cluster's daily `dumps` CronJob once, which dumps `stremio_addons_hub` among others with `pg_dump` and uploads it to R2:

```sh
job=dumps-before-moderation-$(date +%s)
kubectl --context k8s-self-managed -n postgres create job --from=cronjob/dumps "$job"
until state=$(kubectl --context k8s-self-managed -n postgres get job "$job" -o jsonpath='{.status.succeeded}{.status.failed}') && [ -n "$state" ]; do sleep 10; done
kubectl --context k8s-self-managed -n postgres get job "$job"   # COMPLETIONS 1/1, or it failed
kubectl --context k8s-self-managed -n postgres logs "job/$job" --all-containers | grep stremio_addons_hub
```

When the Job fails, leave it for its logs and stop: nothing is written without a dump.
Done when the logs name the R2 key of this run's `stremio_addons_hub` dump; give that key in the report, and delete the Job with `kubectl --context k8s-self-managed -n postgres delete job "$job"`.

## 6. Write

1. Find the Postgres primary: `kubectl --context k8s-self-managed -n postgres get pods -l cnpg.io/instanceRole=primary -o name`.
2. Write the approved list to `list.json` in a fresh `/tmp` directory: `[{"uuid", "action", "note"}]`.
3. `python3 scripts/moderation_sql.py list.json --moderator <username> --dry-run | kubectl --context k8s-self-managed -n postgres exec -i <primary> -c postgres -- psql -d stremio_addons_hub`. It ends in ROLLBACK; read its closing table: every entry with the expected archived and approved state, status and notes.
4. The same with `--commit`.

A guard failure aborts the whole transaction and names the addons; report it rather than editing the list yourself.

## 7. Sync Discord

`kubectl --context k8s-self-managed -n stremio-addons-hub exec -i deploy/worker -- node --input-type=module - --moderator=<username> <uuid>... < scripts/enqueue_sync.mjs` checks the state and prints the jobs it would queue; rerun with `--run` to queue them, one per action and note, and wait for each.
Then read `kubectl --context k8s-self-managed -n stremio-addons-hub logs deploy/worker --since=15m` for Discord errors and retries.
This edits each addon's mod-channel message and archives and locks its forum thread, as the app does.

## 8. Report

Say what changed per addon, then the side effects this route can't reach:

- an unarchive has no sync job: its Discord mod message and forum thread still say archived, for a moderator to fix in the hub;
- the public API keeps serving the old state for up to a day (its `Cache-Control`);
- Gatus drops an archived addon's history at the worker's next hourly list refresh, and an unarchive doesn't bring it back.

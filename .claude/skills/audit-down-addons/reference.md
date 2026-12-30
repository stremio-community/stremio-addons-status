# Down-addon audits: shared reference

Read by `audit-down-addons`, `resolve-audit` and `moderate-addons`.
An **audit** is one open GitHub issue labelled `audit`, titled `Down addons audit, <first run date>`, with one sub-issue per addon (or per shared cause) still to investigate.

## Verdicts

Each rule reads the status database through `scripts/history.py` (next to this file) and a fresh re-probe through `scripts/reprobe.mjs`.

- **Dead**: the latest Gatus event is UNHEALTHY and at least 7 days old (no HEALTHY since), the latest result still fails, and a fresh re-probe fails too. No exceptions, also not for near-zero all-time uptime.
  A dead addon that passes the guard is proposed for archiving.
- **Flapper**: below 50% uptime over the last 30 days, yet never 7 days down in a row. It gets a sub-issue, since a flapper may be a flaky check of ours; once its outages are confirmed real it is proposed for suspension.
  From 50% up, a confirmed real flapper is closed as "on and off; not our checker".
- **Repeat**: an addon back with real outages after an earlier issue closed it as a real outage (a flapper, a correct DOWN) is proposed for suspension, whatever its uptime: coming back is the evidence. Dead still means archiving.
- **Fine again**: only the latest check failed. Listed, no sub-issue.
- **Checker suspect**: the failing condition or its detail rows match a known false-alarm shape: HTTP 429 or `Retry-After`, a setup or subscription notice in any language, a catalog addon with empty streams, an answer that differs by region, a cycle overrun.

## Earlier issues

An addon's **earlier issues** are the issues and PRs that `scripts/audit_issue.py past <uuid>:<slug>:<host>` lists: those whose title or body names its uuid, its listing link or its manifest host (from `manifestUrl`, without port).
A hit found by the addon's name alone, such as from `gh search issues` or `gh pr list`, is a lead: another listing can share the name, as Israel TV did in #168, so it joins the `Earlier:` line or the guard only once `past` lists it too.

## Guard

The guard keeps a working addon out of any archive or suspend list; Pinoy Movies was archived by mistake in #89 because it skipped this.
Run it when proposing a list and again right before moderating.
An addon fails the guard, and goes to a sub-issue instead, when any of these hold:

- It has an earlier issue, or `worker/src/overrides.ts` holds its uuid: someone already decided something about it.
- Its catalogs or meta work and only its streams are empty.
- It has never passed a check since the worker's history began (`all_ok` is 0 in `history.py`): that pattern is likelier a checker regression than an outage.

## Privacy

Everything posted to GitHub is public.

- Post only paths relative to an addon's base URL, never a configured base URL, config, token or API key; detail rows name only a subtitle file's host.
- Leave out the home IP, a personal install URL or username, and any `@` mention.
- Paraphrase a developer's private messages and leave them unnamed.
- Discard a private manifest link minted while testing.

## Data sources

- Gatus snapshot of every endpoint with its last 20 results: `https://status.stremio-addons.net/api/v1/endpoints/statuses?page=1&pageSize=20`. The endpoint key is the addon uuid.
- One addon's results with condition and detail rows: `https://status.stremio-addons.net/api/v1/endpoints/<uuid>/statuses?page=1&pageSize=50`.
- Listings: `https://stremio-addons.net/api/v0/addons?sort_by=createdAt&order=asc&limit=100`, paged by `pagination.nextCursor`, instances nested under their base addon; gives `slug`, `manifestUrl`, `manifest` and `categories`.
  The listing link is `https://stremio-addons.net/addons/<slug>`, the status link `https://status.stremio-addons.net/endpoints/<uuid>`.
- Worker logs: `kubectl --context k8s-self-managed -n stremio-addons-status logs deploy/stremio-addons-status -c worker --since=24h`; each round ends in a `cycle complete` line with `durationMs`, against a 5-minute slot.
- Cluster access: every `kubectl` call names its context, `--context k8s-self-managed`, because the current context may point at another cluster. A maintainer whose context has another name uses that name, and sets `STATUS_KUBE_CONTEXT` to it for the scripts.
  Reaching the cluster needs the network described in `CLAUDE.local.md`. The Postgres primary is the pod labelled `cnpg.io/instanceRole=primary`.

Keep shell commands plain: an addon name can hold `|`, so read script output as JSON, never by splitting on a separator.

## Sub-issue layout

Title `<Addon name>: <short suspected cause>`, label `bug` for a checker suspect or needs-setup, `question` otherwise.

```markdown
Part of #<audit>. Seen on <date>.

[listing](https://stremio-addons.net/addons/<slug>) · [status](https://status.stremio-addons.net/endpoints/<uuid>)

## Problem

<one or two sentences>

## Evidence

- DOWN since <UTC timestamp>; <ok>/<total> checks passed in the last 7 days, <pct>% over 30 days (read <date>).
- <the failing condition and its detail rows>
- <the re-probe>

## Next steps

- [ ] <suggestions for the investigator, not requirements>

## Done when

<the addon's state that closes this issue>
```

A sub-issue for an addon with closed earlier issues starts its Evidence with `Earlier: #<n> (<its ending>), #<m> (...).`, oldest first, from this audit or any earlier one, so its investigator starts from those verdicts.

## Closing comments

Lead with the outcome in one line, then dated evidence bullets (Gatus events, 7- and 30-day uptime, the last checks' conditions, live results per route, whether the listing moved), then a one-line conclusion.
Close with `--reason completed`, whatever the outcome.

## Moderation notes

Owner-visible notes per case, used by `moderate-addons`:

| Case                               | Action    | Note                                                                                                                                                                                                  |
| ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dead, manifest unreachable         | archive   | `Your addon has been unreachable for an extended period.` (hub template `unreachable-long-time`)                                                                                                      |
| Dead, manifest reachable           | archive   | `Your addon has not returned working content for an extended period, even though its manifest is reachable.`                                                                                          |
| Flapper                            | suspend   | `Your addon has been going up and down frequently, which breaks the user experience. Please look into its stability and let us know on Discord once it's resolved.` (`unstable-intermittent-outages`) |
| Manifest unreachable, not yet dead | suspend   | `Your /manifest.json is not reachable. Please make the manifest available so Stremio can load your addon.` (`unreachable-manifest`)                                                                   |
| Archived by mistake                | unarchive | `Unarchived`, then the reason                                                                                                                                                                         |

Any other note is a **custom** note and is marked as such in the approval list.

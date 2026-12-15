---
name: audit-down-addons
description: Triage the addons the status page shows as DOWN into the open audit issue (or a new one), one sub-issue per addon to investigate, and propose the dead ones for archiving.
disable-model-invocation: true
---

# Audit down addons

Triage every addon the status page shows as DOWN, and record the result in the audit issue so `resolve-audit` can work through it.
This is **triage**: gather evidence and a one-line suspected cause per addon, and leave root-causing, residential probing and fixes to `resolve-audit`'s sub-agents.

Read [`reference.md`](reference.md) first: it defines dead, flapper, fine again, checker suspect, the guard, the privacy rules and the sub-issue layout this skill writes.
Paths below are relative to this skill's directory.
Keep working files in a fresh directory under `/tmp`; every script here can be rerun, and GitHub is the state.

## 1. Preflight

- `kubectl --context k8s-self-managed get ns stremio-addons-status postgres` lists both namespaces, and `gh auth status` is logged in. A timeout means the cluster network from `CLAUDE.local.md` is down: stop and say so.
- `python3 scripts/audit_issue.py find` gives the open audit, if any; then `scripts/audit_issue.py listed <audit>` gives its open sub-issues by uuid and the listing slugs in its body.

Done when both commands answer and you know whether this run creates the audit or appends to it.

## 2. Checker health

Before judging any addon, judge the checker:

- Read the worker logs' `cycle complete` lines for the last 24 hours. A round whose `durationMs` exceeds the 5-minute slot finishes beside the next round instead of skipping it; one whose `stillPending` names an addon, whose probe outlasted a whole slot, is a checker finding.
- Take the DOWN set from the Gatus snapshot. When at least 20% of it fails with the same condition (numbers aside) and those addons all went UNHEALTHY within the same 6 hours, the cause is likelier WARP or the worker than the addons.

On a mass failure, file only a sub-issue under "The checker itself" with that evidence, report it in chat, and stop: archive nothing this run.
Done when the cycle durations and the shared-condition count are both read.

## 3. Candidates

From the Gatus snapshot, every endpoint whose latest result fails, joined on uuid with the stremio-addons.net listings. Then set aside:

- addons with an open sub-issue in the open audit, or still waiting in its "Proposed to archive" (step 1); an addon whose sub-issue there is closed is a candidate again;
- **fine again**: only the latest of the last 20 results failed;
- addons an open issue outside the audit or an open PR already covers (`scripts/audit_issue.py past <uuid>:<slug>...`, and `gh pr list --state open` by name); list them with that issue or PR, no sub-issue.

Done when every DOWN addon is either a candidate or set aside with its reason.

## 4. Evidence

For all candidates at once:

- History: `python3 scripts/history.py <uuid>...`.
- Re-probe from production: `kubectl --context k8s-self-managed -n stremio-addons-status exec -i deploy/stremio-addons-status -c worker -- node --input-type=module - <uuid>... < scripts/reprobe.mjs`. It runs the worker's own probe over the same WARP and direct routes; read its JSON lines.
- The failing condition and detail rows from the Gatus per-addon API, for any candidate whose re-probe reads differently from its stored results.
- Earlier issues and PRs for every candidate, and how each ended: `scripts/audit_issue.py past <uuid>:<slug>...`. They feed the `Earlier:` line and the repeat rule.
- The guard from `reference.md` for every candidate that looks dead.

Done when every candidate has its history, a re-probe line and, if dead-looking, a guard result.

## 5. Sort

Put each candidate in exactly one group, first match wins:

1. **Proposed to archive**: dead and passes the guard. No sub-issue.
2. **Checker suspects**: a checker-suspect shape, or the re-probe now passes.
3. **Needs setup**: the addon answers only setup or subscription notices the checker didn't recognise.
4. **Recent or on-and-off**: DOWN under 7 days, flappers, and dead addons that failed the guard.
5. **Unclear**: everything else.

Addons sharing one suspected cause (the same condition shape, the same host, the same notice) form a **shared cause**.
Done when every candidate sits in one group and each shared cause names its members.

## 6. Write the audit

1. Without an open audit, create it: `scripts/audit_issue.py create --title "Down addons audit, <date>" --body-file <placeholder>`.
2. Create each sub-issue with `scripts/audit_issue.py sub <audit> --key <uuid> --title ... --label ... --body-file ...` in the `reference.md` layout; for a checker issue, `--key` is its title. Several addons with one shared cause and no per-addon difference may share one sub-issue.
3. Rewrite the audit body with `scripts/audit_issue.py set-body`, keeping every earlier run section byte-identical:

```markdown
Addons the status page showed as DOWN, sorted into what is really down and what our checker gets wrong.
Each sub-issue can be investigated on its own; `resolve-audit` works through them.

**Running total:** <addons> addons, <sub-issues> sub-issues, <n> proposed for archiving.

## Likely shared causes

- **<cause>:** #a, #b

## Run <date>

On <date> the status page showed <down> of <total> addons as DOWN.

| Group                                                          | Addons  | Sub-issues |
| -------------------------------------------------------------- | ------- | ---------- |
| ... one row per group below, "The checker itself" included ... |
| **Total**                                                      | **<n>** | **<n>**    |

### Checker suspects

- [ ] #n

### Needs setup

### Recent or on-and-off

### Unclear

### The checker itself

### Proposed to archive

<details><summary>Unreachable (<n>)</summary> <listing links, DOWN since> </details>
<details><summary>Reachable, but no working content (<n>)</summary> ... </details>

### Fine again

### Covered by an open PR
```

Omit empty groups. `resolve-audit` reads "Likely shared causes" to group its work, so keep that exact line format, merged across runs: a new member of an existing cause joins its line.
Count the table from the issue numbers and addons you actually wrote, not from memory.
Done when every candidate appears in the body exactly once and every new sub-issue's uuid is in `scripts/audit_issue.py listed <audit>`.

## 7. Report and propose

In chat, give the run's Result table and the audit link.
Then give the archive proposal as a list of (addon, listing link, archive, note key from `reference.md`, DOWN since), and ask whether to archive them.
On approval, hand that exact list to the `moderate-addons` skill; without it, the list stays in the audit for `resolve-audit` to finish.

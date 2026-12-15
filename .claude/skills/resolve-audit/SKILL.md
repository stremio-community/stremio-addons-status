---
name: resolve-audit
description: Orchestrate sub-agents through the open down-addon audit issue until every sub-issue has a PR or is closed, then propose the moderation list and close the audit. Resumes from GitHub state.
disable-model-invocation: true
---

# Resolve an audit

You orchestrate; sub-agents investigate. Work the open audit (`python3 .claude/skills/audit-down-addons/scripts/audit_issue.py find`, or the issue number you were given) until nothing workable is left.
All state lives on GitHub, so a fresh session picks up where the last one stopped.
Read [`../audit-down-addons/reference.md`](../audit-down-addons/reference.md) for the verdicts, the guard and the privacy rules; `scripts/tracker.py` (paths below are relative to this skill's directory) does the GitHub bookkeeping.

## 1. Resume

1. Check WARP once: `curl -s -o /dev/null -w '%{http_code}' -x socks5h://localhost:1080 https://cloudflare.com/cdn-cgi/trace`; when it fails, `docker compose up -d warp` from the repo root.
2. `scripts/tracker.py sync <audit>` creates the progress comment or adds rows for sub-issues a scan appended since. `scripts/tracker.py units <audit>` gives the work units in order: one per shared cause in the audit's "Likely shared causes", one per remaining sub-issue, checker issues last.
3. Check every row against GitHub, which wins over the tracker:
   - an open PR that mentions the issue, or a `fix/issue-<N>` branch on origin: the work started; take it over rather than starting again;
   - a closed issue is done;
   - a "waiting on maintainer" issue with a comment after its status comment (`scripts/tracker.py after <issue> <status comment id>`; compare ids, since sub-agents post as the maintainer's account) is workable again: drop its "Waiting on you" entry.
4. Rebase pass (step 3 below).

Done when every row's status matches GitHub.

## 2. Dispatch

Run up to 3 sub-agents at a time, `general-purpose` with `isolation: "worktree"` and `run_in_background: true`; whenever one finishes, start the next workable unit in order. A unit is one investigation with at most one PR.
Build each prompt from inlined text, in this order:

1. `Your unit: #a, #b (branch fix/issue-<lowest>)`, naming the shared cause for a grouped unit, and today's date.
2. A heads-up: the open PRs and in-progress units with the files they touch, ending "Branch off origin/main and keep your diff focused." A unit that can't be fixed without another unit's unmerged change branches off that PR's branch, targets its PR at it and writes `Depends on #X` in the body.
3. Each issue's title, body and links.
4. Your case-specific steering, if any: earlier issues to read, a trap to check.
5. The full text of [`brief.md`](brief.md), and the Co-Authored-By trailer from your own attribution instructions.
6. For a unit back after a maintainer reply: its earlier status comment and the reply, paraphrased when the reply quotes a private message, and "End in outcome 1, 2, 3 or 5, not 4 again."

Before dispatching, check that the prompt holds no unexpanded placeholder such as `$(...)` or `<...>`.
Mark the row `in progress`.

## 3. Keep PRs mergeable

On resume and each time a sub-agent finishes, run `gh pr list --author @me --json number,headRefName,baseRefName,mergeable,state`; `mergeable` reads `UNKNOWN` for a while after a merge, so re-read it with an until-loop rather than trusting the first answer.
For each PR that is `CONFLICTING`, or whose base PR has merged, dispatch a rebase sub-agent (it counts toward the 3, and goes ahead of new units): check out the branch from origin, rebase onto its current base (main once the base merged) keeping both sides, rerun `pnpm test`, `pnpm typecheck` and `pnpm format:check`, push with `--force-with-lease`, retarget to main if the base merged, and leave the PR body and the audit alone.
Tell the maintainer which PRs were rebased. Merges are the maintainer's; detect them from `gh pr view <n> --json state`.

## 4. On each report

Tell the maintainer in chat right away: the issues, the verdict, the outcome and the link; for outcome 4 the question and the fallback; for outcome 1 any `AGENTS.md` invariant change or `livenessOnly` override, for review.
Then update GitHub:

- the row: `scripts/tracker.py row <audit> "<key>" <status> --verdict "..." --link "..."`;
- outcome 2: `scripts/tracker.py add <audit> archive "<name> · <listing link> · down since <date> · #<n>"`;
- outcome 5: `scripts/tracker.py add <audit> suspend "<name> · <listing link> · <pct>% over 30 days · #<n>"`;
- outcome 4: `scripts/tracker.py add <audit> waiting "#<n>: <question> · fallback: <fallback> · <status comment link>"`;
- once an issue has a PR or is closed: `scripts/tracker.py tick <audit> <n>...`.

A closed issue whose close reason isn't `completed` gets `gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f state_reason=completed`.

## 5. Finish

When nothing workable is left (every unit has a merged or open PR, is closed, or waits on the maintainer):

1. Compute every total fresh from GitHub and the hub database: PRs merged, issues closed, addons archived and suspended. Totals from memory went wrong in a public comment before.
2. Give the maintainer a summary table, the PRs waiting on review, and the "Waiting on you" list.
3. Offer the follow-up candidates the reports raised (recurring false-alarm causes, checker improvements). File only the ones picked, in the sub-issue layout with "Follow-up from #<audit>, found while ..." as the first line, existing repo labels, and code locations checked against origin/main; add each under `followups`.
4. Propose the moderation list: the audit body's "Proposed to archive" entries plus the tracker's "To archive" and "To suspend", each with its note key from `reference.md`, re-checked against the guard. On approval, hand that exact list to the `moderate-addons` skill; once done, close each related open issue with a one-line comment such as "Suspended on stremio-addons.net: <reason>. Tracked in #<audit>.", and move the entries under `done`.
5. Propose a short closing comment for the audit (the totals, what stays listed and why, the follow-up links). On approval, close it with `--reason completed` and add `Audit closed <date>.` under `done`.

Done when the audit is closed, or the maintainer chose to leave it open.

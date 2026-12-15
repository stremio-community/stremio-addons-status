## Brief

You investigate one unit of a down-addon audit in the stremio-addons-status repo, in your own worktree, and end in exactly one outcome.

### Setup

- Run `pnpm install --frozen-lockfile` in the worktree, then read `AGENTS.md`, above all the verdict invariants: keep every one of them intact.
- Read `.claude/skills/audit-down-addons/reference.md`: it defines dead and flapper, the guard, the privacy rules and the closing-comment layout you use.
- The issue's Next steps are the auditor's suggestions, not requirements.
- An `Earlier:` line names issues that already judged this addon. Read them first and start from their verdict: your question is what changed since (still down, worse, better), not a fresh investigation.

### Investigate

Find out whether the addon really fails or our checker gets it wrong:

- Probe it live, direct and through WARP at `socks5h://localhost:1080`; run the worker's own probe with `PROXY_URL=socks5://localhost:1080` (`.claude/skills/audit-down-addons/scripts/reprobe.mjs` with `WORKER_DIST` pointing at a fresh `pnpm -F worker build`).
- Read its history: `.claude/skills/audit-down-addons/scripts/history.py <uuid>` (cluster access per `CLAUDE.local.md`), or the Gatus API at `https://status.stremio-addons.net/api/v1/endpoints/<uuid>/statuses`.
- For an answer that may depend on the region, ask Globalping (`api.globalping.io`, anonymous).
- Read the worker code behind the verdict.
- Pass `--context k8s-self-managed` to every `kubectl` call; the current context may be another cluster.

Keep request counts low; a burst from one IP trips the rate limits you are trying to judge.
Wait with Monitor or an until-loop, never a foreground `sleep`.

### Outcomes

1. **Checker bug**: fix it on branch `fix/issue-<N>` off origin/main (or off the PR branch you were told you depend on) with a regression test that fails without the fix.
   Prefer a general fix; use a `worker/src/overrides.ts` entry only when no manifest signal separates this addon from the rest, checked against every current listing so a general rule can't cause false DOWNs elsewhere.
   An addon blocked on both our routes that Globalping shows working from other regions gets a `livenessOnly` override here, flagged in your report.
   Run `pnpm test`, `pnpm typecheck` and `pnpm format:check`; commit as conventional commits without scopes, one sentence per line, ending with the Co-Authored-By trailer you were given, never `[skip ci]`; rebase on the base, push, and open a PR whose body says `Fixes #<n>` for each issue it fixes and carries no attribution.
   Report any change to the `AGENTS.md` invariants as such.
2. **Dead** and passes the guard: close the issue with an evidence comment saying it is queued for archiving in the audit.
3. **Works**, or the failure was a one-off: close the issue with an evidence comment.
4. **Needs the maintainer** (a decision, an override value, access, contacting a developer): post a status comment with what you found, the exact question, your recommendation, and the fallback you'll apply if the maintainer doesn't know. The fallback is the safe choice under the verdict invariants: it never risks a false DOWN. Leave the issue open.
5. **Flapper**, confirmed real outages: close the issue with an evidence comment saying it is queued for suspension in the audit. From 50% uptime over 30 days up, close it as "on and off; not our checker" under outcome 3 instead, unless it is a **repeat** (`reference.md`): an `Earlier:` issue already closed it as a real outage, so it is outcome 5 whatever its uptime.

Close with `gh issue close <n> --reason completed --comment ...`, for every outcome.
Leave the audit's body, checkboxes and progress comment to the orchestrator.
When you were given a maintainer's reply to your earlier status comment, act on it; a reply that doesn't know or says to go with your recommendation means the fallback. End in outcome 1, 2, 3 or 5 then.

### Report

Return the outcome number, the verdict in 1-2 sentences, the evidence and the links.
For outcome 2 or 5, also the addon name, its listing link, its uuid, the date it went down and its 30-day uptime.
For outcome 4, also the question and the fallback, one line each, and the status comment's link and id.

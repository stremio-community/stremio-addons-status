#!/usr/bin/env python3
"""The audit's progress comment, its work units and its checkboxes. GitHub is the only state.

  tracker.py units A                       JSON work units of audit A, in work order, with each issue's state
  tracker.py show A                        the progress comment's id and body, or nothing
  tracker.py sync A                        create the progress comment, or add rows for units it lacks
  tracker.py row A "#90 #127" STATUS [--verdict V] [--link L]
                                           set one row; STATUS: todo, in progress, PR open, waiting on maintainer, closed
  tracker.py add A SECTION LINE            append a bullet to a section: waiting, archive, suspend, followups, done
  tracker.py drop A SECTION TEXT           remove the bullets of a section that contain TEXT
  tracker.py tick A N...                   tick #N's checkbox in A's body, changing only the marker
  tracker.py after ISSUE COMMENT_ID        JSON: the issue's comments posted after that comment
"""

import argparse
import json
import re
import subprocess
import sys
import tempfile

MARKER = "<!-- orchestrator-progress -->"
STATUSES = ["todo", "in progress", "PR open", "waiting on maintainer", "closed"]
SECTIONS = {
    "waiting": "Waiting on you",
    "archive": "To archive",
    "suspend": "To suspend",
    "followups": "Follow-ups",
    "done": "Done",
}
CHECKER = "The checker itself"


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], capture_output=True, text=True, check=True).stdout


def repo() -> str:
    return gh("repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner").strip()


def patch(path: str, body: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".md") as f:
        f.write(body)
        f.flush()
        gh("api", "-X", "PATCH", path, "-F", f"body=@{f.name}")


def units(r: str, audit: int) -> list[dict]:
    body = json.loads(gh("api", f"repos/{r}/issues/{audit}"))["body"] or ""
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{r}/issues/{audit}/sub_issues?per_page=100"))
    state = {i["number"]: i["state"] for page in pages for i in page}

    order, checker, heading, in_causes, groups = [], set(), "", False, []
    for line in body.splitlines():
        if line.startswith("#"):
            heading = line.lstrip("#").strip()
            in_causes = heading == "Likely shared causes"
            continue
        if in_causes and line.startswith("- **"):
            groups.append([int(n) for n in re.findall(r"#(\d+)", line.split(":**", 1)[-1])])
        elif m := re.match(r"- \[[ x]\] #(\d+)", line):
            n = int(m[1])
            order.append(n)
            if heading == CHECKER:
                checker.add(n)
    order += sorted(n for n in state if n not in order)

    seen, out = set(), []
    for n in order:
        if n in seen or n not in state:
            continue
        members = next((g for g in groups if n in g), [n])
        members = [m for m in dict.fromkeys(members) if m in state and m not in seen]
        seen.update(members)
        out.append({
            "issues": members,
            "key": " ".join(f"#{m}" for m in members),
            "state": {m: state[m] for m in members},
            "checker": any(m in checker for m in members),
        })
    return [u for u in out if not u["checker"]] + [u for u in out if u["checker"]]


def find_comment(r: str, audit: int) -> dict | None:
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{r}/issues/{audit}/comments?per_page=100"))
    return next((c for page in pages for c in page if (c["body"] or "").startswith(MARKER)), None)


def render(rows: list[list[str]], sections: dict[str, list[str]]) -> str:
    out = [MARKER, "## Progress", "", "| Issues | Status | Verdict | Link |", "|---|---|---|---|"]
    out += [f"| {' | '.join(row)} |" for row in rows]
    titles = list(SECTIONS.values()) + [t for t in sections if t not in SECTIONS.values()]
    for title in titles:
        out += ["", f"### {title}"] + sections.get(title, [])
    return "\n".join(out) + "\n"


def parse(body: str) -> tuple[list[list[str]], dict[str, list[str]]]:
    rows, sections, current = [], {}, None
    for line in body.splitlines():
        if line.startswith("### "):
            current = line[4:].strip()
            sections[current] = []
        elif current is None and line.startswith("| #"):
            rows.append([c.strip() for c in line.strip().strip("|").split(" | ")])
        elif current and line.strip():
            sections[current].append(line)
    return rows, sections


def save(r: str, comment: dict, rows, sections) -> None:
    patch(f"repos/{r}/issues/comments/{comment['id']}", render(rows, sections))


def require(r: str, audit: int) -> dict:
    c = find_comment(r, audit)
    if not c:
        sys.exit("no progress comment yet; run `tracker.py sync` first")
    return c


def main() -> None:
    p = argparse.ArgumentParser()
    sp = p.add_subparsers(dest="cmd", required=True)
    for name in ("units", "show", "sync"):
        sp.add_parser(name).add_argument("audit", type=int)
    row = sp.add_parser("row")
    row.add_argument("audit", type=int)
    row.add_argument("key")
    row.add_argument("status", choices=STATUSES)
    row.add_argument("--verdict")
    row.add_argument("--link")
    for name in ("add", "drop"):
        s = sp.add_parser(name)
        s.add_argument("audit", type=int)
        s.add_argument("section", choices=SECTIONS)
        s.add_argument("text")
    tick = sp.add_parser("tick")
    tick.add_argument("audit", type=int)
    tick.add_argument("numbers", type=int, nargs="+")
    after = sp.add_parser("after")
    after.add_argument("issue", type=int)
    after.add_argument("comment_id", type=int)
    a = p.parse_args()
    r = repo()

    if a.cmd == "units":
        print(json.dumps(units(r, a.audit), indent=1))
    elif a.cmd == "show":
        if c := find_comment(r, a.audit):
            print(c["id"])
            print(c["body"])
    elif a.cmd == "sync":
        c = find_comment(r, a.audit)
        rows, sections = parse(c["body"]) if c else ([], {})
        known = {row[0] for row in rows}
        rows += [[u["key"], "todo", "", ""] for u in units(r, a.audit) if u["key"] not in known]
        if c:
            save(r, c, rows, sections)
        else:
            gh("api", f"repos/{r}/issues/{a.audit}/comments", "-f", f"body={render(rows, sections)}")
    elif a.cmd == "row":
        c = require(r, a.audit)
        rows, sections = parse(c["body"])
        match = [row for row in rows if row[0] == a.key]
        if not match:
            sys.exit(f"no row {a.key!r}; rows: {[row[0] for row in rows]}")
        match[0][1] = a.status
        if a.verdict is not None:
            match[0][2] = a.verdict.replace("|", "/")
        if a.link is not None:
            match[0][3] = a.link
        save(r, c, rows, sections)
    elif a.cmd in ("add", "drop"):
        c = require(r, a.audit)
        rows, sections = parse(c["body"])
        title = SECTIONS[a.section]
        lines = sections.setdefault(title, [])
        if a.cmd == "add":
            lines.append(a.text if a.text.startswith("- ") else f"- {a.text}")
        else:
            sections[title] = [line for line in lines if a.text not in line]
        save(r, c, rows, sections)
    elif a.cmd == "tick":
        body = json.loads(gh("api", f"repos/{r}/issues/{a.audit}"))["body"]
        for n in a.numbers:
            body, count = re.subn(rf"^- \[ \] #{n}\b", f"- [x] #{n}", body, flags=re.M)
            if count == 0 and not re.search(rf"^- \[x\] #{n}\b", body, flags=re.M):
                sys.exit(f"no checkbox for #{n}")
        patch(f"repos/{r}/issues/{a.audit}", body)
    elif a.cmd == "after":
        pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{r}/issues/{a.issue}/comments?per_page=100"))
        print(json.dumps([
            {"id": c["id"], "created_at": c["created_at"], "body": c["body"]}
            for page in pages for c in page if c["id"] > a.comment_id
        ], indent=1))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""GitHub mechanics for the audit issue, with GitHub itself as the state so any step can be rerun.

  audit_issue.py find                                   open audit's number, or nothing
  audit_issue.py create --title T --body-file F         create the audit (label `audit`, created if missing); prints its number
  audit_issue.py listed N                               JSON: uuids and slugs already in audit N's body or its sub-issues
  audit_issue.py sub N --key K --title T --label L --body-file F
                                                        create a sub-issue of N and link it, or print the existing one holding K
                                                        (K: the addon's uuid, or for a checker issue its title)
  audit_issue.py set-body N --body-file F               replace issue N's body
"""

import argparse
import json
import re
import subprocess
import sys
import time

LABEL = "audit"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SLUG = re.compile(r"stremio-addons\.net/addons/([^)\s\]]+)")


def gh(*args: str) -> str:
    return subprocess.run(["gh", *args], capture_output=True, text=True, check=True).stdout


def repo() -> str:
    return gh("repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner").strip()


def find_open() -> int | None:
    found = json.loads(gh("issue", "list", "--label", LABEL, "--state", "open", "--json", "number"))
    if len(found) > 1:
        sys.exit(f"more than one open audit: {[i['number'] for i in found]}")
    return found[0]["number"] if found else None


def sub_issues(r: str, parent: int) -> list[dict]:
    pages = json.loads(gh("api", "--paginate", "--slurp", f"repos/{r}/issues/{parent}/sub_issues?per_page=100"))
    return [i for page in pages for i in page]


def body_of(r: str, number: int) -> str:
    return json.loads(gh("api", f"repos/{r}/issues/{number}"))["body"] or ""


def cmd_find(_: argparse.Namespace) -> None:
    n = find_open()
    if n:
        print(n)


def cmd_create(a: argparse.Namespace) -> None:
    if n := find_open():
        sys.exit(f"audit #{n} is already open; append to it instead")
    labels = json.loads(gh("label", "list", "--json", "name", "--limit", "200"))
    if LABEL not in {l["name"] for l in labels}:
        gh("label", "create", LABEL, "--description", "Down addons audit", "--color", "fbca04")
    url = gh("issue", "create", "--title", a.title, "--label", LABEL, "--body-file", a.body_file).strip()
    print(url.rsplit("/", 1)[1])


def cmd_listed(a: argparse.Namespace) -> None:
    r = repo()
    texts = [body_of(r, a.parent)] + [s["body"] or "" for s in sub_issues(r, a.parent)]
    print(json.dumps({
        "uuids": sorted({u for t in texts for u in UUID.findall(t)}),
        "slugs": sorted({s for t in texts for s in SLUG.findall(t)}),
    }))


def cmd_sub(a: argparse.Namespace) -> None:
    r = repo()
    for s in sub_issues(r, a.parent):
        if a.key == s["title"] or a.key in (s["body"] or ""):
            print(s["number"])
            return
    if a.key != a.title and a.key not in open(a.body_file).read():
        sys.exit("the key must be the title or appear in the body, so a rerun finds this sub-issue")
    url = gh("issue", "create", "--title", a.title, "--label", a.label, "--body-file", a.body_file).strip()
    number = int(url.rsplit("/", 1)[1])
    issue_id = json.loads(gh("api", f"repos/{r}/issues/{number}"))["id"]
    gh("api", "-X", "POST", f"repos/{r}/issues/{a.parent}/sub_issues", "-F", f"sub_issue_id={issue_id}")
    time.sleep(1.5)  # GitHub's secondary rate limit trips on bursts of issue creation.
    print(number)


def cmd_set_body(a: argparse.Namespace) -> None:
    gh("api", "-X", "PATCH", f"repos/{repo()}/issues/{a.issue}", "-F", f"body=@{a.body_file}")


def main() -> None:
    p = argparse.ArgumentParser()
    sp = p.add_subparsers(required=True)
    sp.add_parser("find").set_defaults(f=cmd_find)
    c = sp.add_parser("create")
    c.add_argument("--title", required=True)
    c.add_argument("--body-file", required=True)
    c.set_defaults(f=cmd_create)
    l = sp.add_parser("listed")
    l.add_argument("parent", type=int)
    l.set_defaults(f=cmd_listed)
    s = sp.add_parser("sub")
    s.add_argument("parent", type=int)
    s.add_argument("--key", required=True)
    s.add_argument("--title", required=True)
    s.add_argument("--label", required=True, choices=["bug", "question"])
    s.add_argument("--body-file", required=True)
    s.set_defaults(f=cmd_sub)
    b = sp.add_parser("set-body")
    b.add_argument("issue", type=int)
    b.add_argument("--body-file", required=True)
    b.set_defaults(f=cmd_set_body)
    a = p.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()

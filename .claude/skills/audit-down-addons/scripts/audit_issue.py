#!/usr/bin/env python3
"""GitHub mechanics for the audit issue, with GitHub itself as the state so any step can be rerun.

  audit_issue.py find                                   open audit's number, or nothing
  audit_issue.py create --title T --body-file F         create the audit (label `audit`, created if missing); prints its number
  audit_issue.py listed N                               JSON: audit N's open sub-issues by addon uuid, and the listing slugs in its body
  audit_issue.py past UUID[:SLUG[:HOST]]...             JSON: every issue and PR naming each addon by uuid, listing link or
                                                        manifest host (without port), with its state and, for a closed issue,
                                                        its closing comment's first line
  audit_issue.py sub N --key K --title T --label L --body-file F
                                                        create a sub-issue of N and link it, or print the open one holding K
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
    open_subs = [s for s in sub_issues(r, a.parent) if s["state"] == "open"]
    print(json.dumps({
        "open_sub_issues": {u: s["number"] for s in open_subs for u in UUID.findall(s["body"] or "")},
        "body_slugs": sorted(set(SLUG.findall(body_of(r, a.parent)))),
    }, indent=1))


def names_addon(text: str, uuid: str, slug: str, host: str) -> bool:
    if uuid in text or (slug and slug in SLUG.findall(text)):
        return True
    # Bounded so that host `a.example.com` misses `b.a.example.com` and `a.example.community`.
    return bool(host) and re.search(rf"(?<![\w.-]){re.escape(host)}(?![\w-]|\.\w)", text, re.IGNORECASE) is not None


def cmd_past(a: argparse.Namespace) -> None:
    # GitHub's search doesn't match uuids, so read every body and match here.
    fields = "number,title,body,state,url"
    items = json.loads(gh("issue", "list", "--state", "all", "--limit", "5000", "--json", fields + ",closedAt"))
    items += [dict(p, pr=True) for p in json.loads(gh("pr", "list", "--state", "all", "--limit", "5000", "--json", fields))]
    endings: dict[int, str] = {}
    out = {}
    for arg in a.addons:
        uuid, slug, host = (arg.split(":", 2) + ["", ""])[:3]
        hits = []
        for i in items:
            if names_addon(f"{i['title']}\n{i['body'] or ''}", uuid, slug, host):
                hit = {"number": i["number"], "kind": "pr" if i.get("pr") else "issue", "title": i["title"], "state": i["state"], "url": i["url"]}
                if not i.get("pr") and i["state"] == "CLOSED":
                    if i["number"] not in endings:
                        view = json.loads(gh("issue", "view", str(i["number"]), "--json", "comments,closedByPullRequestsReferences"))
                        prs = [f"#{p['number']}" for p in view["closedByPullRequestsReferences"]]
                        comments = view["comments"]
                        endings[i["number"]] = (
                            f"closed by {', '.join(prs)}" if prs
                            else (comments[-1]["body"].strip().splitlines() or [""])[0] if comments else ""
                        )
                    hit["closed_at"] = i["closedAt"]
                    hit["ending"] = endings[i["number"]]
                hits.append(hit)
        out[uuid] = sorted(hits, key=lambda h: h["number"])
    print(json.dumps(out, indent=1))


def cmd_sub(a: argparse.Namespace) -> None:
    r = repo()
    for s in sub_issues(r, a.parent):
        if s["state"] == "open" and (a.key == s["title"] or a.key in (s["body"] or "")):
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
    past = sp.add_parser("past")
    past.add_argument("addons", nargs="+", metavar="UUID[:SLUG[:HOST]]")
    past.set_defaults(f=cmd_past)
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

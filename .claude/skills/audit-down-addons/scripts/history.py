#!/usr/bin/env python3
"""Print each addon's check history from the status Postgres as JSON.

Usage: history.py <uuid>... | history.py --all

Per addon: the latest HEALTHY/UNHEALTHY event and its age, whether the latest result passed, passed/total checks over 7 days, 30 days and all time, and the longest UNHEALTHY streak that overlaps the last 30 days.
Reads the cluster through kubectl's `k8s-self-managed` context, or `STATUS_KUBE_CONTEXT` when set.
A uuid the status database doesn't know is listed with an error rather than left out.
"""

import json
import os
import re
import subprocess
import sys

CONTEXT = os.environ.get("STATUS_KUBE_CONTEXT", "k8s-self-managed")

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

QUERY = """
with e as (
  select endpoint_id, endpoint_key as uuid, endpoint_name as name from endpoints {where}
),
ev as (
  select endpoint_id, event_type, event_timestamp,
    lead(event_timestamp) over (partition by endpoint_id order by endpoint_event_id) as next_at
  from endpoint_events
  where event_type in ('HEALTHY', 'UNHEALTHY') and endpoint_id in (select endpoint_id from e)
),
latest_ev as (
  select distinct on (endpoint_id) endpoint_id, event_type, event_timestamp
  from ev order by endpoint_id, event_timestamp desc
),
streak as (
  select endpoint_id,
    max(extract(epoch from coalesce(next_at, now()) - event_timestamp) / 86400) as days
  from ev
  where event_type = 'UNHEALTHY' and coalesce(next_at, now()) > now() - interval '30 days'
  group by 1
),
u as (
  select endpoint_id,
    sum(successful_executions) filter (where hour_unix_timestamp > extract(epoch from now()) - 7 * 86400) as ok7,
    sum(total_executions) filter (where hour_unix_timestamp > extract(epoch from now()) - 7 * 86400) as total7,
    sum(successful_executions) filter (where hour_unix_timestamp > extract(epoch from now()) - 30 * 86400) as ok30,
    sum(total_executions) filter (where hour_unix_timestamp > extract(epoch from now()) - 30 * 86400) as total30,
    sum(successful_executions) as all_ok,
    sum(total_executions) as all_total,
    to_timestamp(min(hour_unix_timestamp)) as history_since
  from endpoint_uptimes where endpoint_id in (select endpoint_id from e) group by 1
),
r as (
  select distinct on (endpoint_id) endpoint_id, success as latest_ok, timestamp as latest_at
  from endpoint_results where endpoint_id in (select endpoint_id from e)
  order by endpoint_id, endpoint_result_id desc
)
select coalesce(json_agg(row_to_json(t) order by t.name), '[]') from (
  select e.uuid, e.name,
    latest_ev.event_type as event, latest_ev.event_timestamp as event_at,
    round((extract(epoch from now() - latest_ev.event_timestamp) / 86400)::numeric, 2) as event_age_days,
    round(streak.days::numeric, 2) as longest_down_days_30d,
    r.latest_ok, r.latest_at,
    u.ok7, u.total7, u.ok30, u.total30,
    case when u.total30 > 0 then round(100.0 * u.ok30 / u.total30, 1) end as uptime30_pct,
    u.all_ok, u.all_total, u.history_since
  from e
  left join latest_ev using (endpoint_id)
  left join streak using (endpoint_id)
  left join u using (endpoint_id)
  left join r using (endpoint_id)
) t;
"""


def kubectl(*args: str, stdin: str | None = None) -> str:
    return subprocess.run(["kubectl", "--context", CONTEXT, *args], input=stdin, capture_output=True, text=True, check=True).stdout


def primary_pod() -> str:
    pod = kubectl("-n", "postgres", "get", "pods", "-l", "cnpg.io/instanceRole=primary", "-o", "name").strip()
    if not pod:
        sys.exit("no Postgres primary found")
    return pod.removeprefix("pod/")


def main() -> None:
    args = sys.argv[1:]
    if args == ["--all"]:
        where = ""
    else:
        bad = [a for a in args if not UUID.match(a)]
        if not args or bad:
            sys.exit(f"usage: history.py <uuid>... | --all (not a uuid: {bad})")
        where = "where endpoint_key in (" + ",".join(f"'{a}'" for a in args) + ")"
    out = kubectl(
        "-n", "postgres", "exec", "-i", primary_pod(), "-c", "postgres", "--",
        "psql", "-d", "stremio_addons_status", "-At", "-v", "ON_ERROR_STOP=1",
        stdin=QUERY.format(where=where),
    )
    rows = json.loads(out)
    found = {r["uuid"] for r in rows}
    rows += [{"uuid": a, "error": "not in the status database"} for a in args if a != "--all" and a not in found]
    print(json.dumps(rows, indent=1))


if __name__ == "__main__":
    main()

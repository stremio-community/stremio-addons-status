#!/usr/bin/env python3
"""Generate the hub-database transaction for an approved moderation list.

Usage: moderation_sql.py LIST.json --moderator USERNAME (--dry-run | --commit)

LIST.json: [{"uuid": "...", "action": "archive" | "suspend" | "unarchive", "note": "..."}]
Mirrors the hub app's writes (setAddonArchived, moderateAddon) and its guards, which fail the whole transaction with the offending slugs.
Pipe the output into psql on the hub database; --dry-run ends in ROLLBACK, --commit in COMMIT.
"""

import argparse
import json
import re
import sys

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
USERNAME = re.compile(r"^[A-Za-z0-9_.-]+$")
ACTIONS = {"archive", "suspend", "unarchive"}


def literal(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def guard(condition_sql: str, message: str) -> str:
    return f"""  SELECT string_agg(a.slug, ', ' ORDER BY a.slug) INTO bad {condition_sql};
  IF bad IS NOT NULL THEN RAISE EXCEPTION '{message}: %', bad; END IF;"""


def build(items: list[dict], moderator: str, commit: bool) -> str:
    values = ",\n".join(
        f"  ({literal(i['uuid'])}::uuid, {literal(i['action'])}, {literal(i['note'])})" for i in items
    )
    archive_set = "(SELECT uuid FROM batch WHERE action = 'archive')"
    guards = "\n".join([
        guard("FROM addons a JOIN batch b USING (uuid) WHERE b.action = 'archive' AND a.\"archivedAt\" IS NOT NULL",
              "already archived"),
        guard(f"""FROM addons a JOIN batch b USING (uuid) WHERE b.action = 'archive' AND EXISTS (
    SELECT 1 FROM addons i WHERE i."addonId" = a.id AND i.approved AND i."archivedAt" IS NULL AND i.uuid NOT IN {archive_set})""",
              "base addon with public instances outside the batch"),
        guard("FROM addons a JOIN batch b USING (uuid) WHERE b.action = 'suspend' AND (a.\"archivedAt\" IS NOT NULL OR NOT a.approved)",
              "not publicly visible, so not suspendable"),
        guard("FROM addons a JOIN batch b USING (uuid) WHERE b.action = 'unarchive' AND a.\"archivedAt\" IS NULL",
              "not archived"),
        guard("""FROM addons a JOIN batch b USING (uuid) JOIN addons base ON base.id = a."addonId"
    WHERE b.action = 'unarchive' AND base."archivedAt" IS NOT NULL
      AND base.uuid NOT IN (SELECT uuid FROM batch WHERE action = 'unarchive')""",
              "base addon is archived"),
    ])
    return f"""\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE batch (uuid uuid PRIMARY KEY, action text NOT NULL, note text NOT NULL) ON COMMIT DROP;
INSERT INTO batch VALUES
{values};
CREATE TEMP TABLE moderator ON COMMIT DROP AS
  SELECT id FROM users WHERE username = {literal(moderator)} AND role IN ('mod', 'admin');
SELECT a.id FROM addons a JOIN batch b USING (uuid) ORDER BY a.id FOR UPDATE OF a;

DO $$
DECLARE bad text;
BEGIN
  IF (SELECT count(*) FROM moderator) <> 1 THEN
    RAISE EXCEPTION 'moderator {moderator} not found, or not a mod or admin';
  END IF;
  SELECT string_agg(b.uuid::text, ', ') INTO bad FROM batch b WHERE NOT EXISTS (SELECT 1 FROM addons a WHERE a.uuid = b.uuid);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'unknown addons: %', bad; END IF;
{guards}
END $$;

-- The log row carries the addon's latest moderation status for archive and unarchive, like setAddonArchived.
INSERT INTO addon_moderation_logs ("addonId", "userId", status, "visibilityLevel", notes)
SELECT a.id, (SELECT id FROM moderator),
  CASE WHEN b.action = 'suspend' THEN 'suspended' ELSE coalesce(l.status, 'review') END,
  'user',
  CASE WHEN b.action = 'unarchive' THEN ARRAY['Unarchived', b.note] ELSE ARRAY[b.note] END
FROM addons a JOIN batch b USING (uuid)
LEFT JOIN LATERAL (
  SELECT status FROM addon_moderation_logs l WHERE l."addonId" = a.id ORDER BY l.id DESC LIMIT 1
) l ON true
ORDER BY a.id;

UPDATE addons a SET
  "archivedAt" = CASE b.action
    WHEN 'archive' THEN date_trunc('milliseconds', now())
    WHEN 'unarchive' THEN NULL
    ELSE a."archivedAt" END,
  approved = CASE WHEN b.action = 'suspend' THEN false ELSE a.approved END,
  updated_at = date_trunc('milliseconds', now())
FROM batch b WHERE a.uuid = b.uuid;

SELECT b.action, a.id, a.slug, a.approved, a."archivedAt" IS NOT NULL AS archived, l.status, l.notes
FROM addons a JOIN batch b USING (uuid)
JOIN LATERAL (
  SELECT status, notes FROM addon_moderation_logs l WHERE l."addonId" = a.id ORDER BY l.id DESC LIMIT 1
) l ON true
ORDER BY b.action, a.slug;
{"COMMIT" if commit else "ROLLBACK"};
"""


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("list")
    p.add_argument("--moderator", required=True)
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--commit", action="store_true")
    a = p.parse_args()

    items = json.load(open(a.list))
    problems = [i for i in items if not (
        UUID.match(i.get("uuid", "")) and i.get("action") in ACTIONS and isinstance(i.get("note"), str) and i["note"].strip()
    )]
    if problems or not items:
        sys.exit(f"each item needs a uuid, an action ({', '.join(sorted(ACTIONS))}) and a note: {problems}")
    if len({i["uuid"] for i in items}) != len(items):
        sys.exit("an addon appears twice")
    if not USERNAME.match(a.moderator):
        sys.exit("unexpected moderator username")
    print(build(items, a.moderator, a.commit))


if __name__ == "__main__":
    main()

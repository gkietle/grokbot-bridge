#!/usr/bin/env python3
"""Usage: paseo ls -a -g --json | python3 -I sample.py <lead id> <watch.json> <job id> [line|snapshot]

line: one timeline line for the Lead: time, status, the plugin's turn record, lastUserMessageAt, last report.
snapshot: the Lead's final fields (status, labels, lastUserMessageAt, ...), never a secret."""
import json
import sys
from datetime import datetime, timezone

lead, watch_file, job_id = sys.argv[1:4]
mode = sys.argv[4] if len(sys.argv) > 4 else "line"
agents = json.loads(sys.stdin.read() or "[]")
a = next((x for x in agents if x.get("id") == lead or x.get("agentId") == lead), {})

if mode == "snapshot":
    keep = ["id", "agentId", "title", "status", "labels", "lastUserMessageAt", "createdAt", "updatedAt", "archivedAt", "workspaceId", "cwd"]
    print(json.dumps({k: a.get(k) for k in keep if k in a}, indent=2))
    sys.exit()

try:
    store = json.load(open(watch_file))
except (OSError, ValueError):
    store = {}
turn = (store.get("turns") or {}).get(lead) or {}
job = (store.get("jobs") or {}).get(job_id) or {}
last = job.get("last") or {}
try:
    run_id = json.loads(last.get("body", "{}")).get("runId", "-")
except ValueError:
    run_id = "?"
now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(
    now,
    f"lead={a.get('status', 'missing')}",
    f"pluginTurn={turn.get('turnId', '-')}/{turn.get('state', '-')}",
    f"lastUserMessageAt={a.get('lastUserMessageAt')}",
    f"lastReport={last.get('status', '-')}",
    f"run={run_id}",
    f"delivery={(last.get('delivery') or {}).get('state', '-')}",
    f"queued={len(job.get('queue') or [])}",
)

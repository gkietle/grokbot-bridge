#!/usr/bin/env python3
"""Usage: python3 -I received.py [log]   (default $GB03_ROOT/receiver/received.jsonl)

Prints one line per request the evidence receiver logged: time, X-Webhook-ID, job, status, runId,
child agent, signature check and the reply it sent."""
import json
import os
import sys

log = sys.argv[1] if len(sys.argv) > 1 else f"{os.environ.get('GB03_ROOT', '/tmp/gb03-evidence')}/receiver/received.jsonl"
for line in open(log):
    r = json.loads(line)
    try:
        b = json.loads(r["body"])
    except ValueError:
        b = {}
    print(r["receivedAt"], r["headers"].get("x-webhook-id", "-")[:8], b.get("jobId"), b.get("status"), "run=" + str(b.get("runId", "-"))[-8:],
          "child=" + str(b.get("childAgentId", "-"))[:8], "sig=" + str(r["signatureOk"]), "->", r["replied"])

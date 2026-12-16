#!/usr/bin/env bash
# Usage: GB03_ROOT=<fresh folder> GB03_PLUGIN_DIR=<plugin clone> [GB03_DAEMON_PORT GB03_RECEIVER_PORT GB03_CDP_PORT GB03_MODEL] restart-reopen.sh
# Does a watched Lead that only another agent prompted get a second RUNNING/FINISHED for an ended run
# when the daemon reopens it after a restart? Builds the isolated rig with the plugin's own
# scripts/evidence/setup.sh, then:
#   1 a dispatcher made by a plain user; 2 the dispatcher creates the Lead (grokbot.watch=<job>) with no
#   prompt, hold 60 s, then prompts it; 3 run 1, samples every 2 s until it ends + 60 s; 4 daemon restart
#   (paseo daemon restart keeps the supervisor and its NODE_EXTRA_CA_CERTS); 5 the plugin settings screen
#   so the plugin gets its Paseo handle, + 10 s; 6 reopen by opening the Lead in the web app, samples
#   every 1 s for 30 s, + 60 s; 7 follow-up from the dispatcher, samples every 1 s until it ends + 60 s;
#   8 plugin reload on the isolated daemon + 90 s; 9 proof files; 10 stop.sh, ports closed.
# A subscription logs every Lead update to proof/lead-stream.txt, to show the short initializing window.
# Every paseo call names --home $GB03_ROOT/home. Writes only under $GB03_ROOT. Prints no secret.
set -euo pipefail
unset PASEO_HOST
: "${GB03_ROOT:?set GB03_ROOT to a folder that does not exist yet}" "${GB03_PLUGIN_DIR:?set GB03_PLUGIN_DIR}"
[[ ! -e $GB03_ROOT ]] || { echo "$GB03_ROOT exists; use a fresh root" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
ev=$GB03_PLUGIN_DIR/scripts/evidence
bash "$ev/setup.sh"
source "$ev/env.sh"
proof=$GB03_ROOT/proof
timeline=$proof/lead-timeline.txt events=$proof/events.txt stream=$proof/lead-stream.txt
received=$GB03_ROOT/receiver/received.jsonl
cwd=$GB03_ROOT/work/repo
web=http://$GB03_LISTEN
: > "$timeline"; : > "$events"; : > "$stream"
utc() { date -u +%FT%TZ; }
event() { echo "$(utc) $*" | tee -a "$events"; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
node_() { env -u PASEO_AGENT_ID -u PASEO_AGENT_CWD -u PASEO_WORKSPACE_ID -u PASEO_HOME node "$@"; }
check=$(gb03_daemon_check)
[[ ${check%% *} == "127.0.0.1:$GB03_DAEMON_PORT" ]] || { echo "daemon check names $check, not 127.0.0.1:$GB03_DAEMON_PORT" >&2; exit 1; }
event "daemon check: $check (worker pid ${check##* })"
plugin_rev=$(git -C "$GB03_PLUGIN_DIR" rev-parse HEAD 2>/dev/null || echo not-git)
event "plugin $GB03_PLUGIN_DIR @ $plugin_rev, model $GB03_MODEL, paseo $(paseo --version)"
server=$(paseo_ daemon status --json | python3 -I -c 'import json,sys; print(json.loads(sys.stdin.read())["serverId"])')
received_count() { wc -l < "$received" | tr -d ' '; }

agents_json() { paseo_ ls -a -g --json; }
# As an agent's shell: PASEO_AGENT_ID (and the dispatcher's workspace and cwd) set, every other PASEO_* unset.
as_dispatcher() {
  env -u PASEO_HOME -u PASEO_HOST -u PASEO_WORKSPACE_ID PASEO_AGENT_ID="$disp" PASEO_AGENT_CWD="$cwd" \
    ${disp_ws:+PASEO_WORKSPACE_ID="$disp_ws"} paseo "$@" --home "$GB03_HOME"
}
sample() { node_ "$here/lead-sample.mjs" "$GB03_HOME" "$lead" "$job" "${1:-line}" 2>/dev/null || echo "$(utc) sample failed"; }
field() { sed -n "s/.* $1=\([^ ]*\).*/\1/p" <<<"$2"; }

# Samples every $3 s until the Lead's run ends (idle/error/closed after it was busy: running,
# initializing, an activeTurn, or updatedAt past $4), records "<name> end", then samples $2 s more.
follow() {
  local name=$1 extra=$2 every=$3 since=$4 start=$SECONDS busy=0 ended=0 line status
  while :; do
    line=$(sample); echo "$line" | tee -a "$timeline"
    status=$(field lead "$line")
    if (( ! ended )); then
      [[ $status == running || $status == initializing || $(field activeTurn "$line") != - || $(field updatedAt "$line") > $since ]] && busy=1
      if [[ $status == idle || $status == error || $status == closed ]] && (( busy )); then
        event "$name end (Lead $status)"; ended=$SECONDS
      elif (( SECONDS - start >= 900 )); then
        event "$name: no end within 900 s (Lead $status)"; ended=$SECONDS
      fi
    fi
    (( ended && SECONDS - ended >= extra )) && return
    sleep "$every"
  done
}
hold() { local until=$((SECONDS + $1)); while (( SECONDS < until )); do sample >> "$timeline"; sleep "$2"; done; }
nowms() { date -u +%FT%T.%3NZ; }

# 1. Dispatcher, made by a plain user.
disp=$(paseo_ run --provider "$GB03_MODEL" --cwd "$cwd" --title "rr dispatcher" --no-wait --json \
  "Reply with the one word OK. Use no tools." | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["agentId"])')
event "dispatcher $disp created"
paseo_ wait "$disp" >/dev/null
disp_ws=$(agents_json | python3 -I -c '
import json, sys
a = next(x for x in json.load(sys.stdin) if sys.argv[1] in (x.get("id"), x.get("agentId")))
print(a.get("workspaceId") or "")' "$disp")
event "dispatcher idle, workspace ${disp_ws:-none}"

# 2. Watched Lead, created by the dispatcher with no prompt, then prompted by it.
job=rr-$(basename "$GB03_ROOT")-$(date +%s)
lead=$(node_ "$here/create-lead.mjs" "$GB03_HOME" "$disp" "$disp_ws" "$GB03_MODEL" "$cwd" "rr Lead $job" "grokbot.watch=$job" \
  | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["agentId"])')
( while :; do node_ "$here/lead-stream.mjs" "$GB03_HOME" "$lead" >> "$stream" 2>/dev/null || true; sleep 1; done ) &
stream_pid=$!
event "Lead created with no prompt by the dispatcher: $lead job $job; receiver lines so far $(received_count)"
hold 60 2
event "hold 60 s after create done: receiver lines $(received_count)"
sent1=$(nowms)
as_dispatcher send --no-wait "$lead" "Reply with the one word READY. Use no tools." >/dev/null
event "run 1 prompt sent by the dispatcher"

# 3. Run 1.
follow "run 1" 60 2 "$sent1"
sample snapshot > "$proof/lead-after-run1.json"
event "after run 1: receiver lines $(received_count)"

# 4. Restart the isolated daemon.
before=$(gb03_daemon_check)
event "restart: worker before ${before##* }"
paseo_ daemon restart --json > "$GB03_ROOT/run/restart.json"
after=$(gb03_daemon_check)
[[ ${after%% *} == "127.0.0.1:$GB03_DAEMON_PORT" ]] || { echo "after restart the daemon check names $after" >&2; exit 1; }
ca=$(tr '\0' '\n' < "/proc/${after##* }/environ" | grep -c -x -F "NODE_EXTRA_CA_CERTS=$GB03_ROOT/tls/ca.crt" || true)
event "restart done: $(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print("action=%s supervisor=%s previousWorker=%s worker=%s" % (r.get("action"), r.get("supervisorPid"), r.get("previousWorkerPid"), r.get("workerPid")))' "$GB03_ROOT/run/restart.json"); check $after; NODE_EXTRA_CA_CERTS=ca.crt in new worker: $ca"
event "Lead listed after restart: $(agents_json | python3 -I -c '
import json, sys
a = next((x for x in json.load(sys.stdin) if x.get("id") == sys.argv[1]), {})
print(a.get("status"))' "$lead")"
sample >> "$timeline"

# 5. The settings screen, so the plugin gets its Paseo handle before the reopen.
node "$ev/ui.mjs" "$proof/settings-after-restart.png" "goto=$web/settings/hosts/$server/plugins/grokbot-bridge" wait=3000 >/dev/null
event "plugin settings screen opened"
hold 10 2

# 6. Reopen with no prompt: open the Lead in the web app.
event "reopen: open $web/h/$server/agent/$lead; receiver lines $(received_count)"
node "$ev/ui.mjs" "$proof/reopen.png" "goto=$web/h/$server/agent/$lead" wait=4000 > "$GB03_ROOT/run/reopen.out" 2>&1 &
ui_pid=$!
for _ in $(seq 30); do sample | tee -a "$timeline"; sleep 1; done
wait "$ui_pid" || event "reopen: ui.mjs failed: $(tail -1 "$GB03_ROOT/run/reopen.out")"
event "reopen page: $(tail -1 "$GB03_ROOT/run/reopen.out")"
hold 60 2
event "after reopen + 60 s: receiver lines $(received_count)"

# 7. Follow-up from the dispatcher.
sent2=$(nowms)
as_dispatcher send --no-wait "$lead" "Reply with the one word DONE. Use no tools." >/dev/null
event "follow-up sent by the dispatcher"
follow "run 2" 60 1 "$sent2"

# 8. Plugin reload on the isolated daemon.
paseo_ plugin reload grokbot-bridge >/dev/null
event "reload grokbot-bridge"
hold 90 5

# 9. Proof.
sample snapshot > "$proof/lead-final.json"
GB03_ROOT=$GB03_ROOT python3 -I "$ev/received.py" > "$proof/receiver.txt"
python3 -I - "$received" > "$proof/receiver-full.txt" <<'EOF'
import json, sys
for line in open(sys.argv[1]):
    r = json.loads(line)
    try:
        b = json.loads(r["body"])
    except ValueError:
        b = {}
    print(r["receivedAt"], "X-Webhook-ID=" + r["headers"].get("x-webhook-id", "-"), "status=%s" % b.get("status"),
          "runId=%s" % b.get("runId"), "jobId=%s" % b.get("jobId"), "signatureOk=%s" % r["signatureOk"], "reply=%s" % r["replied"])
EOF
python3 -I - "$GB03_HOME" > "$proof/plugin-log.txt" <<'EOF'
import glob, json, os, re, sys
hexlong = re.compile(r"\b[0-9a-fA-F]{32,}\b|v1=[0-9a-fA-F]+")
files = sorted(glob.glob(os.path.join(sys.argv[1], "*daemon*.log")), key=os.path.getmtime)
for f in files:
    for raw in open(f, errors="replace"):
        try:
            r = json.loads(raw)
        except ValueError:
            continue
        if r.get("pluginId") != "grokbot-bridge" and "grokbot-bridge" not in str(r.get("clientId", "")):
            continue
        text = r.get("message") or r.get("msg") or ""
        extra = {k: r[k] for k in ("method", "err", "error") if k in r}
        print(r.get("timestamp") or r.get("time"), hexlong.sub("<redacted>", text), hexlong.sub("<redacted>", json.dumps(extra)) if extra else "")
EOF
kill "$stream_pid" 2>/dev/null || true
pkill -f "lead-stream.mjs $GB03_HOME " 2>/dev/null || true
secret=$GB03_HOME/grokbot-bridge/status-signing-secret.txt
if [[ -s $secret ]] && grep -r -l -F -f <(tr -d '\n' < "$secret"; echo) "$proof" >/dev/null 2>&1; then
  event "SECRET FOUND in a proof file"
else
  event "secret check: the exported signing secret is in no proof file"
fi
echo "receiver:"; cat "$proof/receiver-full.txt"

# 10. Stop and check the ports.
bash "$ev/stop.sh"
sleep 3
for p in "$GB03_DAEMON_PORT" "$GB03_RECEIVER_PORT" "$GB03_CDP_PORT"; do
  if listening "$p"; then event "port $p still OPEN"; else event "port $p closed"; fi
done
echo "proof: $proof"

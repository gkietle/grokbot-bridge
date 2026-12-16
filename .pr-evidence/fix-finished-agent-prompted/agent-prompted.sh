#!/usr/bin/env bash
# Usage: GB03_ROOT=<fresh folder> GB03_PLUGIN_DIR=<plugin clone> [GB03_DAEMON_PORT GB03_RECEIVER_PORT GB03_CDP_PORT GB03_MODEL] agent-prompted.sh
# Does a watched Lead whose prompts all came from another agent get FINISHED? Builds the isolated rig
# with the plugin's own scripts/evidence/setup.sh, then:
#   1 a dispatcher made by a plain user; 2 a Lead labeled grokbot.watch=<job> that the dispatcher starts
#   (paseo run with PASEO_AGENT_ID=dispatcher, as an agent's shell does); 3 a Lead timeline every 5 s
#   until run 1 ends + 180 s; 4 a follow-up from the dispatcher (paseo send, agent-scoped) until it
#   ends + 120 s; 5 plugin reload on the isolated daemon + 90 s; 6 proof files; 7 stop.sh, ports closed.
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
timeline=$proof/lead-timeline.txt events=$proof/events.txt
watch=$GB03_HOME/grokbot-bridge/watch.json
cwd=$GB03_ROOT/work/repo
: > "$timeline"; : > "$events"
utc() { date -u +%FT%TZ; }
event() { echo "$(utc) $*" | tee -a "$events"; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
echo "daemon check: $(gb03_daemon_check)" | tee -a "$events"
plugin_rev=$(git -C "$GB03_PLUGIN_DIR" rev-parse HEAD 2>/dev/null || echo not-git)
event "plugin $GB03_PLUGIN_DIR @ $plugin_rev, model $GB03_MODEL"

agents_json() { paseo_ ls -a -g --json; }
# As an agent's shell: PASEO_AGENT_ID (and the dispatcher's workspace and cwd) set, every other PASEO_* unset.
as_dispatcher() {
  env -u PASEO_HOME -u PASEO_HOST -u PASEO_WORKSPACE_ID PASEO_AGENT_ID="$disp" PASEO_AGENT_CWD="$cwd" \
    ${disp_ws:+PASEO_WORKSPACE_ID="$disp_ws"} paseo "$@" --home "$GB03_HOME"
}
sample() { agents_json | python3 -I "$here/sample.py" "$lead" "$watch" "$job" "${1:-line}"; }

# Samples every 5 s until the Lead's run ends (idle/error/closed after it was seen busy, or after
# 60 s idle), records "<name> end", then samples $2 seconds more.
follow() {
  local name=$1 extra=$2 start=$SECONDS busy=0 ended=0 line status
  while :; do
    line=$(sample); echo "$line" | tee -a "$timeline"
    status=$(sed -n 's/.* lead=\([^ ]*\).*/\1/p' <<<"$line")
    if (( ! ended )); then
      [[ $status == running || $status == initializing ]] && busy=1
      if [[ $status == idle || $status == error || $status == closed ]] && (( busy || SECONDS - start >= 60 )); then
        event "$name end (Lead $status)"; ended=$SECONDS
      elif (( SECONDS - start >= 900 )); then
        event "$name: no end within 900 s (Lead $status)"; ended=$SECONDS
      fi
    fi
    (( ended && SECONDS - ended >= extra )) && return
    sleep 5
  done
}

# 1. Dispatcher, made by a plain user.
disp=$(paseo_ run --provider "$GB03_MODEL" --cwd "$cwd" --title "ff dispatcher" --no-wait --json \
  "Reply with the one word OK. Use no tools." | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["agentId"])')
event "dispatcher $disp created"
paseo_ wait "$disp" >/dev/null
disp_ws=$(agents_json | python3 -I -c '
import json, sys
a = next(x for x in json.load(sys.stdin) if sys.argv[1] in (x.get("id"), x.get("agentId")))
print(a.get("workspaceId") or "")' "$disp")
event "dispatcher idle, workspace ${disp_ws:-none}"

# 2. Watched Lead, started by the dispatcher.
job=ff-$(basename "$GB03_ROOT")-$(date +%s)
lead=$(as_dispatcher run --provider "$GB03_MODEL" --cwd "$cwd" --title "ff Lead $job" --label "grokbot.watch=$job" \
  --no-wait --json "Reply with the one word READY. Use no tools." | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["agentId"])')
event "Lead start: $lead job $job"

# 3. Run 1.
follow "run 1" 180
sample snapshot > "$proof/lead-after-run1.json"
python3 -I - "$proof/lead-after-run1.json" "$disp" <<'EOF' | tee -a "$events"
import json, sys
a = json.load(open(sys.argv[1]))
parent = (a.get("labels") or {}).get("paseo.parent-agent-id")
print("check after run 1: paseo.parent-agent-id=%s (%s), lastUserMessageAt=%s (%s)" % (
    parent, "= dispatcher" if parent == sys.argv[2] else "NOT the dispatcher",
    a.get("lastUserMessageAt"), "null" if a.get("lastUserMessageAt") is None else "NOT null"))
EOF

# 4. Follow-up from the dispatcher.
as_dispatcher send --no-wait "$lead" "Reply with the one word DONE. Use no tools." >/dev/null
event "follow-up sent"
follow "run 2" 120

# 5. Plugin reload on the isolated daemon.
paseo_ plugin reload grokbot-bridge >/dev/null
event "reload grokbot-bridge"
reload_at=$SECONDS
while (( SECONDS - reload_at < 90 )); do sample | tee -a "$timeline"; sleep 5; done

# 6. Proof.
sample snapshot > "$proof/lead-final.json"
GB03_ROOT=$GB03_ROOT python3 -I "$ev/received.py" > "$proof/receiver.txt"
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
echo "receiver lines:"; cat "$proof/receiver.txt"

# 7. Stop and check the ports.
bash "$ev/stop.sh"
sleep 3
for p in "$GB03_DAEMON_PORT" "$GB03_RECEIVER_PORT" "$GB03_CDP_PORT"; do
  if listening "$p"; then event "port $p still OPEN"; else event "port $p closed"; fi
done
echo "proof: $proof"

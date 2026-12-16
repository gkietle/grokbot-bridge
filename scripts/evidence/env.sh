# Shared settings for the grokbot-bridge job-status evidence scripts. Sourced by setup.sh,
# reinstall-plugin.sh and stop.sh; evidence-run.py, receiver.mjs and ui.mjs read the same variables.
#   GB03_ROOT           work folder: daemon home, TLS files, receiver log, proof  (/tmp/gb03-evidence)
#   GB03_DAEMON_PORT    isolated Paseo daemon on 127.0.0.1                          (6868)
#   GB03_RECEIVER_PORT  signature-checking HTTPS receiver on 127.0.0.1             (8471)
#   GB03_CDP_PORT       headless Chrome DevTools port on 127.0.0.1                 (9333)
#   GB03_MODEL          provider/model for the test agents                          (claude/claude-haiku-5-5)
#   GB03_PLUGIN_DIR     absolute path of the grokbot-bridge plugin folder           (required by setup.sh)
#   GB03_CHROME         chrome-headless-shell binary                                (newest Playwright one)
export GB03_ROOT=${GB03_ROOT:-/tmp/gb03-evidence}
export GB03_DAEMON_PORT=${GB03_DAEMON_PORT:-6868}
export GB03_RECEIVER_PORT=${GB03_RECEIVER_PORT:-8471}
export GB03_CDP_PORT=${GB03_CDP_PORT:-9333}
export GB03_MODEL=${GB03_MODEL:-claude/claude-haiku-5-5}

# GB03_ROOT holds code (playwright-core), a CA key and the daemon home, so it must be this user's
# own folder, closed to everyone else: under /tmp another local user could plant files in it first.
# Make it when missing; then check it whoever made it, so a folder that appeared meanwhile fails too.
umask 077
mkdir -m 700 "$GB03_ROOT" 2>/dev/null || true
[[ ! -L $GB03_ROOT && -d $GB03_ROOT && -O $GB03_ROOT && $(stat -c %a "$GB03_ROOT") == 700 ]] || {
  echo "$GB03_ROOT must be a folder you own with mode 700, not a link, in a folder that exists" >&2
  exit 2
}
GB03_HOME=$GB03_ROOT/home
GB03_LISTEN=127.0.0.1:$GB03_DAEMON_PORT
GB03_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Every paseo call goes to the isolated daemon, never to the caller's own daemon or agent identity.
paseo_() { env -u PASEO_AGENT_ID -u PASEO_AGENT_CWD -u PASEO_WORKSPACE_ID -u PASEO_HOME paseo "$@" --home "$GB03_HOME"; }

# Prints "<listen> <worker pid>" and fails unless the daemon of $GB03_HOME listens on $GB03_LISTEN.
gb03_daemon_check() {
  paseo_ daemon status --json | python3 -I -c '
import json, sys
s = json.loads(sys.stdin.read())
if s.get("listen") != sys.argv[1] or s.get("home") != sys.argv[2]:
    sys.exit("daemon status names %s %s, not %s %s" % (s.get("listen"), s.get("home"), sys.argv[1], sys.argv[2]))
print(s["listen"], s.get("workerPid"))' "$GB03_LISTEN" "$GB03_HOME"
}

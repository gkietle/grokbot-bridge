#!/usr/bin/env bash
# Usage: GB03_PLUGIN_DIR=<absolute plugin folder> [GB03_*=...] setup.sh
# Builds the isolated rig for evidence-run.py (env.sh lists the variables): a throwaway CA and a
# 127.0.0.1 certificate, playwright-core and headless Chrome, an isolated Paseo daemon with its own
# home under $GB03_ROOT, the receiver, and the plugin. Then, through the plugin's settings screen,
# saves the status webhook URL https://127.0.0.1:$GB03_RECEIVER_PORT/hook and exports the signing
# secret, which the receiver reads. Each step is skipped when already done, so a rerun is safe.
# Needs node, npm, openssl, python3 and paseo on PATH. stop.sh undoes it and keeps the files.
# Run it on a single-user host only: the isolated daemon and headless Chrome's DevTools port listen
# on 127.0.0.1 without a password, and Chrome runs with --no-sandbox because Ubuntu's user-namespace
# restriction stops its sandbox. GB03_ROOT must be a folder you own with mode 700 (env.sh checks).
set -euo pipefail
source "$(dirname "$0")/env.sh"
plugin=${GB03_PLUGIN_DIR:?set GB03_PLUGIN_DIR to the absolute plugin folder}
[[ $plugin == /* && -f $plugin/paseo-plugin.json ]] || { echo "GB03_PLUGIN_DIR must be an absolute plugin folder" >&2; exit 2; }
web=http://$GB03_LISTEN
mkdir -p "$GB03_ROOT"/{tls,receiver,proof,work/repo,pw,backup,run}
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# 1. TLS: a throwaway CA and a certificate for 127.0.0.1; the daemon trusts the CA, nothing else does.
tls=$GB03_ROOT/tls
if [[ ! -f $tls/server.crt ]]; then
  ( umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=gb03 throwaway CA" -keyout "$tls/ca.key" -out "$tls/ca.crt" 2>/dev/null
    openssl req -newkey rsa:2048 -nodes -subj "/CN=127.0.0.1" -keyout "$tls/server.key" -out "$tls/server.csr" 2>/dev/null
    printf 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > "$tls/ext.cnf"
    openssl x509 -req -in "$tls/server.csr" -CA "$tls/ca.crt" -CAkey "$tls/ca.key" -CAcreateserial -days 30 -extfile "$tls/ext.cnf" -out "$tls/server.crt" 2>/dev/null )
  chmod 644 "$tls/ca.crt" "$tls/server.crt"
  echo "tls: made $tls"
else
  echo "tls: kept $tls"
fi

# 2. playwright-core for ui.mjs, in $GB03_ROOT/pw (ui.mjs resolves it from there).
if [[ ! -d $GB03_ROOT/pw/node_modules/playwright-core ]]; then
  echo '{ "private": true }' > "$GB03_ROOT/pw/package.json"
  npm install --prefix "$GB03_ROOT/pw" --no-audit --no-fund --silent playwright-core@1.66.0
fi
echo "playwright-core $(node -p "require('$GB03_ROOT/pw/node_modules/playwright-core/package.json').version")"

# 3. Headless Chrome with a DevTools port and its own profile.
if ! listening "$GB03_CDP_PORT"; then
  chrome=${GB03_CHROME:-}
  find_shell() { ls -d "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell 2>/dev/null | sort -V | tail -1; }
  [[ -n $chrome ]] || chrome=$(find_shell)
  if [[ -z $chrome ]]; then
    node "$GB03_ROOT/pw/node_modules/playwright-core/cli.js" install --only-shell chromium
    chrome=$(find_shell)
  fi
  nohup "$chrome" --headless --no-sandbox --remote-debugging-address=127.0.0.1 --remote-debugging-port="$GB03_CDP_PORT" \
    --user-data-dir="$GB03_ROOT/pw/profile" about:blank > "$GB03_ROOT/pw/chrome.out" 2>&1 &
  echo $! > "$GB03_ROOT/run/chrome.pid"
  for _ in $(seq 30); do listening "$GB03_CDP_PORT" && break; sleep 0.5; done
  listening "$GB03_CDP_PORT" || { echo "chrome did not open port $GB03_CDP_PORT" >&2; exit 1; }
  echo "chrome: pid $(<"$GB03_ROOT/run/chrome.pid") on 127.0.0.1:$GB03_CDP_PORT ($chrome)"
else
  echo "chrome: port $GB03_CDP_PORT already open"
fi

# 4. The isolated daemon: own home, own port, no relay, plugins and the web app on.
if line=$(gb03_daemon_check 2>/dev/null); then
  echo "daemon: running $line"
else
  if listening "$GB03_DAEMON_PORT"; then echo "port $GB03_DAEMON_PORT is taken by something else" >&2; exit 1; fi
  paseo_ daemon config set --string daemon.listen "$GB03_LISTEN" >/dev/null
  paseo_ daemon config set daemon.relay.enabled false >/dev/null
  paseo_ daemon config set pluginsEnabled true >/dev/null
  paseo_ daemon config set features.webUi.enabled true >/dev/null
  NODE_EXTRA_CA_CERTS=$tls/ca.crt paseo_ daemon start >/dev/null
  for _ in $(seq 30); do line=$(gb03_daemon_check 2>/dev/null) && break; sleep 1; done
  echo "daemon: started $(gb03_daemon_check)"
fi

# 5. The receiver.
if ! listening "$GB03_RECEIVER_PORT"; then
  nohup node "$GB03_DIR/receiver.mjs" >> "$GB03_ROOT/receiver/receiver.out" 2>&1 &
  echo $! > "$GB03_ROOT/run/receiver.pid"
  for _ in $(seq 20); do listening "$GB03_RECEIVER_PORT" && break; sleep 0.5; done
  listening "$GB03_RECEIVER_PORT" || { echo "receiver did not open port $GB03_RECEIVER_PORT" >&2; exit 1; }
  echo "receiver: pid $(<"$GB03_ROOT/run/receiver.pid") on https://127.0.0.1:$GB03_RECEIVER_PORT/hook"
else
  echo "receiver: port $GB03_RECEIVER_PORT already open"
fi
touch "$GB03_ROOT/receiver/received.jsonl" "$GB03_ROOT/proof/timeline.txt"

# 6. The plugin, then the web app's one-time question whether to run it.
if paseo_ plugin ls grokbot-bridge 2>/dev/null | grep -q "grokbot-bridge"; then
  echo "plugin: installed"
else
  paseo_ plugin install "$plugin" >/dev/null
  echo "plugin: installed from $plugin @ $(git -C "$plugin" rev-parse --short HEAD 2>/dev/null || echo not-git)"
  echo "plugin source -> $plugin @ $(git -C "$plugin" rev-parse --short HEAD 2>/dev/null || echo not-git) $(date -u +%FT%TZ)" >> "$GB03_ROOT/proof/timeline.txt"
fi
# A new browser profile also shows the app's first-run setup, in either order with the question.
server=$(paseo_ daemon status --json | python3 -I -c 'import json,sys; print(json.loads(sys.stdin.read())["serverId"])')
settings=$web/settings/hosts/$server/plugins/grokbot-bridge
node "$GB03_DIR/ui.mjs" - "goto=$settings" wait=3000 "tryclick=Skip setup" tryclick=Allow "tryclick=Skip setup" tryclick=Allow >/dev/null
paseo_ plugin ls grokbot-bridge | tail -1 | tr -s ' '

# 7. Settings screen: save the receiver's URL, export the signing secret for the receiver.
hook=https://127.0.0.1:$GB03_RECEIVER_PORT/hook
secret=$GB03_HOME/grokbot-bridge/status-signing-secret.txt
node "$GB03_DIR/ui.mjs" "$GB03_ROOT/proof/setup-settings.png" "goto=$settings" wait=3000 "filllast=https://…|$hook" wait=500 \
  "rowclick=Save URL|Save" wait=2000 "rowclick=Signing secret|Export" wait=2000 >/dev/null
grep -r -F -q "$hook" "$GB03_HOME/plugin-settings/grokbot-bridge" || { echo "the plugin settings do not hold $hook" >&2; exit 1; }
echo "status webhook URL: $hook (saved through $settings)"
[[ -s $secret ]] || { echo "no exported secret at $secret" >&2; exit 1; }
echo "signing secret: $secret, mode $(stat -c %a "$secret"), $(stat -c %s "$secret") bytes"

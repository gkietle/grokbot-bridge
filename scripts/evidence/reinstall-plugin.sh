#!/usr/bin/env bash
# Usage: GB03_PLUGIN_DIR=<absolute plugin folder> [GB03_*=...] reinstall-plugin.sh
# Points the isolated daemon's grokbot-bridge at another plugin folder (env.sh lists the variables).
# `paseo plugin remove` deletes the plugin's settings (the status webhook URL), so they are kept
# aside in $GB03_ROOT/backup and put back. The signing secret and watch.json live in
# $GB03_ROOT/home/grokbot-bridge, which remove leaves alone.
set -euo pipefail
source "$(dirname "$0")/env.sh"
src=${GB03_PLUGIN_DIR:?set GB03_PLUGIN_DIR to the absolute plugin folder}
echo "daemon $(gb03_daemon_check)"
mkdir -p "$GB03_ROOT/backup"
keep=$(mktemp -d "$GB03_ROOT/backup/settings-XXXX")
cp -a "$GB03_HOME/plugin-settings/grokbot-bridge" "$keep/"
paseo_ plugin remove grokbot-bridge >/dev/null
paseo_ plugin install "$src" >/dev/null
cp -a "$keep/grokbot-bridge" "$GB03_HOME/plugin-settings/"
paseo_ plugin reload grokbot-bridge >/dev/null
sleep 3
diff -r "$keep/grokbot-bridge" "$GB03_HOME/plugin-settings/grokbot-bridge" && echo "settings kept"
paseo_ plugin ls grokbot-bridge | tail -1 | tr -s ' '
echo "plugin source -> $src @ $(git -C "$src" rev-parse --short HEAD 2>/dev/null || echo not-git) $(date -u +%FT%TZ)" >> "$GB03_ROOT/proof/timeline.txt"
# The web app asks once per new install whether to run the plugin.
if node "$GB03_DIR/ui.mjs" - "goto=http://$GB03_LISTEN/" wait=2500 role=button:Allow wait=1500 >/dev/null 2>&1; then echo "app: plugin allowed"; else echo "app: no allow prompt"; fi

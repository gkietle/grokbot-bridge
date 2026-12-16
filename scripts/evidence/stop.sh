#!/usr/bin/env bash
# Usage: [GB03_*=...] stop.sh
# Stops what setup.sh started (env.sh lists the variables): the isolated daemon, after its status
# names 127.0.0.1:$GB03_DAEMON_PORT and $GB03_ROOT/home, then the receiver and headless Chrome by
# the pid files setup.sh wrote. Keeps every file under $GB03_ROOT.
set -uo pipefail
source "$(dirname "$0")/env.sh"
if line=$(gb03_daemon_check 2>/dev/null); then
  echo "daemon $line: stopping"
  paseo_ daemon stop >/dev/null && echo "daemon stopped"
else
  echo "daemon: none running on $GB03_LISTEN for $GB03_HOME"
fi
for name in receiver chrome; do
  pidfile=$GB03_ROOT/run/$name.pid
  [[ -f $pidfile ]] || { echo "$name: no pid file"; continue; }
  pid=$(<"$pidfile")
  want=$([[ $name == receiver ]] && echo receiver.mjs || echo "remote-debugging-port=$GB03_CDP_PORT")
  if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q -F -- "$want"; then kill "$pid" && echo "$name pid $pid stopped"; else echo "$name pid $pid: not running"; fi
  rm -f "$pidfile"
done

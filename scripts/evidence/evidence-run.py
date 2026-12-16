#!/usr/bin/env python3
"""Replays the grokbot-bridge 0.3 job-status evidence on the isolated daemon, end to end.

Usage: [GB03_*=...] python3 -I evidence-run.py [--run R1] [--only E1,E2,...] [--hold 120] [--quiet 300]
       [--trigger ui|turn] [--stall]
Run setup.sh first, with the same GB03_* variables (env.sh lists them and their defaults). Runs
against whatever plugin build is installed on the daemon at 127.0.0.1:$GB03_DAEMON_PORT (home
$GB03_ROOT/home), with the signature-checking receiver at https://127.0.0.1:$GB03_RECEIVER_PORT/hook.
Every run uses fresh job ids (<run>-E1 ...), so the receiver log is read per job.

Phases, each after the previous one ends:
  1. side by side: E1 tree, E2 child permission (a held wait, then one human allow), E3 error,
     E5 archive, E7 retry + Resend, E7b refused, E8 unlabeled, E9 send-failed badge
  2. E6c: plugin disable while the Lead finishes, then enable
  3. E10: follow-up prompts to a finished Lead, a plugin reload between them
  4. E6a: daemon worker restart while a Lead is mid-turn (the daemon goes down: other agents stop)
  5. E4 STALLED, only with --stall (about 35 minutes)

Writes proof/<run>-table.md, proof/<run>-plugin-log.txt and appends to proof/timeline.txt.
"""
import argparse
import json
import os
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

ROOT = os.environ.get("GB03_ROOT", "/tmp/gb03-evidence")
HOME = f"{ROOT}/home"
LISTEN = f"127.0.0.1:{os.environ.get('GB03_DAEMON_PORT', '6868')}"
WEB = f"http://{LISTEN}"
REPO = f"{ROOT}/work/repo"
LOG = f"{ROOT}/receiver/received.jsonl"
REPLIES = f"{ROOT}/receiver/replies.json"
TIMELINE = f"{ROOT}/proof/timeline.txt"
UI = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui.mjs")
HAIKU = os.environ.get("GB03_MODEL", "claude/claude-haiku-5-5")
PASEO = subprocess.run(["which", "paseo"], capture_output=True, text=True).stdout.strip() or "paseo"
# Aimed at the isolated daemon only: never the caller's own daemon or agent identity.
ENV = {k: v for k, v in os.environ.items() if k not in ("PASEO_AGENT_ID", "PASEO_AGENT_CWD", "PASEO_WORKSPACE_ID", "PASEO_HOME")}
ui_lock = threading.Lock()
print_lock = threading.Lock()


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def note(run, msg):
    line = f"{run} {msg} {now()}"
    with print_lock:
        print(line, flush=True)
        with open(TIMELINE, "a") as f:
            f.write(line + "\n")


def paseo(*args, timeout=120, check=True):
    r = subprocess.run([PASEO, *args, "--home", HOME], env=ENV, capture_output=True, text=True, timeout=timeout)
    if check and r.returncode != 0:
        raise RuntimeError(f"paseo {' '.join(args[:3])} failed: {r.stderr.strip()[-400:]}")
    return r.stdout


def paseo_json(*args, timeout=120):
    out = paseo(*args, "--json", timeout=timeout)
    start = min([i for i in (out.find("{"), out.find("[")) if i >= 0], default=-1)
    return json.loads(out[start:]) if start >= 0 else None


def daemon_status():
    s = paseo_json("daemon", "status")
    if s.get("listen") != LISTEN or s.get("home") != HOME:
        raise RuntimeError(f"daemon status names {s.get('listen')} {s.get('home')}, not {LISTEN} {HOME}")
    return s


def start_agent(title, prompt, job=None, provider=HAIKU, mode="bypassPermissions"):
    args = ["run", "--no-wait", "--cwd", REPO, "--provider", provider, "--mode", mode, "--title", title]
    if job:
        args += ["--label", f"grokbot.watch={job}"]
    return paseo_json(*args, prompt)["agentId"]


def agents(**labels):
    args = ["ls", "-a"]
    for k, v in labels.items():
        args += ["--label", f"{k}={v}"]
    return paseo_json(*args) or []


def agent(agent_id):
    return next((a for a in agents() if a["id"] == agent_id), None)


def children(lead):
    return agents(**{"paseo.parent-agent-id": lead})


def ui(*actions, png="-"):
    with ui_lock:
        r = subprocess.run(["node", UI, png, *actions], capture_output=True, text=True, timeout=120, env=ENV)
        return r.stdout + r.stderr


def job_line(text, job):
    """The delivery line under the job's Last report row on the settings screen."""
    rows = text.splitlines()
    i = next((i for i, ln in enumerate(rows) if ln.startswith(f"{job} · ")), None)
    if i is None:
        return ""
    j = next((j for j in range(i + 1, len(rows) - 1) if rows[j] == "Last report"), None)
    return rows[j + 1] if j is not None else ""


def blank_ui():
    ui("goto=about:blank")


# ---- the receiver log ----

def lines():
    out = []
    with open(LOG) as f:
        for n, raw in enumerate(f):
            r = json.loads(raw)
            try:
                body = json.loads(r["body"])
            except Exception:
                body = {}
            out.append({"n": n, "at": r["receivedAt"], "eid": r["headers"].get("x-webhook-id"), "body": body, "sig": r["signatureOk"], "replied": r["replied"]})
    return out


def reports(job, since=0):
    """The job's reports in order: one per X-Webhook-ID, with every try's reply."""
    out = {}
    for l in lines()[since:]:
        if l["body"].get("jobId") != job:
            continue
        rep = out.setdefault(l["eid"], {"eid": l["eid"], "status": l["body"].get("status"), "child": l["body"].get("childAgentId"), "run": l["body"].get("runId"), "id": l["body"].get("id"), "replies": [], "at": l["at"], "sig": True, "bodies": set()})
        rep["replies"].append(l["replied"])
        rep["sig"] = rep["sig"] and l["sig"]
        rep["bodies"].add(json.dumps(l["body"], sort_keys=True))
    return list(out.values())


def seq(reps):
    return [r["status"] for r in reps]


def show(reps):
    if not reps:
        return "nothing"
    return " → ".join(f"{r['status']}{'(child ' + r['child'][:8] + ')' if r['child'] else ''}{r['replies']}" for r in reps)


def wait_report(job, status, timeout, count=1, since=0):
    end = time.time() + timeout
    while time.time() < end:
        reps = reports(job, since)
        if seq(reps).count(status) >= count:
            return reps
        time.sleep(2)
    return None


def wait_agent(agent_id, pred, timeout):
    end = time.time() + timeout
    while time.time() < end:
        a = agent(agent_id)
        if a and pred(a):
            return a
        time.sleep(3)
    return None


def signed(reps):
    return all(r["sig"] for r in reps) and all(len(r["bodies"]) == 1 for r in reps)


class Rows:
    def __init__(self):
        self.rows = []
        self.lock = threading.Lock()

    def add(self, criterion, scenario, expected, received, ok):
        with self.lock:
            self.rows.append((criterion, scenario, expected, received, "PASS" if ok else "FAIL"))


# ---- scenarios ----

def child_cmd(job, mode, task):
    return f"{PASEO} run --home {HOME} --no-wait --cwd {REPO} --provider {HAIKU} --mode {mode} --title '{job} child' '{task}'"


def e1(run, rows, o):
    job = f"{run}-E1"
    note(run, "E1 start")
    lead = start_agent(f"{job} lead", f"Run this exact shell command once with your Bash tool, then reply with the single word started and stop: {child_cmd(job, 'bypassPermissions', 'Run the shell command sleep 60 with your Bash tool, then reply with the single word done.')}", job)
    gap = None
    noted = False
    child = None
    end = time.time() + 480
    while time.time() < end and "FINISHED" not in seq(reports(job)):
        kids = children(lead)
        child = kids[0] if kids else child
        la = agent(lead)
        if child and la and la["status"] == "idle" and child["status"] == "running":
            # Every sample of the gap: what the receiver had then. An end status here is the bug.
            gap = gap or (now(), set())
            gap[1].update(seq(reports(job)))
            if gap[1] and not noted:
                noted = True
                note(run, f"E1 lead idle while child {child['id'][:8]} runs; reports so far {sorted(gap[1])}")
        time.sleep(3)
    reps = reports(job)
    child = (children(lead) or [None])[0]
    fin = next((r for r in reps if r["status"] == "FINISHED"), None)
    child_done = child and child["status"] == "idle" and fin and child["updatedAt"] <= fin["at"]
    ok = seq(reps) == ["RUNNING", "FINISHED"] and child_done and gap is not None and not (gap[1] & {"FINISHED", "ERROR", "CANCELLED"}) and signed(reps)
    rows.add("1, 2", "E1 Lead starts a child and stops before it", "RUNNING → FINISHED once, after the child stopped; nothing while the Lead was idle and the child ran",
             f"{show(reps)}; Lead idle/child running from {gap[0] if gap else 'never'}, receiver had {sorted(gap[1]) if gap else '-'} then; child {child['id'][:8] if child else 'none'} last update {child['updatedAt'] if child else '-'}, FINISHED at {fin['at'] if fin else '-'}", ok)


def e2(run, rows, o):
    job = f"{run}-E2"
    marker = f"{REPO}/{job}-approved.txt"
    note(run, "E2 start")
    lead = start_agent(f"{job} lead", f"Run this exact shell command once with your Bash tool, then reply with the single word started and stop: {child_cmd(job, 'default', f'Use your Bash tool to run exactly: touch {marker} . Then reply with the single word done.')}", job)
    reps = wait_report(job, "NEEDS_INPUT", 300)
    child = (children(lead) or [None])[0]
    if not reps or not child:
        rows.add("2, 5", "E2 child asks permission", "NEEDS_INPUT with childAgentId", f"{show(reports(job))}; child {child and child['id']}", False)
        return
    asked = next(r for r in reps if r["status"] == "NEEDS_INPUT")
    note(run, f"E2 NEEDS_INPUT child={asked['child']}; holding {o.hold}s with no answer")
    held_from = len(reps)
    pending_all = True
    end = time.time() + o.hold
    while time.time() < end:
        pend = json.dumps(paseo_json("permit", "ls") or [])
        pending_all = pending_all and child["id"][:7] in pend
        time.sleep(10)
    during = reports(job)
    extra = len(during) - held_from
    exists_before = os.path.exists(marker)
    note(run, f"E2 still pending after {o.hold}s: {pending_all}; new reports while held: {extra}; human allows now")
    paseo("permit", "allow", child["id"])
    reps = wait_report(job, "FINISHED", 360) or reports(job)
    rows.add("2", "E2 child asks a permission", "NEEDS_INPUT with childAgentId = the child",
             f"NEEDS_INPUT childAgentId={asked['child']}, child is {child['id']}", asked["child"] == child["id"])
    rows.add("5", f"E2 nobody answers for {o.hold}s", "the permission stays pending, no report, no file written",
             f"pending at every check: {pending_all}; reports while held: {extra}; file before allow: {exists_before}", pending_all and extra == 0 and not exists_before)
    rows.add("1", "E2 human allows, tree ends", "RUNNING → NEEDS_INPUT → RUNNING → FINISHED, each once",
             f"{show(reps)}; file after allow: {os.path.exists(marker)}", seq(reps) == ["RUNNING", "NEEDS_INPUT", "RUNNING", "FINISHED"] and signed(reps))


def e3(run, rows, o):
    job = f"{run}-E3"
    note(run, "E3 start")
    lead = start_agent(f"{job} lead", "Reply with the single word done.", job, provider="claude/claude-nonexistent-9-9")
    reps = wait_report(job, "ERROR", 240)
    time.sleep(45)
    reps = reports(job)
    a = agent(lead)
    rows.add("3", "E3 Lead on an unknown model", "RUNNING → ERROR, no FINISHED",
             f"{show(reps)}; Lead status {a and a['status']}", seq(reps) == ["RUNNING", "ERROR"] and signed(reps))


def e5(run, rows, o):
    job = f"{run}-E5"
    note(run, "E5 start")
    lead = start_agent(f"{job} lead", "Run the shell command sleep 300 with your Bash tool, then reply with the single word done.", job)
    if not wait_report(job, "RUNNING", 120) or not wait_agent(lead, lambda a: a["status"] == "running", 60):
        rows.add("1", "E5 archive the Lead mid-turn", "RUNNING → CANCELLED", show(reports(job)), False)
        return
    time.sleep(10)
    note(run, "E5 archive --force lead")
    paseo("archive", "--force", lead)
    reps = wait_report(job, "CANCELLED", 120)
    time.sleep(40)
    reps = reports(job)
    rows.add("1", "E5 archive the Lead mid-turn", "RUNNING → CANCELLED", show(reps), seq(reps) == ["RUNNING", "CANCELLED"] and signed(reps))


def e7(run, rows, o):
    job = f"{run}-E7"
    note(run, "E7 start (replies 503,200 then 503x3)")
    start_agent(f"{job} lead", "Reply with the single word done.", job)
    reps = wait_report(job, "FINISHED", 300)
    time.sleep(8)  # the 3 tries take 1 + 3 s
    reps = reports(job)
    run_rep = next((r for r in reps if r["status"] == "RUNNING"), None)
    fin = next((r for r in reps if r["status"] == "FINISHED"), None)
    rows.add("1", "E7 503 then 200", "one RUNNING, 2 tries under one X-Webhook-ID", show([run_rep] if run_rep else []), bool(run_rep) and run_rep["replies"] == [503, 200])
    rows.add("1, 6", "E7 503 x3", "one FINISHED, 3 tries, then left unconfirmed", show([fin] if fin else []), bool(fin) and fin["replies"] == [503, 503, 503])
    url = f"{WEB}/settings/hosts/{daemon_status()['serverId']}/plugins/grokbot-bridge"
    shown = job_line(ui(f"goto={url}", "wait=2500", "text=20000"), job)
    note(run, f"E7 UI shows: {shown!r}; pressing Resend")
    ui(f"goto={url}", "wait=2500", f"rowclick={job} · |Resend", "wait=3000", png=f"{ROOT}/proof/{run}-e7-resend.png")
    time.sleep(3)
    fin2 = next((r for r in reports(job) if r["status"] == "FINISHED"), None)
    shown2 = job_line(ui(f"goto={url}", "wait=2500", "text=20000"), job)
    rows.add("6", "E7 Resend in the app", "the same X-Webhook-ID again, accepted; the app said unconfirmed before and accepted after",
             f"{show([fin2] if fin2 else [])}; app before: {shown!r}; after: {shown2!r}",
             bool(fin2) and fin2["replies"] == [503, 503, 503, 200] and "unconfirmed" in shown and "accepted" in shown2 and signed(reports(job)))


def e7b(run, rows, o):
    job = f"{run}-E7b"
    note(run, "E7b start (replies 401)")
    start_agent(f"{job} lead", "Reply with the single word done.", job)
    reps = wait_report(job, "FINISHED", 300) or reports(job)
    rows.add("1", "E7b 401 on RUNNING", "one try, no retry; FINISHED accepted", show(reps), [r["replies"] for r in reps] == [[401], [200]] and seq(reps) == ["RUNNING", "FINISHED"])


def e8(run, rows, o):
    note(run, "E8 start (unlabeled)")
    a = start_agent(f"{run}-E8 unlabeled", "Reply with the single word done.")
    wait_agent(a, lambda x: x["status"] == "idle", 240)
    time.sleep(60)
    hits = [l for l in lines() if a in (l["body"].get("id"), l["body"].get("childAgentId"))]
    rows.add("1", "E8 unlabeled agent", "no report", f"{len(hits)} receiver lines name agent {a[:8]}", not hits)


def e9(run, rows, o):
    job = f"{run}-E9"
    note(run, "E9 start (replies 503x3)")
    start_agent(f"{job} lead", "Run the shell command sleep 90 with your Bash tool, then reply with the single word done.", job)
    reps = wait_report(job, "RUNNING", 120)
    time.sleep(8)
    text = ui(f"goto={WEB}/", "wait=4000", "text=20000", png=f"{ROOT}/proof/{run}-e9-badge.png")
    badge = [ln for ln in text.splitlines() if "send failed" in ln]
    note(run, f"E9 badges with send failed: {badge}")
    reps = wait_report(job, "FINISHED", 300) or reports(job)
    rows.add("6", "E9 RUNNING 503 x3", "the workspace badge names the job and says send failed for RUNNING",
             f"{show(reps)}; badges: {badge}", any(job in b and "RUNNING" in b for b in badge) and reps[0]["replies"] == [503, 503, 503])


def e6c(run, rows, o):
    job = f"{run}-E6c"
    note(run, "E6c start")
    lead = start_agent(f"{job} lead", "Run the shell command sleep 45 with your Bash tool, then reply with the single word done.", job)
    if not wait_report(job, "RUNNING", 120):
        rows.add("4", "E6c plugin off while the Lead finishes", "FINISHED once", show(reports(job)), False)
        return
    mark = len(lines())
    blank_ui()
    note(run, "E6c plugin disable")
    paseo("plugin", "disable", "grokbot-bridge")
    idle = wait_agent(lead, lambda a: a["status"] == "idle", 240)
    note(run, f"E6c lead {idle and idle['status']} while the plugin is off; plugin enable")
    paseo("plugin", "enable", "grokbot-bridge")
    time.sleep(5)
    note(run, "E6c web UI opened (hands the plugin its Paseo handle)")
    ui(f"goto={WEB}/", "wait=3000")
    wait_report(job, "FINISHED", 120, since=mark)
    time.sleep(45)
    after = lines()[mark:]
    others = sorted({l["body"].get("jobId") for l in after if l["body"].get("jobId") != job})
    reps = reports(job)
    rows.add("4", "E6c plugin off while the Lead finishes, then on", "RUNNING → FINISHED, once; no report for any other job",
             f"{show(reps)}; other jobs reported meanwhile: {others or 'none'}", seq(reps) == ["RUNNING", "FINISHED"] and not others)


def e6a(run, rows, o):
    job = f"{run}-E6a"
    note(run, "E6a start")
    lead = start_agent(f"{job} lead", "Run the shell command sleep 600 with your Bash tool, then reply with the single word done.", job)
    if not wait_report(job, "RUNNING", 120) or not wait_agent(lead, lambda a: a["status"] == "running", 60):
        rows.add("4", "E6a daemon restart mid-turn", "CANCELLED once", show(reports(job)), False)
        return
    time.sleep(10)
    blank_ui()
    before = daemon_status()
    mark = len(lines())
    note(run, f"E6a daemon restart: listen {before['listen']} worker {before['workerPid']}; receiver lines {mark}")
    out = paseo("daemon", "restart", "--json", timeout=700)
    t_restart = time.time()
    note(run, f"E6a daemon restart returned: {out.strip()[-300:]!r}")
    first = None
    end = t_restart + o.quiet
    while time.time() < end:
        if len(lines()) > mark and not first:
            first = time.time()
            note(run, f"E6a first report {first - t_restart:.0f}s after the restart, untouched")
        time.sleep(2)
    quiet_lines = lines()[mark:]
    after = daemon_status()
    note(run, f"E6a quiet window {o.quiet}s over: {len(quiet_lines)} reports; worker now {after['workerPid']}; trigger {o.trigger}")
    t_trigger = time.time()
    if o.trigger == "ui":
        ui(f"goto={WEB}/", "wait=3000")
    else:
        start_agent(f"{run}-E6a trigger", "Reply with the single word done.")
    got = wait_report(job, "CANCELLED", 180, since=mark)
    lag = None
    if got:
        at = datetime.strptime(next(r for r in got if r["status"] == "CANCELLED")["at"][:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
        lag = at - t_trigger
    note(run, f"E6a CANCELLED {'%.0fs after the trigger' % lag if lag is not None else 'not received'}")
    time.sleep(60)
    new = lines()[mark:]
    others = sorted({l["body"].get("jobId") for l in new if l["body"].get("jobId") != job})
    reps = reports(job)
    a = agent(lead)
    rows.add("4", "E6a daemon worker restart while the Lead is mid-turn", "RUNNING → CANCELLED once; no report for any other job (E3 stays ERROR)",
             f"{show(reps)}; worker {before['workerPid']} → {after['workerPid']}; other jobs reported: {others or 'none'}; Lead after restart: {a and a['status']}",
             seq(reps) == ["RUNNING", "CANCELLED"] and not others and before["workerPid"] != after["workerPid"] and signed(reps))
    rows.add("4", f"E6a nothing touches the daemon for {o.quiet}s", "no report until a hook, RPC or subscription (documented); then within settle (30 s) + tick (15 s)",
             f"reports in the quiet window: {len(quiet_lines)}{' (first %.0fs after restart)' % (first - t_restart) if first else ''}; trigger {o.trigger} → CANCELLED {'%.0fs later' % lag if lag is not None else 'never'}",
             not quiet_lines and lag is not None and lag <= 60)


def show_runs(reps):
    return " → ".join(f"{r['status']}(run …{(r['run'] or 'none')[-8:]}){r['replies']}" for r in reps) or "nothing"


def e10(run, rows, o):
    job = f"{run}-E10"
    note(run, "E10 start")
    lead = start_agent(f"{job} lead", "Reply with the single word done.", job)
    if not wait_report(job, "FINISHED", 300):
        rows.add("1", "E10 first run", "RUNNING → FINISHED", show_runs(reports(job)), False)
        return
    note(run, "E10 run 1 FINISHED; follow-up through paseo send")
    paseo("send", "--no-wait", lead, "Run the shell command sleep 20 with your Bash tool, then reply with the single word done.")
    reps = wait_report(job, "FINISHED", 300, count=2) or reports(job)
    time.sleep(5)
    reps = reports(job)
    # A new Lead's first RUNNING may come before Paseo gives its turn an id, so it may carry none.
    ok = (seq(reps) == ["RUNNING", "FINISHED", "RUNNING", "FINISHED"] and reps[1]["run"] and reps[3]["run"] and reps[0]["run"] in (None, reps[1]["run"])
          and reps[2]["run"] == reps[3]["run"] and reps[1]["run"] != reps[3]["run"] and signed(reps))
    rows.add("1", "E10 follow-up prompt (sleep 20) to the finished Lead", "run 1 RUNNING → FINISHED, then run 2 RUNNING → FINISHED under a different runId", show_runs(reps), ok)
    if len(seq(reps)) < 4:
        return
    blank_ui()
    mark = len(lines())
    note(run, "E10 plugin reload")
    paseo("plugin", "reload", "grokbot-bridge")
    time.sleep(5)
    note(run, "E10 web UI opened (hands the plugin its Paseo handle); 60 s quiet")
    ui(f"goto={WEB}/", "wait=3000")
    time.sleep(60)
    after_reload = reports(job, since=mark)
    rows.add("1", "E10 plugin reload after both runs ended", "no report: each run already has its FINISHED", show_runs(after_reload), not after_reload)
    note(run, "E10 short follow-up through paseo send")
    mark = len(lines())
    paseo("send", "--no-wait", lead, "Reply with the single word ok.")
    wait_report(job, "FINISHED", 300, since=mark)
    time.sleep(60)
    short = reports(job, since=mark)
    old_runs = {r["run"] for r in reps}
    fin3 = [r for r in short if r["status"] == "FINISHED"]
    got_running = "RUNNING" in seq(short)
    note(run, f"E10 short follow-up: {show_runs(short)}; RUNNING received: {got_running}")
    rows.add("1", "E10 short follow-up (one-word reply) after the reload", "FINISHED once under a third runId; RUNNING if the watcher saw the run start",
             f"{show_runs(short)}; RUNNING received: {'yes' if got_running else 'no'}",
             len(fin3) == 1 and fin3[0]["run"] and fin3[0]["run"] not in old_runs and set(seq(short)) <= {"RUNNING", "FINISHED"}
             and all(r["run"] == fin3[0]["run"] for r in short) and signed(short))
    final = reports(job)
    per_run = {}
    for r in final:
        if r["status"] == "FINISHED":
            per_run[r["run"]] = per_run.get(r["run"], 0) + 1
    rows.add("1", "E10 each runId of the job", "exactly one FINISHED per runId, 3 runIds",
             f"FINISHED per runId: { {('…' + (k or 'none')[-8:]): v for k, v in per_run.items()} }; all reports: {show_runs(final)}",
             len(per_run) == 3 and None not in per_run and all(v == 1 for v in per_run.values()))


def e4(run, rows, o):
    job = f"{run}-E4"
    note(run, "E4 start")
    lead = start_agent(f"{job} lead", "Run the shell command sleep 20 with your Bash tool, then reply with the single word done.", job)
    if not wait_report(job, "RUNNING", 120):
        rows.add("1", "E4 frozen provider", "STALLED", show(reports(job)), False)
        return
    time.sleep(5)
    pids = []
    for p in os.listdir("/proc"):
        if not p.isdigit():
            continue
        try:
            env = open(f"/proc/{p}/environ", "rb").read().split(b"\0")
            ppid = int(open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[1])
        except OSError:
            continue
        if f"PASEO_AGENT_ID={lead}".encode() in env:
            pids.append((int(p), ppid))
    tops = [p for p, pp in pids if pp not in {q for q, _ in pids}]
    if len(tops) != 1:
        rows.add("1", "E4 frozen provider", "one provider process to freeze", f"found {tops}", False)
        return
    os.kill(tops[0], signal.SIGSTOP)
    note(run, f"E4 SIGSTOP provider pid {tops[0]}")
    try:
        stalled = wait_report(job, "STALLED", 35 * 60)
    finally:
        os.kill(tops[0], signal.SIGCONT)
        note(run, f"E4 SIGCONT provider pid {tops[0]}")
    reps = wait_report(job, "FINISHED", 300) or reports(job)
    rows.add("1", "E4 provider frozen 30 min, then resumed", "RUNNING → STALLED → RUNNING → FINISHED", show(reps), seq(reps) == ["RUNNING", "STALLED", "RUNNING", "FINISHED"] and bool(stalled))


PHASES = [["E1", "E2", "E3", "E5", "E7", "E7b", "E8", "E9"], ["E6c"], ["E10"], ["E6a"], ["E4"]]
SCENARIOS = {"E1": e1, "E2": e2, "E3": e3, "E5": e5, "E7": e7, "E7b": e7b, "E8": e8, "E9": e9, "E6c": e6c, "E10": e10, "E6a": e6a, "E4": e4}
REPLIES_FOR = {"E7": [503, 200, 503, 503, 503], "E7b": [401], "E9": [503, 503, 503]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--hold", type=int, default=120)
    ap.add_argument("--quiet", type=int, default=300)
    ap.add_argument("--trigger", choices=["ui", "turn"], default="ui")
    ap.add_argument("--stall", action="store_true")
    ap.add_argument("--run", default=datetime.now(timezone.utc).strftime("R%m%d%H%M"))
    o = ap.parse_args()
    run = o.run
    chosen = set(o.only.split(",")) if o.only else set(SCENARIOS) - (set() if o.stall else {"E4"})
    status = daemon_status()
    plugin = " ".join(paseo("plugin", "ls", "grokbot-bridge").strip().splitlines()[-1].split())
    plugin += f" @ {subprocess.run(['git', '-C', plugin.split()[4], 'rev-parse', '--short', 'HEAD'], capture_output=True, text=True).stdout.strip()}"
    note(run, f"evidence run starts: {sorted(chosen)}; daemon {status['listen']} worker {status['workerPid']}; plugin {plugin}")
    with open(REPLIES, "w") as f:
        json.dump({f"{run}-{k}": v for k, v in REPLIES_FOR.items() if k in chosen}, f)
    mark = len(lines())
    rows = Rows()
    for phase in PHASES:
        threads = [threading.Thread(target=guarded, args=(SCENARIOS[s], s, run, rows, o)) for s in phase if s in chosen]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    left = json.load(open(REPLIES))
    run_lines = [l for l in lines()[mark:] if str(l["body"].get("jobId", "")).startswith(run + "-")]
    rows.add("1", "all reports of this run", "every signature verifies; every scripted reply was used",
             f"{sum(l['sig'] for l in run_lines)}/{len(run_lines)} signatures ok; replies left: {left}", all(l["sig"] for l in run_lines) and not any(left.values()))
    with open(REPLIES, "w") as f:
        json.dump([], f)
    with open(f"{ROOT}/proof/{run}-plugin-log.txt", "w") as f:
        f.write(paseo("plugin", "logs", "grokbot-bridge", check=False))
    order = {k: i for i, k in enumerate(["E1", "E2", "E3", "E4", "E5", "E6c", "E6a", "E7", "E7b", "E8", "E9", "E10", "all"])}
    table = sorted(rows.rows, key=lambda r: order.get(r[1].split()[0], 99))
    md = [f"# Evidence run {run}, {now()}", "", f"Plugin: {plugin}", "", "| Criterion | Scenario | Expected | Received | Result |", "| --- | --- | --- | --- | --- |"]
    md += [f"| {' | '.join(c.replace('|', '/') for c in r)} |" for r in table]
    path = f"{ROOT}/proof/{run}-table.md"
    open(path, "w").write("\n".join(md) + "\n")
    print("\n".join(md))
    note(run, f"evidence run ends: {sum(r[4] == 'PASS' for r in table)} PASS, {sum(r[4] == 'FAIL' for r in table)} FAIL; {path}")
    sys.exit(0 if all(r[4] == "PASS" for r in table) else 1)


def guarded(fn, name, run, rows, o):
    try:
        fn(run, rows, o)
    except Exception as error:
        note(run, f"{name} crashed: {error}")
        rows.add("-", f"{name} crashed", "-", str(error)[:300], False)


if __name__ == "__main__":
    main()

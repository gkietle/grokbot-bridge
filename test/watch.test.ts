import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveAgentStateBucket } from "@getpaseo/protocol/agent-state-bucket";
import { iso, snapshot, t0 } from "./agents.ts";
import { type AgentFacts, deliveryText, deriveJob, factsOf, type JobStatus, type JobView, statusBody, stalledMs, treeOf, type Turn } from "../shared/watch.ts";

const facts = (id: string, fields: Record<string, unknown> = {}) => factsOf(snapshot(id, fields))!;

test("an agent's state follows Paseo's state bucket where both apply", () => {
  const bucketOf = { needs_input: "needs_input", failed: "failed", running: "running", attention: "stopped", done: "stopped" } as const;
  const cases = [
    { status: "running" },
    { status: "idle" },
    { status: "idle", requiresAttention: true, attentionReason: "finished" },
    { status: "idle", pendingPermissions: [{ id: "p" }] },
    { status: "running", pendingPermissions: [{ id: "p" }] },
    { status: "idle", attentionReason: "permission" },
    { status: "idle", requiresAttention: true, attentionReason: "error" },
    { status: "idle", backgroundWork: { count: 1, runningCount: 1 } },
    { status: "closed" },
  ];
  for (const fields of cases) {
    const bucket = deriveAgentStateBucket({
      status: fields.status as "idle",
      pendingPermissionCount: (fields.pendingPermissions ?? []).length,
      requiresAttention: fields.requiresAttention,
      attentionReason: fields.attentionReason as "error",
      backgroundWork: fields.backgroundWork,
    });
    assert.equal(facts("a", fields).state, bucketOf[bucket], JSON.stringify(fields));
  }
});

test("an agent that settled with lastError has failed, also after its error was read or the daemon restarted", () => {
  // A used-up quota: the daemon leaves the agent idle with the error, and no attention once read.
  assert.equal(facts("a", { status: "idle", lastError: "usage limit reached" }).state, "failed");
  assert.equal(facts("a", { status: "closed", lastError: "quota" }).state, "failed");
  // Restored from storage after a restart: initializing, prompted before, no turn.
  assert.equal(facts("a", { status: "initializing", lastError: "quota" }).state, "failed");
  assert.equal(facts("a", { status: "initializing" }).state, "stopped");
  // A new agent starting its first turn is running.
  assert.equal(facts("a", { status: "initializing", lastUserMessageAt: null }).state, "running");
  assert.equal(facts("a", { status: "initializing", activeTurn: { turnId: "t1", startedAt: null } }).state, "running");
  // The daemon clears lastError when a turn starts, so a running agent is running.
  assert.equal(facts("a", { status: "running" }).state, "running");
});

test("the watch label counts only with a valid job id, and anything that is not a snapshot is skipped", () => {
  assert.equal(facts("a", { labels: { "grokbot.watch": "PER-27" } }).jobId, "PER-27");
  assert.equal(facts("a", { labels: { "grokbot.watch": "ticket:42.a_b" } }).jobId, "ticket:42.a_b");
  for (const bad of ["", "has space", "x".repeat(129), "ü", "__proto__", "constructor", "toString"]) assert.equal(facts("a", { labels: { "grokbot.watch": bad } }).jobId, null, bad);
  assert.equal(facts("a", { labels: { "paseo.parent-agent-id": "lead" } }).parentId, "lead");
  assert.equal(factsOf({ id: "a" }), null);
  assert.equal(factsOf(null), null);
});

const lead = (fields: Record<string, unknown> = {}) => facts("lead", { labels: { "grokbot.watch": "J" }, ...fields });
const child = (id: string, fields: Record<string, unknown> = {}, parent = "lead") => facts(id, { labels: { "paseo.parent-agent-id": parent }, ...fields });

function derive(agents: AgentFacts[], options: { turns?: Record<string, Turn>; previous?: JobStatus | null; now?: number } = {}) {
  const roots = agents.filter((agent) => agent.jobId === "J");
  return deriveJob(roots, treeOf(roots, agents), (id) => options.turns?.[id], options.previous ?? null, options.now ?? t0 + 1_000);
}
const completed: Turn = { turnId: "t1", state: "completed" };

test("a job is FINISHED only when the Lead and every descendant stopped", () => {
  assert.deepEqual(derive([lead({ status: "running" })]), { status: "RUNNING", childAgentId: null });
  // The Lead ended its turn and waits for a child: still running.
  assert.deepEqual(derive([lead(), child("c1", { status: "running" })], { turns: { lead: completed } }), { status: "RUNNING", childAgentId: null });
  // A grandchild counts too.
  assert.deepEqual(derive([lead(), child("c1"), child("g1", { status: "running" }, "c1")], { turns: { lead: completed } }), { status: "RUNNING", childAgentId: null });
  assert.deepEqual(derive([lead(), child("c1"), child("g1", {}, "c1")], { turns: { lead: completed } }), { status: "FINISHED", childAgentId: null });
  // An agent outside the tree changes nothing.
  assert.deepEqual(derive([lead(), facts("other", { status: "running" })], { turns: { lead: completed } }), { status: "FINISHED", childAgentId: null });
});

test("a child that asks for permission makes the job NEEDS_INPUT, naming the child", () => {
  assert.deepEqual(derive([lead({ status: "running" }), child("c1", { status: "running", pendingPermissions: [{ id: "p1" }] })]), { status: "NEEDS_INPUT", childAgentId: "c1" });
  assert.deepEqual(derive([lead({ status: "running", pendingPermissions: [{ id: "p1" }] })]), { status: "NEEDS_INPUT", childAgentId: null });
});

test("a Lead or child that settled with an error makes the job ERROR, never FINISHED", () => {
  // The Lead ran out of quota: an error at once, even with children still working.
  assert.deepEqual(derive([lead({ lastError: "usage limit" }), child("c1", { status: "running" })]), { status: "ERROR", childAgentId: null });
  // A child still holds its error when the tree stops.
  assert.deepEqual(derive([lead(), child("c1", { lastError: "quota" })], { turns: { lead: completed } }), { status: "ERROR", childAgentId: "c1" });
  // An archived child no longer counts.
  assert.deepEqual(derive([lead(), child("c1", { lastError: "quota", archivedAt: iso(t0) })], { turns: { lead: completed } }), { status: "FINISHED", childAgentId: null });
  assert.deepEqual(derive([lead()], { turns: { lead: { turnId: "t1", state: "failed" } } }), { status: "ERROR", childAgentId: null });
});

test("a canceled or archived Lead makes the job CANCELLED, but archiving an ended job reports nothing", () => {
  assert.deepEqual(derive([lead()], { turns: { lead: { turnId: "t1", state: "canceled" } } }), { status: "CANCELLED", childAgentId: null });
  // Started with no end seen: it ended while the plugin was off, and the Lead shows no error.
  assert.deepEqual(derive([lead()], { turns: { lead: { turnId: "t1", state: "started" } } }), { status: "FINISHED", childAgentId: null });
  assert.deepEqual(derive([lead({ archivedAt: iso(t0) })], { previous: "RUNNING" }), { status: "CANCELLED", childAgentId: null });
  assert.equal(derive([lead({ archivedAt: iso(t0) })], { previous: "FINISHED" }), null);
  assert.equal(derive([lead({ archivedAt: iso(t0) })], { previous: "ERROR" }), null);
});

test("a running job with no update from any of its agents for 30 minutes is STALLED", () => {
  const agents = [lead({ status: "running" }), child("c1", { status: "running" })];
  assert.equal(derive(agents, { now: t0 + stalledMs - 1 })?.status, "RUNNING");
  assert.equal(derive(agents, { now: t0 + stalledMs })?.status, "STALLED");
  const busyChild = [lead({ status: "running" }), child("c1", { status: "running", updatedAt: iso(t0 + 60_000) })];
  assert.equal(derive(busyChild, { now: t0 + stalledMs })?.status, "RUNNING");
});

test("a Lead that was never prompted reports nothing; one prompted before the watch began counts as FINISHED", () => {
  assert.equal(derive([lead({ lastUserMessageAt: null })]), null);
  assert.deepEqual(derive([lead()]), { status: "FINISHED", childAgentId: null });
});

test("a Lead prompted only by other agents is FINISHED once a turn of it completed, and reports nothing before", () => {
  // The daemon sets lastUserMessageAt only for a person's prompt.
  const byAgent = lead({ lastUserMessageAt: null, labels: { "grokbot.watch": "J", "paseo.parent-agent-id": "dispatcher" } });
  assert.equal(derive([byAgent]), null);
  assert.deepEqual(derive([byAgent], { turns: { lead: completed } }), { status: "FINISHED", childAgentId: null });
});

test("a Lead prompted only by other agents that the daemon reopens with no turn is not running once its turns show it ran", () => {
  // A new agent before its first turn and a stored one being reopened both show as initializing with no turn.
  const opening = (fields: Record<string, unknown> = {}) => lead({ status: "initializing", lastUserMessageAt: null, ...fields });
  assert.deepEqual(derive([opening()]), { status: "RUNNING", childAgentId: null });
  assert.deepEqual(derive([opening()], { turns: { lead: { turnId: "t1", state: "started" } } }), { status: "RUNNING", childAgentId: null });
  assert.deepEqual(derive([opening()], { turns: { lead: completed } }), { status: "FINISHED", childAgentId: null });
  assert.deepEqual(derive([opening({ lastError: "quota" })], { turns: { lead: completed } }), { status: "ERROR", childAgentId: null });
});

test("the body carries identifiers and the status only, optional fields left out", () => {
  const full = statusBody({ timestamp: iso(t0), id: "lead", runId: "t1", status: "NEEDS_INPUT", jobId: "J", serverId: "srv", workspaceId: "ws", childAgentId: "c1" });
  assert.equal(full, '{"event":"statusChange","timestamp":"2026-12-16T10:00:00.000Z","id":"lead","runId":"t1","status":"NEEDS_INPUT","jobId":"J","serverId":"srv","workspaceId":"ws","childAgentId":"c1"}');
  const bare = statusBody({ timestamp: iso(t0), id: "lead", runId: null, status: "FINISHED", jobId: "J", serverId: null, workspaceId: null, childAgentId: null });
  assert.deepEqual(JSON.parse(bare), { event: "statusChange", timestamp: iso(t0), id: "lead", status: "FINISHED", jobId: "J" });
});

const view = (status: JobStatus | null, state?: "pending" | "accepted" | "not_delivered" | "unconfirmed", reason?: string): JobView => ({
  jobId: "J",
  leadId: "lead",
  title: "Fix it",
  workspaceId: "ws",
  status,
  eventId: status && "e1",
  delivery: state ? { state, at: iso(t0), ...(reason && { reason }) } : null,
});

test("the job row says how the last report went", () => {
  assert.equal(deliveryText(view(null)), "Nothing reported yet.");
  assert.equal(deliveryText(view("RUNNING", "pending")), "RUNNING: sending…");
  assert.equal(deliveryText(view("RUNNING", "accepted")), "RUNNING: accepted at 10:00:00 UTC.");
  assert.equal(deliveryText(view("ERROR", "not_delivered", "1 try failed (HTTP 401)")), "ERROR: not delivered at 10:00:00 UTC, 1 try failed (HTTP 401).");
  assert.equal(deliveryText(view("ERROR", "unconfirmed", "3 tries failed (HTTP 503; HTTP 503; HTTP 503)")), "ERROR: unconfirmed at 10:00:00 UTC, 3 tries failed (HTTP 503; HTTP 503; HTTP 503).");
});

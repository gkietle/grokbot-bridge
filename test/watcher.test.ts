import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWatcher } from "../server/watch.ts";
import { type JobView, settleMs, stalledMs } from "../shared/watch.ts";
import { iso, snapshot, t0 } from "./agents.ts";
import { httpsWebhook } from "./webhook.ts";

const secret = "ab".repeat(32);
const folder = mkdtempSync(join(tmpdir(), "grokbot-bridge-watch-"));
let files = 0;
const freshFile = () => join(folder, `watch-${++files}.json`);
test.after(() => rmSync(folder, { recursive: true, force: true }));

// Paseo as the watcher sees it: the agent list and an agent's address. Reaching for anything else,
// such as answering a permission or prompting an agent, is recorded and fails the test.
// `held`: a read of the list without a subscription answers with the list as it was when asked,
// once `held` settles.
function fakePaseo(agents: Record<string, unknown>[], held?: Promise<void>) {
  const misuse: string[] = [];
  let observer: { update(message: unknown): void } | undefined;
  const only = <T extends object>(name: string, value: T): T =>
    new Proxy(value, {
      get(target, key) {
        if (typeof key === "symbol" || key === "then" || key in target) return Reflect.get(target, key);
        misuse.push(`${name}.${key}`);
        throw new Error(`the watcher used ${name}.${key}`);
      },
    });
  const page = () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { nextCursor: null } });
  const api = only("paseo", {
    agents: only("paseo.agents", {
      list: async (options: { subscribe?: object }) => {
        if (!options.subscribe) {
          const asked = page();
          await held;
          return asked;
        }
        return {
          ...page(),
          subscription: {
            subscribe(next: { snapshot(value: unknown): void; update(message: unknown): void }) {
              observer = next;
              // The SDK replays the first page at once.
              next.snapshot(page());
              return () => (observer = undefined);
            },
            release: async () => {},
          },
        };
      },
      ref: (id: string) => only("paseo.agents.ref()", { address: { serverId: "srv-1", agentId: id } }),
    }),
  });
  return {
    api: api as never,
    misuse,
    upsert: (agent: Record<string, unknown>) => observer?.update({ type: "agent_update", payload: { kind: "upsert", agent } }),
    remove: (agentId: string) => observer?.update({ type: "agent_update", payload: { kind: "remove", agentId } }),
  };
}

const until = async (done: () => boolean, what: string) => {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 8_000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 50));

function watcherFor(t: TestContext, options: { file?: string; url?: string; secret?: string | null; daemon?: number } = {}) {
  let clock = t0;
  const watcher = createWatcher({
    file: options.file ?? freshFile(),
    daemon: options.daemon ?? 1,
    readUrl: async () => options.url ?? "https://status.example/hook",
    readSecret: async () => (options.secret === undefined ? secret : options.secret),
    now: () => clock,
  });
  t.after(() => watcher.stop());
  return { watcher, advance: (ms: number) => (clock += ms), at: () => clock };
}

type Got = { url: string; headers: Record<string, string>; body: string };
const statuses = (got: Got[]) => got.map((post) => JSON.parse(post.body).status);

// The receiver's check: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
function verified(post: Got): boolean {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(post.headers["x-paseo-signature"] ?? "");
  return !!match && createHmac("sha256", secret).update(`${match[1]}.${post.body}`).digest("hex") === match[2];
}

const lead = (fields: Record<string, unknown> = {}) => snapshot("lead", { title: "Ship 0.3", workspaceId: "ws1", labels: { "grokbot.watch": "PER-27" }, ...fields });
const child = (id: string, fields: Record<string, unknown> = {}) => snapshot(id, { workspaceId: "ws1", labels: { "paseo.parent-agent-id": "lead" }, ...fields });

test("each job status reaches the webhook once, signed, with identifiers only, and the watcher never answers for anyone", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance, at } = watcherFor(t);
  const paseo = fakePaseo([lead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
  watcher.attach(paseo.api);
  await until(() => hook.got.length === 1, "RUNNING");
  const first = hook.got[0];
  assert.equal(first.url, "https://status.example/hook");
  assert.deepEqual(JSON.parse(first.body), { event: "statusChange", timestamp: iso(t0), id: "lead", runId: "turn-1", status: "RUNNING", jobId: "PER-27", serverId: "srv-1", workspaceId: "ws1" });
  assert.equal(first.headers["content-type"], "application/json");
  assert.equal(first.headers["x-webhook-event"], "statusChange");
  assert.match(first.headers["x-webhook-id"], /^[0-9a-f-]{36}$/);
  assert.ok(verified(first));

  watcher.evaluate();
  watcher.evaluate();
  await quiet();
  assert.equal(hook.got.length, 1);

  // A child the Lead made asks for permission, then a human answers it.
  paseo.upsert(child("c1", { status: "running", pendingPermissions: [{ id: "p1" }] }));
  await until(() => hook.got.length === 2, "NEEDS_INPUT");
  assert.equal(JSON.parse(hook.got[1].body).childAgentId, "c1");
  paseo.upsert(child("c1", { status: "running", updatedAt: iso(t0 + 1) }));
  await until(() => hook.got.length === 3, "RUNNING again");

  // The Lead ends its turn while the child works: still running.
  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(lead({ updatedAt: iso(t0 + 2) }));
  await quiet();
  assert.equal(hook.got.length, 3);

  // The child stops: FINISHED once the job held it for the settle time.
  paseo.upsert(child("c1", { updatedAt: iso(t0 + 3) }));
  advance(settleMs - 1);
  watcher.evaluate();
  await quiet();
  assert.equal(hook.got.length, 3);
  advance(1);
  watcher.evaluate();
  await until(() => hook.got.length === 4, "FINISHED");
  watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING", "NEEDS_INPUT", "RUNNING", "FINISHED"]);
  assert.equal(JSON.parse(hook.got[3].body).timestamp, iso(at()));
  assert.ok(hook.got.every(verified));
  assert.equal(new Set(hook.got.map((post) => post.headers["x-webhook-id"])).size, 4);
  assert.deepEqual(paseo.misuse, []);
});

test("an update that arrives while the list is read again is not undone by the older page", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  let answer = () => {};
  const paseo = fakePaseo([lead({ status: "running" })], new Promise<void>((resolve) => (answer = resolve)));
  watcher.attach(paseo.api);
  await until(() => hook.got.length === 1, "RUNNING");
  // 30 min without an update: the watcher reads the list again before it reports STALLED.
  advance(stalledMs);
  watcher.evaluate();
  // While that read is under way, the Lead ends its turn.
  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(lead({ updatedAt: iso(t0 + stalledMs) }));
  answer();
  await quiet();
  advance(settleMs);
  watcher.evaluate();
  await until(() => hook.got.length === 2, "the end of the job");
  assert.deepEqual(statuses(hook.got), ["RUNNING", "FINISHED"]);
});

test("a follow-up run that starts and ends between two looks still gets one FINISHED, with its own runId", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const { watcher, advance } = watcherFor(t, { file });
  const paseo = fakePaseo([lead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
  const reports = () => hook.got.map((post) => [JSON.parse(post.body).status, JSON.parse(post.body).runId]);
  const upTo = async (count: number) => {
    for (let waited = 0; hook.got.length < count && waited < 2_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  watcher.attach(paseo.api);
  watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await until(() => hook.got.length === 1, "RUNNING");
  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(lead({ updatedAt: iso(t0 + 1) }));
  advance(settleMs);
  watcher.evaluate();
  await until(() => hook.got.length === 2, "FINISHED of turn-1");

  // A follow-up prompt starts turn-2. The watcher has not seen the Lead running yet: no end report.
  watcher.turn("lead", { turnId: "turn-2", state: "started" });
  advance(settleMs);
  watcher.evaluate();
  await upTo(3);
  assert.deepEqual(reports(), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"]]);

  // Turn-2 ends before the watcher ever saw the Lead running.
  watcher.turn("lead", { turnId: "turn-2", state: "completed" });
  paseo.upsert(lead({ updatedAt: iso(t0 + 2), lastUserMessageAt: iso(t0 + 2) }));
  advance(settleMs);
  watcher.evaluate();
  await upTo(3);

  // Neither run gets a second FINISHED, also after a restart.
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  await watcher.stop();
  const again = watcherFor(t, { file });
  again.watcher.attach(fakePaseo([lead({ updatedAt: iso(t0 + 2), lastUserMessageAt: iso(t0 + 2) })]).api);
  await quiet();
  again.advance(settleMs);
  again.watcher.evaluate();
  await quiet();
  assert.deepEqual(reports(), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"], ["FINISHED", "turn-2"]]);
});

// A Lead another agent made and prompted: the daemon sets lastUserMessageAt only for a person's
// prompt, so it stays null in every snapshot of this Lead.
const agentLead = (fields: Record<string, unknown> = {}) =>
  lead({ lastUserMessageAt: null, labels: { "grokbot.watch": "PER-27", "paseo.parent-agent-id": "dispatcher" }, ...fields });
const runs = (got: Got[]) => got.map((post) => [JSON.parse(post.body).status, JSON.parse(post.body).runId]);
// Waits until the webhook got `count` reports, at most 2 s, and never fails: the assertion after it does.
const upTo = async (got: Got[], count: number) => {
  for (let waited = 0; got.length < count && waited < 2_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
};

test("a Lead prompted only by another agent gets one FINISHED per run, and none again after a plugin reload", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const { watcher, advance } = watcherFor(t, { file });
  const paseo = fakePaseo([agentLead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
  watcher.attach(paseo.api);
  watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await upTo(hook.got, 1);
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"]]);

  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(agentLead({ updatedAt: iso(t0 + 1) }));
  advance(settleMs);
  watcher.evaluate();
  await upTo(hook.got, 2);
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"]]);

  // The dispatcher sends a follow-up: turn-2 runs and ends.
  watcher.turn("lead", { turnId: "turn-2", state: "started" });
  paseo.upsert(agentLead({ status: "running", activeTurn: { turnId: "turn-2", startedAt: null }, updatedAt: iso(t0 + 2) }));
  await upTo(hook.got, 3);
  watcher.turn("lead", { turnId: "turn-2", state: "completed" });
  paseo.upsert(agentLead({ updatedAt: iso(t0 + 3) }));
  advance(settleMs);
  watcher.evaluate();
  await upTo(hook.got, 4);
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"], ["RUNNING", "turn-2"], ["FINISHED", "turn-2"]]);

  // The plugin reloads under the same daemon and finds the Lead idle.
  await watcher.stop();
  const again = watcherFor(t, { file });
  again.watcher.attach(fakePaseo([agentLead({ updatedAt: iso(t0 + 3) })]).api);
  await quiet();
  again.advance(settleMs);
  again.watcher.evaluate();
  await quiet();
  again.advance(settleMs);
  again.watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"], ["RUNNING", "turn-2"], ["FINISHED", "turn-2"]]);
});

test("a Lead another agent made reports nothing before its first run, then one FINISHED for that run", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  const paseo = fakePaseo([agentLead()]);
  watcher.attach(paseo.api);
  await quiet();
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), []);

  watcher.turn("lead", { turnId: "turn-1", state: "started" });
  paseo.upsert(agentLead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null }, updatedAt: iso(t0 + 1) }));
  await upTo(hook.got, 1);
  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(agentLead({ updatedAt: iso(t0 + 2) }));
  advance(settleMs);
  watcher.evaluate();
  await upTo(hook.got, 2);
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"]]);
});

test("a FINISHED Lead prompted only by another agent that the daemon reopens after a restart reports nothing again", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const before = watcherFor(t, { file });
  const paseo = fakePaseo([agentLead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
  before.watcher.attach(paseo.api);
  before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await upTo(hook.got, 1);
  before.watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(agentLead({ updatedAt: iso(t0 + 1) }));
  before.advance(settleMs);
  before.watcher.evaluate();
  await upTo(hook.got, 2);
  await before.watcher.stop();

  // After a daemon restart the Lead is listed closed; reopening it with no prompt shows it
  // initializing with no turn, then idle.
  const after = watcherFor(t, { file, daemon: 2 });
  const reopened = fakePaseo([agentLead({ status: "closed", updatedAt: iso(t0 + 1) })]);
  after.watcher.attach(reopened.api);
  await quiet();
  reopened.upsert(agentLead({ status: "initializing", updatedAt: iso(t0 + 2) }));
  await quiet();
  reopened.upsert(agentLead({ updatedAt: iso(t0 + 3) }));
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"]]);
});

test("a child the daemon reopens after a restart sends no second FINISHED", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const before = watcherFor(t, { file });
  const paseo = fakePaseo([agentLead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
  before.watcher.attach(paseo.api);
  before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await upTo(hook.got, 1);
  // The Lead starts a child, which runs one turn and stops; then the Lead's turn ends.
  paseo.upsert(child("c1", { status: "running", lastUserMessageAt: null, activeTurn: { turnId: "c-turn-1", startedAt: null }, updatedAt: iso(t0 + 1) }));
  before.watcher.turn("c1", { turnId: "c-turn-1", state: "started" });
  before.watcher.turn("c1", { turnId: "c-turn-1", state: "completed" });
  paseo.upsert(child("c1", { lastUserMessageAt: null, updatedAt: iso(t0 + 2) }));
  before.watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(agentLead({ updatedAt: iso(t0 + 3) }));
  before.advance(settleMs);
  before.watcher.evaluate();
  await upTo(hook.got, 2);
  await before.watcher.stop();

  // After a daemon restart both are listed closed; the child is reopened with no prompt.
  const after = watcherFor(t, { file, daemon: 2 });
  const reopened = fakePaseo([agentLead({ status: "closed", updatedAt: iso(t0 + 3) }), child("c1", { status: "closed", lastUserMessageAt: null, updatedAt: iso(t0 + 2) })]);
  after.watcher.attach(reopened.api);
  await quiet();
  reopened.upsert(child("c1", { status: "initializing", lastUserMessageAt: null, updatedAt: iso(t0 + 4) }));
  await quiet();
  reopened.upsert(child("c1", { lastUserMessageAt: null, updatedAt: iso(t0 + 5) }));
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  assert.deepEqual(runs(hook.got), [["RUNNING", "turn-1"], ["FINISHED", "turn-1"]]);
});

test("a child that wakes its Lead within the settle time does not make the job FINISHED", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  const paseo = fakePaseo([lead({ status: "running" }), child("c1", { status: "running" })]);
  watcher.attach(paseo.api);
  await until(() => hook.got.length === 1, "RUNNING");
  watcher.turn("lead", { turnId: "turn-1", state: "completed" });
  paseo.upsert(lead({ updatedAt: iso(t0 + 1) }));
  paseo.upsert(child("c1", { updatedAt: iso(t0 + 1) }));
  advance(5_000);
  // Paseo tells the Lead its child finished: a new turn.
  watcher.turn("lead", { turnId: "turn-2", state: "started" });
  paseo.upsert(lead({ status: "running", updatedAt: iso(t0 + 2) }));
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING"]);
});

test("STALLED goes out once, and only when Paseo's own agent list shows no change for 30 minutes", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  const listed = [lead({ status: "running" })];
  watcher.attach(fakePaseo(listed).api);
  await until(() => hook.got.length === 1, "RUNNING");
  // Paseo moves updatedAt on a timeline event without sending an update: only a new read sees it.
  listed[0] = lead({ status: "running", updatedAt: iso(t0 + 20 * 60_000) });
  advance(stalledMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING"]);
  // Nothing changes for 30 minutes after that.
  advance(20 * 60_000);
  watcher.evaluate();
  await until(() => hook.got.length === 2, "STALLED");
  watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING", "STALLED"]);
});

test("unlabeled agents never produce a report", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  const paseo = fakePaseo([snapshot("solo", { status: "running" }), snapshot("other", { lastError: "quota" })]);
  watcher.attach(paseo.api);
  await quiet();
  paseo.upsert(snapshot("solo", { updatedAt: iso(t0 + 1), pendingPermissions: [{ id: "p" }] }));
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.equal(hook.got.length, 0);
});

test("a job id that names an Object member is not watched and stops no other job", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher } = watcherFor(t);
  const named = (id: string) => snapshot(id, { status: "running", labels: { "grokbot.watch": id } });
  watcher.attach(fakePaseo([named("__proto__"), named("constructor"), named("toString"), lead({ status: "running" })]).api);
  await until(() => hook.got.length === 1, "RUNNING");
  watcher.evaluate();
  await quiet();
  assert.deepEqual(hook.got.map((post) => JSON.parse(post.body).jobId), ["PER-27"]);
  assert.equal(({} as Record<string, unknown>).leadIds, undefined);
});

test("a restart reports nothing already reported, then what changed while the daemon was down", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const before = watcherFor(t, { file });
  before.watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await until(() => hook.got.length === 1, "RUNNING");
  await before.watcher.stop();

  // Back up with the Lead still running: nothing new.
  const same = watcherFor(t, { file });
  same.watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  await quiet();
  same.watcher.evaluate();
  await quiet();
  assert.equal(hook.got.length, 1);
  await same.watcher.stop();

  // Back up under a new daemon process: the old one's restart cut the Lead's turn off.
  const after = watcherFor(t, { file, daemon: 2 });
  after.watcher.attach(fakePaseo([lead({ status: "initializing" })]).api);
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await until(() => hook.got.length === 2, "CANCELLED");
  assert.deepEqual(statuses(hook.got), ["RUNNING", "CANCELLED"]);
});

test("a turn that ended while only the plugin was down makes the job FINISHED, not CANCELLED", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const before = watcherFor(t, { file });
  before.watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await until(() => hook.got.length === 1, "RUNNING");
  await before.watcher.stop();

  // The plugin was turned off and on under the same daemon; the turn ended meanwhile.
  const after = watcherFor(t, { file });
  after.watcher.attach(fakePaseo([lead({ status: "idle" })]).api);
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await until(() => hook.got.length === 2, "FINISHED");
  assert.deepEqual(statuses(hook.got), ["RUNNING", "FINISHED"]);
});

test("a job that FINISHED while the plugin was off reports nothing more after a later daemon restart", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const before = watcherFor(t, { file });
  before.watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
  await until(() => hook.got.length === 1, "RUNNING");
  await before.watcher.stop();

  // The plugin was off while the turn ended; back on under the same daemon it reports FINISHED.
  const back = watcherFor(t, { file });
  back.watcher.attach(fakePaseo([lead({ status: "idle" })]).api);
  await quiet();
  back.advance(settleMs);
  back.watcher.evaluate();
  await until(() => hook.got.length === 2, "FINISHED");
  await back.watcher.stop();

  // A later daemon restart finds the Lead closed: the job ended long ago, nothing was cut off.
  const after = watcherFor(t, { file, daemon: 2 });
  after.watcher.attach(fakePaseo([lead({ status: "closed" })]).api);
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  after.advance(settleMs);
  after.watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING", "FINISHED"]);
});

test("a Lead with a used-up quota found after a restart makes the job ERROR, not FINISHED", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  watcher.attach(fakePaseo([lead({ status: "initializing", lastError: "You've hit your usage limit." })]).api);
  await quiet();
  advance(settleMs);
  watcher.evaluate();
  await until(() => hook.got.length === 1, "ERROR");
  assert.deepEqual(statuses(hook.got), ["ERROR"]);
});

test("an archived Lead makes the job CANCELLED once, and archiving after FINISHED reports nothing", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher, advance } = watcherFor(t);
  const paseo = fakePaseo([lead({ status: "running" })]);
  watcher.attach(paseo.api);
  await until(() => hook.got.length === 1, "RUNNING");
  paseo.remove("lead");
  advance(settleMs);
  watcher.evaluate();
  await until(() => hook.got.length === 2, "CANCELLED");
  advance(settleMs);
  watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(hook.got), ["RUNNING", "CANCELLED"]);

  const done = httpsWebhook(t, [200]);
  const second = watcherFor(t);
  const finished = fakePaseo([lead()]);
  second.watcher.turn("lead", { turnId: "t", state: "completed" });
  second.watcher.attach(finished.api);
  await quiet();
  second.advance(settleMs);
  second.watcher.evaluate();
  await until(() => done.got.length === 1, "FINISHED");
  finished.remove("lead");
  second.advance(settleMs);
  second.watcher.evaluate();
  await quiet();
  assert.deepEqual(statuses(done.got), ["FINISHED"]);
});

test("a report written but not sent before a crash goes out after the restart with the same id and body", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const file = freshFile();
  const body = '{"event":"statusChange","timestamp":"2026-12-16T10:00:00.000Z","id":"lead","status":"NEEDS_INPUT","jobId":"PER-27"}';
  const pending = { eventId: "11111111-2222-3333-4444-555555555555", status: "NEEDS_INPUT", body, delivery: { state: "pending", at: iso(t0) } };
  writeFileSync(file, JSON.stringify({ v: 1, jobs: { "PER-27": { leadIds: ["lead"], title: "Ship 0.3", workspaceId: "ws1", queue: [pending], last: null } }, turns: {} }));
  watcherFor(t, { file });
  await until(() => hook.got.length === 1, "the pending report");
  assert.equal(hook.got[0].body, body);
  assert.equal(hook.got[0].headers["x-webhook-id"], pending.eventId);
  assert.ok(verified(hook.got[0]));
  await until(() => JSON.parse(readFileSync(file, "utf8")).jobs["PER-27"].last?.delivery.state === "accepted", "the file to record it");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).jobs["PER-27"].queue, []);
});

async function firstReport(t: TestContext, replies: number[], options: { url?: string; secret?: string | null } = {}) {
  const hook = httpsWebhook(t, replies);
  const { watcher } = watcherFor(t, options);
  const views: JobView[][] = [];
  watcher.watch(undefined, async (jobs) => void views.push(jobs), new AbortController().signal);
  watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  await until(() => views.at(-1)?.[0]?.delivery?.state !== undefined && views.at(-1)?.[0]?.delivery?.state !== "pending", "the report to end");
  return { hook, watcher, view: views.at(-1)![0], views };
}

test("delivery follows Grok Build's rules: three tries on a timeout, network error or retryable status, none on a refusal or a redirect", async (t) => {
  const retried = await firstReport(t, [503, 200]);
  assert.equal(retried.hook.got.length, 2);
  assert.equal(retried.view.delivery?.state, "accepted");
  assert.equal(retried.hook.got[0].headers["x-webhook-id"], retried.hook.got[1].headers["x-webhook-id"]);
  assert.equal(retried.hook.got[0].body, retried.hook.got[1].body);
  assert.ok(retried.hook.got.every(verified));

  for (const refusal of [400, 401, 403, 404, 405, 410, 302]) {
    const refused = await firstReport(t, [refusal, 200]);
    assert.equal(refused.hook.got.length, 1, String(refusal));
    assert.equal(refused.view.delivery?.state, "not_delivered", String(refusal));
    assert.equal(refused.view.delivery?.reason, `1 try failed (HTTP ${refusal})`);
  }

  const busy = await firstReport(t, [429, 503, 500]);
  assert.equal(busy.hook.got.length, 3);
  assert.equal(busy.view.delivery?.state, "unconfirmed");
  assert.equal(busy.view.delivery?.reason, "3 tries failed (HTTP 429; HTTP 503; HTTP 500)");
});

test("a status try with no answer in 3 s is cut off and tried again with the same id", async (t) => {
  // The first try never gets an answer; the second gets 200 at once.
  const tries: { id: string; waited: number }[] = [];
  t.mock.method(globalThis, "fetch", (_input: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("x-webhook-id") ?? "";
    if (tries.length > 0) {
      tries.push({ id, waited: 0 });
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    const sent = Date.now();
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        tries.push({ id, waited: Date.now() - sent });
        reject(init.signal?.reason);
      });
    });
  });
  const { watcher } = watcherFor(t);
  watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  await until(() => tries.length === 2, "the second try");
  const [first, second] = tries;
  assert.ok(first.waited >= 2_900 && first.waited < 4_000, `the first try waited ${first.waited} ms`);
  assert.equal(second.id, first.id);
});

test("Resend posts the last report again with its id and body", async (t) => {
  const { hook, watcher, view, views } = await firstReport(t, [401, 200]);
  assert.equal(view.delivery?.state, "not_delivered");
  assert.deepEqual(await watcher.resend("PER-27"), { ok: true, message: `Resent RUNNING ${view.eventId}: accepted.` });
  assert.equal(hook.got.length, 2);
  assert.equal(hook.got[1].headers["x-webhook-id"], view.eventId);
  assert.equal(hook.got[1].body, hook.got[0].body);
  assert.equal(views.at(-1)![0].delivery?.state, "accepted");
  assert.deepEqual(await watcher.resend("nope"), { ok: false, message: "Nothing to resend: no report for this job was sent yet." });
});

test("without a status URL or a signing secret nothing is posted, and the job row says why", async (t) => {
  const noUrl = await firstReport(t, [200], { url: "" });
  assert.equal(noUrl.hook.got.length, 0);
  assert.deepEqual(noUrl.view.delivery && { state: noUrl.view.delivery.state, reason: noUrl.view.delivery.reason }, {
    state: "not_delivered",
    reason: "no status webhook URL is saved; set one in Settings > Plugins > Grok Bot bridge",
  });
  const plain = await firstReport(t, [200], { url: "http://status.example/hook" });
  assert.equal(plain.hook.got.length, 0);
  assert.match(String(plain.view.delivery?.reason), /not an https URL/);
  const noSecret = await firstReport(t, [200], { secret: null });
  assert.equal(noSecret.hook.got.length, 0);
  assert.equal(noSecret.view.delivery?.reason, "there is no signing secret yet; press Export in Settings > Plugins > Grok Bot bridge");
});

test("the app sees each job with its last report and no URL or secret; a workspace sees only its own", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const { watcher } = watcherFor(t);
  const all: JobView[][] = [];
  const mine: JobView[][] = [];
  const other: JobView[][] = [];
  const signal = new AbortController().signal;
  watcher.watch(undefined, async (jobs) => void all.push(jobs), signal);
  watcher.watch("ws1", async (jobs) => void mine.push(jobs), signal);
  watcher.watch("ws2", async (jobs) => void other.push(jobs), signal);
  watcher.attach(fakePaseo([lead({ status: "running" })]).api);
  await until(() => all.at(-1)?.[0]?.delivery?.state === "accepted", "the accepted report");
  const job = all.at(-1)![0];
  assert.deepEqual({ ...job, eventId: "e", delivery: { ...job.delivery, at: "a" } }, {
    jobId: "PER-27",
    leadId: "lead",
    title: "Ship 0.3",
    workspaceId: "ws1",
    status: "RUNNING",
    eventId: "e",
    delivery: { state: "accepted", at: "a" },
  });
  assert.equal(job.eventId, hook.got[0].headers["x-webhook-id"]);
  assert.deepEqual(mine.at(-1), all.at(-1));
  assert.deepEqual(other.at(-1), []);
  const pushed = JSON.stringify([all, mine, other]);
  assert.ok(!pushed.includes(secret) && !pushed.includes("status.example"));
});

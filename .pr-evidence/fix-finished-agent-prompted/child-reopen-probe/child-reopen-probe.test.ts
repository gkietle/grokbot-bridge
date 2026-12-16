// Throwaway probe, never committed. Copied into test/ of the /tmp clone to run, then deleted.
// A watched Lead and one child (labels paseo.parent-agent-id: "lead", lastUserMessageAt null) run and
// stop; then a daemon restart, and the child is reopened with no prompt. Records the webhook's
// (status, runId) list; asserts nothing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWatcher } from "../server/watch.ts";
import { settleMs } from "../shared/watch.ts";
import { iso, snapshot, t0 } from "./agents.ts";
import { httpsWebhook } from "./webhook.ts";

const secret = "ab".repeat(32);
const folder = mkdtempSync(join(tmpdir(), "grokbot-bridge-probe-"));
let files = 0;
const freshFile = () => join(folder, `watch-${++files}.json`);
test.after(() => rmSync(folder, { recursive: true, force: true }));

// fakePaseo, watcherFor, quiet, upTo, runs: copied verbatim from test/watcher.test.ts at 9771e02.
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
const runs = (got: Got[]) => got.map((post) => [JSON.parse(post.body).status, JSON.parse(post.body).runId]);
const upTo = async (got: Got[], count: number) => {
  for (let waited = 0; got.length < count && waited < 2_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
};

const userLead = (fields: Record<string, unknown> = {}) => snapshot("lead", { title: "Ship 0.3", workspaceId: "ws1", labels: { "grokbot.watch": "PER-27" }, ...fields });
const agentLead = (fields: Record<string, unknown> = {}) =>
  userLead({ lastUserMessageAt: null, labels: { "grokbot.watch": "PER-27", "paseo.parent-agent-id": "dispatcher" }, ...fields });
const child = (fields: Record<string, unknown> = {}) =>
  snapshot("c1", { workspaceId: "ws1", lastUserMessageAt: null, labels: { "paseo.parent-agent-id": "lead" }, ...fields });

for (const [name, lead] of [["user-prompted Lead", userLead], ["agent-prompted Lead", agentLead]] as const) {
  test(`probe: ${name}, child reopened with no prompt after a daemon restart`, async (t) => {
    const hook = httpsWebhook(t, [200]);
    const file = freshFile();
    const before = watcherFor(t, { file });
    const paseo = fakePaseo([lead({ status: "running", activeTurn: { turnId: "turn-1", startedAt: null } })]);
    before.watcher.attach(paseo.api);
    before.watcher.turn("lead", { turnId: "turn-1", state: "started" });
    await upTo(hook.got, 1);
    // The Lead starts a child; the child runs a turn and stops, then the Lead's turn ends.
    paseo.upsert(child({ status: "running", activeTurn: { turnId: "c-turn-1", startedAt: null }, updatedAt: iso(t0 + 1) }));
    before.watcher.turn("c1", { turnId: "c-turn-1", state: "started" });
    await quiet();
    before.watcher.turn("c1", { turnId: "c-turn-1", state: "completed" });
    paseo.upsert(child({ updatedAt: iso(t0 + 2) }));
    before.watcher.turn("lead", { turnId: "turn-1", state: "completed" });
    paseo.upsert(lead({ updatedAt: iso(t0 + 3) }));
    before.advance(settleMs);
    before.watcher.evaluate();
    await upTo(hook.got, 2);
    before.advance(settleMs);
    before.watcher.evaluate();
    await quiet();
    const beforeRestart = runs(hook.got);
    await before.watcher.stop();

    // Daemon restart: both listed closed; the child is reopened with no prompt.
    const after = watcherFor(t, { file, daemon: 2 });
    const reopened = fakePaseo([lead({ status: "closed", updatedAt: iso(t0 + 3) }), child({ status: "closed", updatedAt: iso(t0 + 2) })]);
    after.watcher.attach(reopened.api);
    await quiet();
    reopened.upsert(child({ status: "initializing", updatedAt: iso(t0 + 4) }));
    await quiet();
    reopened.upsert(child({ updatedAt: iso(t0 + 5) }));
    after.advance(settleMs);
    after.watcher.evaluate();
    await quiet();
    after.advance(settleMs);
    after.watcher.evaluate();
    await quiet();
    console.log(`PROBE ${name} | before restart: ${JSON.stringify(beforeRestart)} | all: ${JSON.stringify(runs(hook.got))} | misuse: ${JSON.stringify([...paseo.misuse, ...reopened.misuse])}`);
  });
}

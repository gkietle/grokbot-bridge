import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolContext, AgentToolResult } from "@getpaseo/plugin/server";
import { type Limit, rateLimit, sendTest, sendTool } from "../server/bridge.ts";
import { heldLine, heldText, holdOf, tableSource } from "../server/hold.ts";
import type { SettingsWithKey } from "../server/send.ts";
import { httpsWebhook } from "./webhook.ts";

const key = "key-that-must-not-leak";
const base: SettingsWithKey = { enabled: true, url: "", authHeader: "Authorization", botName: "Grok Bot", textMax: 2000, key };
const agent = { id: "agent-1", title: "Lead", workspaceId: "ws-1" };

const event = (fields: Record<string, unknown>) => JSON.stringify({ v: 1, id: "o/r#1/e1", say: "x", supersedes: null, ...fields });

async function send(url: string, text: string, input: Record<string, unknown> = {}, limit: Limit = rateLimit()) {
  const tool = sendTool("lead", base, async () => ({ ...base, url }), limit);
  const context = { agent, signal: new AbortController().signal } as unknown as AgentToolContext;
  return (await tool.execute({ reply: false, text, ...input }, context)) as AgentToolResult;
}

// The lines the plugin writes to its log while `run` runs.
async function logged(t: import("node:test").TestContext, run: () => Promise<unknown>) {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  t.mock.method(console, "error", (line: string) => lines.push(line));
  await run();
  return lines;
}

const postedEvents: [string, Record<string, unknown>][] = [
  ["decision question", { type: "decision", kind: "question" }],
  ["decision merge_l3", { type: "decision", kind: "merge_l3" }],
  ["decision with a state", { type: "decision", state: "opened" }],
  ["report done", { type: "report", state: "done" }],
  ["report failed", { type: "report", state: "failed" }],
  ["report blocked", { type: "report", state: "blocked" }],
  ["report pr_ready", { type: "report", state: "pr_ready" }],
  ["reply", { type: "reply", ref: "s20261208-1" }],
  ["applied", { type: "applied", ref: "o/r#1/e1" }],
];

for (const [name, fields] of postedEvents) {
  for (const reply of [true, false]) {
    test(`posted: ${name}, reply ${reply}`, async (t) => {
      const hook = httpsWebhook(t, [200]);
      const lines = await logged(t, async () => {
        const result = await send(hook.url, event(fields), { reply });
        assert.match(result.text ?? "", /^Accepted gb-/);
      });
      assert.equal(hook.got.length, 1);
      assert.ok(!lines.some((line) => line.includes(" held")), lines.join("\n"));
    });
  }
}

const heldEvents: [string, Record<string, unknown>, string][] = [
  ["report opened", { type: "report", state: "opened" }, "Held locally, not posted (type=report, state=opened)"],
  ["report handover", { type: "report", state: "handover" }, "Held locally, not posted (type=report, state=handover)"],
  ["ping", { type: "ping", say: "link check" }, "Held locally, not posted (type=ping)"],
];

for (const [name, fields, returned] of heldEvents) {
  for (const reply of [true, false]) {
    test(`held: ${name}, reply ${reply}: returns the text and logs one line`, async (t) => {
      const hook = httpsWebhook(t, [200]);
      let result: AgentToolResult | undefined;
      const lines = await logged(t, async () => {
        result = await send(hook.url, event(fields), { reply });
      });
      assert.equal(hook.got.length, 0);
      assert.equal(result?.isError, undefined);
      assert.equal(result?.text, returned);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /^grokbot-bridge: gb-\d{8}-\d{6}-[0-9a-f]{12} from agent-1 held, not posted \(event="o\/r#1\/e1" type=/);
      assert.ok(lines[0].includes(`type=${fields.type}`));
      if (fields.state) assert.ok(lines[0].includes(`state=${fields.state}`));
      assert.ok(!lines[0].includes(key) && !lines[0].includes(hook.url), lines[0]);
    });
  }
}

test("a held event does not count toward the rate limit", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const limit: Limit = () => assert.fail("counted");
  await logged(t, async () => {
    await send(hook.url, event({ type: "ping" }), {}, limit);
  });
});

test("a ping that names a supervisor message id is posted", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const lines = await logged(t, async () => {
    const result = await send(hook.url, event({ type: "ping", say: "re s20261208-13: still open?" }));
    assert.match(result.text ?? "", /^Accepted /);
  });
  assert.equal(hook.got.length, 1);
  assert.ok(!lines.some((line) => line.includes(" held")));
});

test("a held report that names a supervisor message id stays held", async (t) => {
  const hook = httpsWebhook(t, [200]);
  let text: string | undefined;
  await logged(t, async () => {
    text = (await send(hook.url, event({ type: "report", state: "opened", say: "after s20261208-13" }))).text;
  });
  assert.equal(hook.got.length, 0);
  assert.equal(text, "Held locally, not posted (type=report, state=opened)");
});

test("a ping's own text in state is never named in the result or the log", () => {
  const held = holdOf(event({ type: "ping", state: "x\nforged line" }));
  assert.deepEqual(held && { type: held.type, state: held.state }, { type: "ping", state: undefined });
  assert.equal(holdOf(event({ type: "ping", state: "done" }))?.state, "done");
});

test("text that is not a supervisor id does not save a ping", () => {
  for (const say of ["s2026120-13", "ps20261208-13", "s20261208-", "s20261208-13x", "S20261208-13"]) {
    assert.notEqual(holdOf(event({ type: "ping", say })), null, say);
  }
  assert.equal(holdOf(event({ type: "ping", say: "see (s20261208-1)." })), null);
});

test("a ping whose supervisor id follows a JSON escape posts", () => {
  const raw = (say: string) => `{"v":1,"id":"o/r#1/e1","type":"ping","say":"${say}"}`;
  for (const say of ["re:\\ns20261208-13", "re:\\ts20261208-13", "re:\\u0020s20261208-13", "re:\\rs20261208-13", "re:\\bs20261208-13", "re:\\fs20261208-13", "re:\\u000as20261208-13"]) {
    assert.equal(holdOf(raw(say)), null, say);
  }
  assert.equal(holdOf(event({ type: "ping", say: "re:\ns20261208-13" })), null);
  assert.equal(holdOf(event({ type: "ping", say: "re:\ts20261208-13" })), null);
  assert.equal(holdOf(event({ type: "ping", say: "re: s20261208-13" })), null);
  assert.equal(holdOf(event({ type: "ping", note: { list: ["x", "\ns20261208-13"] } })), null);
  assert.notEqual(holdOf(raw("re:\\ns20261208-13x")), null);
});

test("a held report with a supervisor id after an escape stays held", () => {
  assert.equal(holdOf(event({ type: "report", state: "opened", say: "re:\ns20261208-13" }))?.state, "opened");
});

const failOpen: [string, string][] = [
  ["not JSON", "hello, are you there?"],
  ["a JSON string", JSON.stringify("ping")],
  ["JSON null", "null"],
  ["a JSON array", "[1]"],
  ["JSON without type", JSON.stringify({ v: 1, id: "o/r#1/e1", say: "x" })],
  ["a type that is not a string", JSON.stringify({ v: 1, type: 7 })],
  ["an unknown type", event({ type: "note" })],
  ["a report with an unknown state", event({ type: "report", state: "paused" })],
  ["a report without a state", event({ type: "report" })],
  ["a report with a state that is not a string", event({ type: "report", state: 1 })],
  ["v 2 on a held event", JSON.stringify({ v: 2, id: "o/r#1/e1", type: "ping" })],
  ["v as a string", JSON.stringify({ v: "1", type: "ping" })],
  ["no v", JSON.stringify({ type: "report", state: "opened" })],
];

for (const [name, text] of failOpen) {
  test(`fail-open: ${name} is posted`, async (t) => {
    const hook = httpsWebhook(t, [200]);
    const lines = await logged(t, async () => {
      const result = await send(hook.url, text);
      assert.match(result.text ?? "", /^Accepted /);
    });
    assert.equal(hook.got.length, 1);
    assert.equal(JSON.parse(hook.got[0].body).text, text);
    assert.ok(!lines.some((line) => line.includes(" held")));
  });
}

test("fail-open: the Settings test message is posted", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await sendTest(async () => ({ ...base, url: hook.url }));
  assert.equal(result.ok, true);
  assert.equal(hook.got.length, 1);
  assert.equal(JSON.parse(hook.got[0].body).test, true);
  // Even its text, "ping", is not an event, and a ping event would not reach this path.
  assert.equal(holdOf("ping"), null);
});

test("fail-open: a classifier that throws posts", async (t) => {
  const hook = httpsWebhook(t, [200]);
  // A text whose JSON.parse result throws when read: a getter on `type`.
  t.mock.method(JSON, "parse", () => ({
    v: 1,
    get type(): string {
      throw new Error("boom");
    },
  }));
  assert.throws(() => holdOf("{}"), /boom/);
  const result = await send(hook.url, event({ type: "ping" }));
  assert.match(result.text ?? "", /^Accepted /);
  assert.equal(hook.got.length, 1);
});

test("fail-open: a log call that throws posts", async (t) => {
  const hook = httpsWebhook(t, [200]);
  t.mock.method(console, "log", (line: string) => {
    if (line.includes(" held")) throw new Error("log failed");
  });
  const result = await send(hook.url, event({ type: "report", state: "handover" }));
  assert.match(result.text ?? "", /^Accepted /);
  assert.equal(hook.got.length, 1);
});

test("no decision is held, whatever its fields", () => {
  for (const kind of ["question", "spec_l3", "merge_l3", "prod_go", "other", undefined]) {
    for (const state of ["opened", "handover", "done", undefined]) {
      assert.equal(holdOf(event({ type: "decision", kind, state })), null);
    }
  }
});

test("the table matches its source", () => {
  assert.match(tableSource, /supervisor\.md/);
  const classes: [string, string | undefined, boolean][] = [
    ["decision", undefined, false],
    ["report", "done", false],
    ["report", "failed", false],
    ["report", "blocked", false],
    ["report", "pr_ready", false],
    ["reply", undefined, false],
    ["applied", undefined, false],
    ["report", "opened", true],
    ["report", "handover", true],
    ["ping", undefined, true],
  ];
  for (const [type, state, held] of classes) {
    assert.equal(holdOf(event({ type, state })) !== null, held, `${type} ${state}`);
  }
});

test("the held text and line carry no more than the id, type and state", () => {
  assert.equal(heldText({ eventId: "a", type: "ping" }), "Held locally, not posted (type=ping)");
  const line = heldLine("p", "gb-1", "agent-1", { eventId: `x"\n${"y".repeat(200)}`, type: "report", state: "opened" });
  assert.ok(!line.includes("\n") && line.length < 200, line);
});

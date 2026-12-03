import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AgentToolContext, AgentToolResult, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import {
  agentInstructions,
  type Limit,
  type Message,
  newId,
  perAgentPerMinute,
  perHostPerMinute,
  rateLimit,
  sendTest,
  sendTool,
} from "../server/bridge.ts";
import { SendError } from "../server/send.ts";
import { protocolVersion, routineTemplate } from "../shared/routine.ts";
import { type BridgeSettings, bridgeSettings } from "../shared/settings.ts";
import { httpsWebhook } from "./webhook.ts";

const key = "key-that-must-not-leak";
const base: BridgeSettings = { enabled: true, url: "", key, header: "", botName: "Grok Bot", textMax: 200 };
const agent = { id: "agent-1", title: "Builder", workspaceId: "ws-1" };

async function send(
  settings: BridgeSettings | (() => Promise<BridgeSettings>),
  input: Record<string, unknown>,
  role: string | null = "builder",
  limit: Limit = rateLimit(),
) {
  const read = typeof settings === "function" ? settings : async () => settings;
  const tool = sendTool(role, base, read, limit);
  const context = { agent, signal: new AbortController().signal } as unknown as AgentToolContext;
  return (await tool.execute({ reply: true, ...input }, context)) as AgentToolResult;
}

// No result shown to an agent or the settings screen may carry the URL or the key.
function assertNoSecret(text: string | undefined, url: string) {
  assert.ok(text && !text.includes(url) && !text.includes(key), text);
}

test("newId is a timestamp and 12 random hex digits", () => {
  assert.match(newId(new Date("2026-12-03T09:08:07.123Z")), /^gb-20261203-090807-[0-9a-f]{12}$/);
});

test("10,000 ids made in the same second are unique", () => {
  const now = new Date("2026-12-03T09:08:07.123Z");
  const ids = Array.from({ length: 10_000 }, () => newId(now));
  assert.equal(new Set(ids).size, ids.length);
});

// What grokbot_send adds to a failure once the webhook was tried, so a late answer can be matched.
const unconfirmed = (reason: string, id: string, reply = true) =>
  `Unconfirmed: ${reason}. The webhook may still have accepted ${id} and woken the bot.` +
  (reply ? ` An answer starting "grokbot-bridge re ${id}" can then still arrive.` : "") +
  ` Before you repeat anything with consequences, ask the bot whether ${id} was handled.`;

test("grokbot_send posts a protocol v1 body with the sender", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await send({ ...base, url: hook.url }, { text: "hello" });
  assert.equal(result.isError, undefined);
  const body = JSON.parse(hook.got[0].body) as Message;
  assert.deepEqual(Object.keys(body), ["v", "id", "sentAt", "from", "reply", "text"]);
  assert.equal(body.v, 1);
  assert.match(body.id, /^gb-\d{8}-\d{6}-[0-9a-f]{12}$/);
  assert.ok(!Number.isNaN(Date.parse(body.sentAt)));
  assert.deepEqual(body.from, { agentId: "agent-1", title: "Builder", role: "builder", workspaceId: "ws-1" });
  assert.equal(body.reply, true);
  assert.equal(body.text, "hello");
  assert.equal(
    result.text,
    `Accepted ${body.id} by the webhook. That is not an answer: if the bot sends one, it comes later as a message whose first line is "grokbot-bridge re ${body.id}". ` +
      `If none comes, carry on; before you repeat anything with consequences, ask the bot whether ${body.id} was handled.`,
  );
  assert.doesNotMatch(result.text ?? "", /will arrive/);
  assert.equal(hook.got[0].url, hook.url);
  assert.equal(hook.got[0].headers.authorization, `Bearer ${key}`);
});

test("grokbot_send passes reply false", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await send({ ...base, url: hook.url }, { text: "done", reply: false }, null);
  const body = JSON.parse(hook.got[0].body) as Message;
  assert.deepEqual(Object.keys(body), ["v", "id", "sentAt", "from", "reply", "text"]);
  assert.equal(body.reply, false);
  assert.equal(body.from.role, null);
  assert.equal(result.text, `Accepted ${body.id} by the webhook.`);
});

test("every failure after the webhook was tried carries the message id", async (t) => {
  // One fetch stand-in for three concurrent sends: the text picks how each try fails.
  const ids = new Map<string, string>();
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Message;
    ids.set(body.text, body.id);
    if (body.text === "5xx") return new Response(null, { status: 503 });
    if (body.text === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  });
  const settings = { ...base, url: "https://hook.example/hook" };
  const [failed, timedOut, unreachable] = await Promise.all(["5xx", "timeout", "network"].map((text) => send(settings, { text })));
  const expected: [AgentToolResult, string, string][] = [
    [failed, "5xx", "3 tries failed (HTTP 503; HTTP 503; HTTP 503)"],
    [timedOut, "timeout", "3 tries failed (no answer in 8 s; no answer in 8 s; no answer in 8 s)"],
    [unreachable, "network", "3 tries failed (network error ECONNREFUSED; network error ECONNREFUSED; network error ECONNREFUSED)"],
  ];
  for (const [result, text, reason] of expected) {
    const id = ids.get(text) ?? "";
    assert.match(id, /^gb-\d{8}-\d{6}-[0-9a-f]{12}$/);
    assert.equal(result.isError, true);
    assert.equal(result.text, unconfirmed(reason, id));
    assertNoSecret(result.text, settings.url);
  }
});

test("grokbot_send refuses without sending when off, not configured or too long", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const cases: [BridgeSettings, string, RegExp][] = [
    [{ ...base, url: hook.url, enabled: false }, "hi", /^Not delivered: grokbot-bridge is turned off/],
    [{ ...base, url: "" }, "hi", /^Not delivered: grokbot-bridge is not configured/],
    [{ ...base, url: hook.url, key: "", header: "" }, "hi", /^Not delivered: grokbot-bridge is not configured/],
    [{ ...base, url: hook.url }, "x".repeat(201), /^Not delivered: text is 201 characters, the limit is 200\.$/],
  ];
  for (const [settings, text, expected] of cases) {
    const result = await send(settings, { text });
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", expected);
  }
  assert.equal(hook.got.length, 0);
});

test("grokbot_send and Send test refuse a webhook URL that is not https, without quoting it", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const expected = "Not delivered: the webhook URL is not an https URL; fix it in Settings > Plugins > Grok Bot bridge.";
  for (const url of ["http://hook.example/secret-path", "hook.example/secret-path", "https//hook.example/secret-path", "ftp://hook.example/secret-path"]) {
    const result = await send({ ...base, url }, { text: "hi" });
    assert.equal(result.text, expected);
    assert.deepEqual(await sendTest(async () => ({ ...base, url })), { ok: false, message: expected });
  }
  assert.equal(hook.got.length, 0);
});

test("grokbot_send reports a failed webhook without the URL or key", async (t) => {
  const hook = httpsWebhook(t, [401]);
  const result = await send({ ...base, url: hook.url }, { text: "hi" });
  assert.equal(result.isError, true);
  const { id } = JSON.parse(hook.got[0].body) as Message;
  assert.equal(result.text, `Not delivered: 1 try failed (HTTP 401). The webhook refused ${id}.`);
  assertNoSecret(result.text, hook.url);
});

test("an unconfirmed send promises no answer when reply is false, and a 4xx after a 5xx stays unconfirmed", async (t) => {
  // The bot never answers a message with reply false, so no answer is promised for it.
  const quietHook = httpsWebhook(t, [503]);
  const quiet = await send({ ...base, url: quietHook.url }, { text: "done", reply: false });
  const quietId = (JSON.parse(quietHook.got[0].body) as Message).id;
  assert.equal(quiet.text, unconfirmed("3 tries failed (HTTP 503; HTTP 503; HTTP 503)", quietId, false));
  assert.doesNotMatch(quiet.text ?? "", /answer/);
  t.mock.restoreAll();
  // The first try may have woken the bot, so the later refusal does not settle it.
  const mixedHook = httpsWebhook(t, [503, 409]);
  const mixed = await send({ ...base, url: mixedHook.url }, { text: "hi" });
  const mixedId = (JSON.parse(mixedHook.got[0].body) as Message).id;
  assert.equal(mixed.text, unconfirmed("2 tries failed (HTTP 503; HTTP 409)", mixedId));
});

test("grokbot_send hides the text of unexpected errors", async () => {
  const url = "https://hook.example/secret-path";
  const invalid = await send(async () => {
    throw new SendError("the grokbot-bridge settings are invalid");
  }, { text: "hi" });
  assert.equal(invalid.text, "Not delivered: the grokbot-bridge settings are invalid.");
  const unexpected = await send(async () => {
    const error = new Error(`cannot read ${url} with ${key}`);
    error.name = key;
    throw error;
  }, { text: "hi" });
  assert.equal(unexpected.text, "Not delivered: internal error.");
  assertNoSecret(unexpected.text, url);
});

test("a stored header with the secret in its name part stays out of results and logs", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => logged.push(line));
  const hook = httpsWebhook(t, [200]);
  const settings = { ...base, url: hook.url, key: "", header: `Bearer ${key}: x` };
  const result = await send(settings, { text: "hi" });
  // Refused before any POST, so the result carries no id and no talk of a late answer.
  assert.equal(result.text, "Not delivered: the header setting has an invalid header name.");
  assertNoSecret(result.text, hook.url);
  const test = await sendTest(async () => settings);
  assertNoSecret(test.message, hook.url);
  assert.ok(logged.length > 0 && logged.every((line) => !line.includes(key) && !line.includes(hook.url)));
  assert.equal(hook.got.length, 0);
});

test("the rate limit allows 6 sends a minute per agent and 30 from all agents", () => {
  assert.equal(perAgentPerMinute, 6);
  assert.equal(perHostPerMinute, 30);
  let now = 0;
  const limit = rateLimit(() => now);
  for (let i = 0; i < 6; i++) limit("a");
  assert.throws(() => limit("a"), { message: "rate limit, at most 6 messages a minute from one agent" });
  // A refused send does not count, and another agent is not held back.
  for (let i = 0; i < 6; i++) limit(`b${i % 2}`);
  now = 59_999;
  assert.throws(() => limit("a"), SendError);
  now = 60_000;
  limit("a");
  for (let i = 0; i < 29; i++) limit(`c${i}`);
  assert.throws(() => limit("d"), { message: "rate limit, at most 30 messages a minute from all agents" });
});

test("grokbot_send refuses a send over the rate limit without posting it", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const limit = rateLimit();
  for (let i = 0; i < perAgentPerMinute; i++) {
    assert.equal((await send({ ...base, url: hook.url }, { text: `m${i}` }, "builder", limit)).isError, undefined);
  }
  const over = await send({ ...base, url: hook.url }, { text: "one more" }, "builder", limit);
  assert.equal(over.isError, true);
  assert.equal(over.text, "Not delivered: rate limit, at most 6 messages a minute from one agent.");
  assert.equal(hook.got.length, perAgentPerMinute);
  // A send refused for its settings does not use up the limit.
  const fresh = rateLimit();
  for (let i = 0; i < 10; i++) await send({ ...base, url: "" }, { text: "hi" }, "builder", fresh);
  assert.equal((await send({ ...base, url: hook.url }, { text: "hi" }, "builder", fresh)).isError, undefined);
});

test("Send test posts a test message that wants no reply", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await sendTest(async () => ({ ...base, url: hook.url }));
  const body = JSON.parse(hook.got[0].body) as Message;
  assert.deepEqual(result, { ok: true, message: `Delivered test ${body.id} (1 try).` });
  assert.equal(body.v, 1);
  assert.equal(body.test, true);
  assert.equal(body.reply, false);
  assert.deepEqual(body.from, { agentId: null, title: "Settings test", role: null, workspaceId: null });
});

test("Send test explains a refusal or a failure without the URL or key", async (t) => {
  assert.deepEqual(await sendTest(async () => ({ ...base, enabled: false })), {
    ok: false,
    message: "Not delivered: grokbot-bridge is turned off in Settings > Plugins > Grok Bot bridge.",
  });
  const hook = httpsWebhook(t, [403]);
  const result = await sendTest(async () => ({ ...base, url: hook.url }));
  assert.deepEqual(result, { ok: false, message: "Not delivered: 1 try failed (HTTP 403)." });
  assertNoSecret(result.message, hook.url);
});

// Runs index.server.ts against a stand-in for Paseo's server context and returns its
// agent.open.before handler.
function openHook(settings: BridgeSettings) {
  let hook: ((input: { request: unknown }) => Promise<unknown>) | undefined;
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "r1", values: settings }) }),
    handle: () => {},
    addHook: (name: string, handler: typeof hook) => {
      if (name === "agent.open.before") hook = handler;
      return () => {};
    },
  };
  contribute(server as unknown as PluginServerContext);
  assert.ok(hook);
  return hook;
}

test("agents get grokbot_send and the instructions when they open; background agents do not", async () => {
  const hook = openHook({ ...base, url: "https://hook.example/hook" });
  const request = { agentId: "a1", background: false, labels: { role: "builder" }, tools: [], appendSystemPrompt: ["earlier"] };
  const opened = (await hook({ request })) as { tools: { name: string }[]; appendSystemPrompt: string[] };
  assert.deepEqual(
    opened.tools.map((tool) => tool.name),
    ["grokbot_send"],
  );
  assert.deepEqual(opened.appendSystemPrompt, ["earlier", agentInstructions("Grok Bot")]);
  assert.equal(await hook({ request: { ...request, background: true } }), undefined);
  assert.equal(await openHook({ ...base, enabled: false })({ request }), undefined);
});

// The quoted first lines a text names: the answer line is the only one left in protocol v1.
const firstLines = (text: string) => [...new Set(text.match(/"grokbot-bridge [^"]*"/g))];

test("the routine prompt speaks the version and fields the plugin sends", () => {
  assert.equal(protocolVersion, 1);
  assert.ok(routineTemplate.includes(`protocol v${protocolVersion}.`));
  const fields = "v, id, sentAt, from {agentId, title, role, workspaceId}, reply (true or false), test (optional), text.";
  assert.ok(routineTemplate.includes(`Body: ${fields}`));
  assert.ok(routineTemplate.includes('"grokbot-bridge re <id>"'));
  assert.deepEqual(firstLines(routineTemplate), ['"grokbot-bridge re <id>"']);
  assert.ok(routineTemplate.trimEnd().endsWith("Owner additions:"));
});

test("the routine prompt has rules 1 to 6 and says so where owner additions meet them", () => {
  const rules = routineTemplate.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.deepEqual(rules.map((line) => line.split(".")[0]), ["1", "2", "3", "4", "5", "6"]);
  assert.ok(routineTemplate.includes("Where they conflict with rules 1 to 6 or with Answering, those rules win."));
});

test("the routine prompt sets activeTurnBehavior to steer and never leaves it out", () => {
  assert.ok(routineTemplate.includes('send_agent_prompt to from.agentId, notifyOnFinish false, activeTurnBehavior "steer".'));
  assert.ok(routineTemplate.includes("Always set activeTurnBehavior: left out, it stops the agent's running turn."));
  assert.ok(routineTemplate.includes('Never use "queue": this connector rejects it.'));
  assert.ok(!routineTemplate.includes("not set"));
});

test("the routine prompt asks for a fast 2xx and records an id before the work", () => {
  assert.ok(routineTemplate.includes("must return HTTP 2xx as soon as it accepts the message, not after you finish."));
  assert.ok(routineTemplate.includes("Skipping a repeat is best effort"));
  assert.ok(routineTemplate.includes("after a network error, a timeout or an HTTP 5xx, at most three attempts in all."));
  assert.ok(routineTemplate.includes("record the id as handled now, before you start any work, so a repeated delivery of it is skipped."));
});

test("the routine prompt checks the version before the v1 fields", () => {
  const rule = (n: number) => routineTemplate.split("\n").find((line) => line.startsWith(`${n}. `)) ?? "";
  assert.match(rule(1), /not JSON, or v is missing/);
  assert.doesNotMatch(rule(1), /text/);
  assert.match(rule(2), /v is not 1/);
  assert.match(rule(3), /id or text is missing/);
});

test("agent instructions name the tool and the answer line, warn of a mid-turn answer, and do not trust a first line", () => {
  const text = agentInstructions("Ops Bot");
  assert.ok(text.includes("grokbot_send"));
  assert.ok(text.includes("Ops Bot, an external bot."));
  assert.ok(text.includes('"grokbot-bridge re <id>"'));
  assert.deepEqual(firstLines(text), ['"grokbot-bridge re <id>"']);
  assert.ok(text.includes("Such an answer can arrive while you are working"));
  assert.ok(text.includes("not proof of who sent a message"));
  assert.ok(!text.includes("Supervisor"));
  const tool = sendTool(null, { ...base, botName: "Ops Bot" }, async () => base, rateLimit());
  assert.ok(tool.description.includes("Ops Bot, an external bot,") && !tool.description.includes("Supervisor"));
  assert.ok(tool.description.includes("the plugin cannot see whether it does") && !tool.description.includes("will arrive"));
  assert.ok(tool.description.includes("which wakes the bot once it accepts the message") && !tool.description.includes("It wakes the bot"));
  assert.deepEqual(Object.keys((tool.input as unknown as { shape: object }).shape), ["text", "reply"]);
});

// The SDK has no storage that clients cannot read, so Key and Header stay in host settings, which
// every app allowed to manage the daemon receives; the listing and README must say so.
test("Key and Header stay in host settings, and the docs say every managing app receives them", () => {
  assert.equal(bridgeSettings.scope, "host");
  assert.deepEqual(Object.keys(bridgeSettings.schema.shape), ["enabled", "url", "key", "header", "botName", "textMax"]);
  for (const doc of ["README.md", "OVERVIEW.md"]) {
    const text = readFileSync(new URL(`../${doc}`, import.meta.url), "utf8");
    assert.ok(text.includes("every Paseo app connected to the daemon with the right to manage it receives them"), doc);
    assert.ok(!text.includes("sent only to the configured URL"), doc);
  }
});

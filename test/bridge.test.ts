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

test("newId is a timestamp and a random suffix", () => {
  assert.match(newId(new Date("2026-12-03T09:08:07.123Z")), /^gb-20261203-090807-[0-9a-f]{4}$/);
});

test("grokbot_send posts a protocol v1 body with the sender", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await send({ ...base, url: hook.url }, { text: "hello" });
  assert.equal(result.isError, undefined);
  const body = JSON.parse(hook.got[0].body) as Message;
  assert.deepEqual(Object.keys(body), ["v", "id", "sentAt", "from", "reply", "text"]);
  assert.equal(body.v, 1);
  assert.match(body.id, /^gb-\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.ok(!Number.isNaN(Date.parse(body.sentAt)));
  assert.deepEqual(body.from, { agentId: "agent-1", title: "Builder", role: "builder", workspaceId: "ws-1" });
  assert.equal(body.reply, true);
  assert.equal(body.text, "hello");
  assert.equal(result.text, `Delivered ${body.id}. An answer will arrive as a message starting "grokbot-bridge re ${body.id}".`);
  assert.equal(hook.got[0].url, hook.url);
  assert.equal(hook.got[0].headers.authorization, `Bearer ${key}`);
});

test("grokbot_send passes inReplyTo and reply false", async (t) => {
  const hook = httpsWebhook(t, [200]);
  const result = await send({ ...base, url: hook.url }, { text: "done", reply: false, inReplyTo: "bot-7" }, null);
  const body = JSON.parse(hook.got[0].body) as Message;
  assert.equal(body.reply, false);
  assert.equal(body.inReplyTo, "bot-7");
  assert.equal(body.from.role, null);
  assert.equal(result.text, `Delivered ${body.id}.`);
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
  assert.equal(result.text, "Not delivered: 1 try failed (HTTP 401).");
  assertNoSecret(result.text, hook.url);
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

test("the routine prompt speaks the version and fields the plugin sends", () => {
  assert.equal(protocolVersion, 1);
  assert.ok(routineTemplate.includes(`protocol v${protocolVersion}.`));
  const fields = "v, id, sentAt, from {agentId, title, role, workspaceId}, reply (true or false), inReplyTo";
  assert.ok(routineTemplate.includes(`Body: ${fields}`));
  assert.ok(routineTemplate.includes('"grokbot-bridge re <id>"'));
  assert.ok(routineTemplate.includes('"grokbot-bridge id=<your id>"'));
  assert.ok(routineTemplate.trimEnd().endsWith("Owner additions:"));
});

test("the routine prompt checks the version before the v1 fields", () => {
  const rule = (n: number) => routineTemplate.split("\n").find((line) => line.startsWith(`${n}. `)) ?? "";
  assert.match(rule(1), /not JSON, or v is missing/);
  assert.doesNotMatch(rule(1), /text/);
  assert.match(rule(2), /v is not 1/);
  assert.match(rule(3), /id or text is missing/);
});

test("agent instructions name the tool and both first lines, and do not trust a first line", () => {
  const text = agentInstructions("Ops Bot");
  assert.ok(text.includes("grokbot_send"));
  assert.ok(text.includes("Ops Bot, an external bot."));
  assert.ok(text.includes('"grokbot-bridge re <id>"'));
  assert.ok(text.includes('"grokbot-bridge id=<id>"'));
  assert.ok(text.includes("not proof of who sent a message"));
  assert.ok(!text.includes("Supervisor"));
  const tool = sendTool(null, { ...base, botName: "Ops Bot" }, async () => base, rateLimit());
  assert.ok(tool.description.includes("Ops Bot, an external bot,") && !tool.description.includes("Supervisor"));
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

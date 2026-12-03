import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolContext, AgentToolResult } from "@getpaseo/plugin/server";
import { agentInstructions, type Message, newId, sendTest, sendTool } from "../server/bridge.ts";
import { SendError } from "../server/send.ts";
import { protocolVersion, routineTemplate } from "../shared/routine.ts";
import type { BridgeSettings } from "../shared/settings.ts";
import { webhook } from "./webhook.ts";

const key = "key-that-must-not-leak";
const base: BridgeSettings = { enabled: true, url: "", key, header: "", botName: "Grok Bot", textMax: 200 };
const agent = { id: "agent-1", title: "Builder", workspaceId: "ws-1" };

async function send(settings: BridgeSettings | (() => Promise<BridgeSettings>), input: Record<string, unknown>, role: string | null = "builder") {
  const read = typeof settings === "function" ? settings : async () => settings;
  const tool = sendTool(role, base, read);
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

test("grokbot_send posts a protocol v1 body with the sender", async () => {
  const hook = await webhook([200]);
  try {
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
    assert.equal(hook.got[0].headers.authorization, `Bearer ${key}`);
  } finally {
    hook.close();
  }
});

test("grokbot_send passes inReplyTo and reply false", async () => {
  const hook = await webhook([200]);
  try {
    const result = await send({ ...base, url: hook.url }, { text: "done", reply: false, inReplyTo: "bot-7" }, null);
    const body = JSON.parse(hook.got[0].body) as Message;
    assert.equal(body.reply, false);
    assert.equal(body.inReplyTo, "bot-7");
    assert.equal(body.from.role, null);
    assert.equal(result.text, `Delivered ${body.id}.`);
  } finally {
    hook.close();
  }
});

test("grokbot_send refuses without sending when off, not configured or too long", async () => {
  const hook = await webhook([200]);
  try {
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
  } finally {
    hook.close();
  }
});

test("grokbot_send reports a failed webhook without the URL or key", async () => {
  const hook = await webhook([401]);
  try {
    const result = await send({ ...base, url: hook.url }, { text: "hi" });
    assert.equal(result.isError, true);
    assert.equal(result.text, "Not delivered: 1 try failed (HTTP 401).");
    assertNoSecret(result.text, hook.url);
  } finally {
    hook.close();
  }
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
  const hook = await webhook([200]);
  try {
    const settings = { ...base, url: hook.url, key: "", header: `Bearer ${key}: x` };
    const result = await send(settings, { text: "hi" });
    assert.equal(result.text, 'Not delivered: the header setting has an invalid header name.');
    assertNoSecret(result.text, hook.url);
    const test = await sendTest(async () => settings);
    assertNoSecret(test.message, hook.url);
    assert.ok(logged.length > 0 && logged.every((line) => !line.includes(key) && !line.includes(hook.url)));
    assert.equal(hook.got.length, 0);
  } finally {
    hook.close();
  }
});

test("Send test posts a test message that wants no reply", async () => {
  const hook = await webhook([200]);
  try {
    const result = await sendTest(async () => ({ ...base, url: hook.url }));
    const body = JSON.parse(hook.got[0].body) as Message;
    assert.deepEqual(result, { ok: true, message: `Delivered test ${body.id} (1 try).` });
    assert.equal(body.v, 1);
    assert.equal(body.test, true);
    assert.equal(body.reply, false);
    assert.deepEqual(body.from, { agentId: null, title: "Settings test", role: null, workspaceId: null });
  } finally {
    hook.close();
  }
});

test("Send test explains a refusal or a failure without the URL or key", async () => {
  assert.deepEqual(await sendTest(async () => ({ ...base, enabled: false })), {
    ok: false,
    message: "Not delivered: grokbot-bridge is turned off in Settings > Plugins > Grok Bot bridge.",
  });
  const hook = await webhook([403]);
  try {
    const result = await sendTest(async () => ({ ...base, url: hook.url }));
    assert.deepEqual(result, { ok: false, message: "Not delivered: 1 try failed (HTTP 403)." });
    assertNoSecret(result.message, hook.url);
  } finally {
    hook.close();
  }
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

test("agent instructions name the tool and both first lines", () => {
  const text = agentInstructions("Supervisor");
  assert.ok(text.includes("grokbot_send"));
  assert.ok(text.includes("Supervisor"));
  assert.ok(text.includes('"grokbot-bridge re <id>"'));
  assert.ok(text.includes('"grokbot-bridge id=<id>"'));
});

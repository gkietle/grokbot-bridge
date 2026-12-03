import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.ts";
import { agentInstructions } from "../server/bridge.ts";
import { readKey, secretPath, writeKey } from "../server/secret.ts";
import type { BridgeSettings } from "../shared/settings.ts";
import { httpsWebhook } from "./webhook.ts";

// Every test here stores its key under a fresh PASEO_HOME.
const home = mkdtempSync(join(tmpdir(), "grokbot-bridge-home-"));
process.env.PASEO_HOME = home;
const checkout = fileURLToPath(new URL("..", import.meta.url));

const secret = "secret-that-must-not-leak";
const url = "https://hook.example/hook";
const saved: BridgeSettings = { enabled: true, url, authHeader: "Authorization", botName: "Grok Bot", textMax: 200 };

type Handler = (input: unknown) => Promise<{ ok?: boolean; message?: string; revision?: string; saved?: boolean }>;
type Hook = (input: { request: unknown }) => Promise<unknown>;

// Runs index.server.ts against a stand-in for Paseo's server context.
function start(values: BridgeSettings, revision = "r1") {
  const state = { status: "ready", revision, values };
  const handlers = new Map<string, Handler>();
  let hook: Hook | undefined;
  const cleanup = () => {};
  const server = {
    registerSettings: () => ({ read: async () => state }),
    handle: (contract: { name: string }, handler: Handler) => handlers.set(contract.name, handler),
    addHook: (name: string, handler: Hook) => {
      if (name === "agent.open.before") hook = handler;
      return cleanup;
    },
  };
  const returned = contribute(server as unknown as PluginServerContext);
  assert.ok(hook);
  const rpc = (name: string, input: unknown) => handlers.get(name)!(input);
  return { state, hook, rpc, returned, cleanup };
}

const request = { agentId: "a1", purpose: "interactive", background: false, labels: { role: "builder" }, tools: [], appendSystemPrompt: ["earlier"] };

function resetKey() {
  rmSync(join(home, "grokbot-bridge"), { recursive: true, force: true });
}

// Every console line the test writes, to check that none carries the key.
function captureLogs(t: TestContext) {
  const lines: string[] = [];
  for (const method of ["log", "error", "warn", "info"] as const) t.mock.method(console, method, (...args: unknown[]) => lines.push(args.map(String).join(" ")));
  return lines;
}

test("the key file lives under PASEO_HOME, outside the checkout, readable by its owner only", async () => {
  resetKey();
  const { rpc } = start(saved);
  assert.deepEqual(await rpc("grokbot-bridge.set-key", { revision: "r1", url, key: ` ${secret} ` }), { ok: true, message: "Key saved for the saved URL." });
  const path = secretPath();
  assert.equal(path, join(home, "grokbot-bridge", "secret.json"));
  assert.ok(relative(checkout, path).startsWith(".."), path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "grokbot-bridge")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { url, key: secret });
});

test("secretPath falls back to ~/.paseo and expands ~/ in PASEO_HOME", () => {
  const user = process.env.HOME ?? "";
  assert.equal(secretPath({ HOME: user }), join(user, ".paseo", "grokbot-bridge", "secret.json"));
  assert.equal(secretPath({ PASEO_HOME: "~/p" }), join(user, "p", "grokbot-bridge", "secret.json"));
});

test("Save key refuses a stale revision, another URL, a saved URL that is not https and a bad key, and stores nothing", async (t) => {
  resetKey();
  const logged = captureLogs(t);
  const cases: [BridgeSettings, Record<string, string>, string][] = [
    [saved, { revision: "r0", url, key: secret }, "Not saved: the settings changed since this screen showed them; check the URL shown and try again."],
    [saved, { revision: "r1", url: "https://other.example/hook", key: secret }, "Not saved: the URL shown is not the saved URL; save the URL first, then the key."],
    [{ ...saved, url: "http://hook.example/hook" }, { revision: "r1", url: "http://hook.example/hook", key: secret }, "Not saved: save an https webhook URL first."],
    [{ ...saved, url: "" }, { revision: "r1", url: "", key: secret }, "Not saved: save an https webhook URL first."],
    [saved, { revision: "r1", url, key: "  " }, "Not saved: a key is 1 to 4096 printable ASCII characters."],
    [saved, { revision: "r1", url, key: `${secret}\nX-Other: y` }, "Not saved: a key is 1 to 4096 printable ASCII characters."],
    [saved, { revision: "r1", url, key: `${secret}ē` }, "Not saved: a key is 1 to 4096 printable ASCII characters."],
  ];
  for (const [values, input, message] of cases) {
    assert.deepEqual(await start(values).rpc("grokbot-bridge.set-key", input), { ok: false, message });
  }
  assert.equal(await readKey(), null);
  assert.ok(logged.every((line) => !line.includes(secret)));
});

test("no RPC result or log line carries the key", async (t) => {
  resetKey();
  const logged = captureLogs(t);
  httpsWebhook(t, [401]);
  const { rpc } = start(saved);
  const results = [
    await rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret }),
    await rpc("grokbot-bridge.key-status", {}),
    await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "Authorization" }),
  ];
  assert.deepEqual(results[1], { revision: "r1", saved: true });
  for (const text of [...results.map((result) => JSON.stringify(result)), ...logged]) assert.ok(!text.includes(secret), text);
});

test("the key counts only for the exact URL it was saved for", async () => {
  resetKey();
  await writeKey({ url, key: secret });
  assert.deepEqual(await start(saved).rpc("grokbot-bridge.key-status", {}), { revision: "r1", saved: true });
  assert.deepEqual(await start({ ...saved, url: "https://hook.example/hook2" }).rpc("grokbot-bridge.key-status", {}), { revision: "r1", saved: false });
  // An unchanged URL with non-ASCII characters keeps its key.
  const unicode = "https://hook.example/hook/ü";
  const { rpc } = start({ ...saved, url: unicode });
  assert.equal((await rpc("grokbot-bridge.set-key", { revision: "r1", url: unicode, key: secret })).ok, true);
  assert.deepEqual(await rpc("grokbot-bridge.key-status", {}), { revision: "r1", saved: true });
});

test("a damaged key file is an error that quotes nothing of it", async () => {
  resetKey();
  await writeKey({ url, key: secret });
  writeFileSync(secretPath(), `{"url": "${url}", "key": "${secret}"`);
  await assert.rejects(readKey(), (error: Error) => !error.message.includes(secret) && /save the key again/.test(error.message));
  const { hook } = start(saved);
  assert.equal(await hook({ request }), undefined);
});

test("Send test refuses a stale revision without posting", async (t) => {
  resetKey();
  await writeKey({ url, key: secret });
  const webhook = httpsWebhook(t, [200]);
  const { rpc } = start(saved, "r2");
  assert.deepEqual(await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "Authorization" }), {
    ok: false,
    message: "Not delivered: the settings changed since this screen showed them; check the URL shown and try again.",
  });
  assert.equal(webhook.got.length, 0);
});

test("Send test sends exactly one auth header, with the name shown on the screen", async (t) => {
  resetKey();
  await writeKey({ url, key: secret });
  const webhook = httpsWebhook(t, [200]);
  const { rpc } = start(saved);
  assert.equal((await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "Authorization" })).ok, true);
  assert.equal((await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "X-Automation-Key" })).ok, true);
  assert.deepEqual(webhook.got[0].headers, { "content-type": "application/json", authorization: `Bearer ${secret}` });
  assert.deepEqual(webhook.got[1].headers, { "content-type": "application/json", "x-automation-key": secret });
  assert.ok(webhook.got.every((got) => got.url === url));
  const refused = await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "Content-Type" });
  assert.equal(refused.ok, false);
  assert.equal(webhook.got.length, 2);
});

test("agents get grokbot_send and the instructions only while the bridge can send", async () => {
  resetKey();
  await writeKey({ url, key: secret });
  const { hook, returned, cleanup } = start(saved);
  assert.equal(returned, cleanup);
  const opened = (await hook({ request })) as { tools: { name: string }[]; appendSystemPrompt: string[] };
  assert.deepEqual(
    opened.tools.map((tool) => tool.name),
    ["grokbot_send"],
  );
  assert.deepEqual(opened.appendSystemPrompt, ["earlier", agentInstructions("Grok Bot")]);
  assert.ok(!JSON.stringify(opened).includes(secret));

  assert.equal(await hook({ request: { ...request, background: true } }), undefined);
  assert.equal(await hook({ request: { ...request, purpose: "history" } }), undefined);
  for (const values of [
    { ...saved, enabled: false },
    { ...saved, url: "" },
    { ...saved, url: "http://hook.example/hook" },
    { ...saved, url: "https://hook.example/other" },
    { ...saved, authHeader: "Content-Type" },
    { ...saved, authHeader: "Sec-Fetch-Mode" },
  ]) {
    assert.equal(await start(values).hook({ request }), undefined, JSON.stringify(values));
  }
  resetKey();
  assert.equal(await start(saved).hook({ request }), undefined);
});

test.after(() => rmSync(home, { recursive: true, force: true }));

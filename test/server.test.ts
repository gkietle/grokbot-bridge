import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "node:fs/promises";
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

type Handler = (input: unknown) => Promise<{ ok?: boolean; message?: string; revision?: string; saved?: boolean; exists?: boolean; error?: string }>;
type Hook = (input: { request: unknown }) => Promise<unknown>;

// Runs index.server.ts against a stand-in for Paseo's server context.
function start(values: BridgeSettings, revision = "r1") {
  const state = { status: "ready", revision, values };
  const handlers = new Map<string, Handler>();
  let hook: Hook | undefined;
  // The hooks added and not removed yet.
  const hooks = new Set<string>();
  const server = {
    registerSettings: () => ({ read: async () => state }),
    handle: (contract: { name: string }, handler: Handler) => handlers.set(contract.name, handler),
    addHook: (name: string, handler: Hook) => {
      if (name === "agent.open.before") hook = handler;
      hooks.add(name);
      return () => hooks.delete(name);
    },
  };
  const returned = contribute(server as unknown as PluginServerContext);
  assert.ok(hook);
  const rpc = (name: string, input: unknown) => handlers.get(name)!(input);
  return { state, hook, rpc, returned, hooks };
}

const request = { agentId: "a1", purpose: "interactive", background: false, labels: { role: "builder" }, tools: [], appendSystemPrompt: ["earlier"] };

function resetKey() {
  // A test may leave the folder without owner access.
  if (lstatSync(join(home, "grokbot-bridge"), { throwIfNoEntry: false })?.isDirectory()) chmodSync(join(home, "grokbot-bridge"), 0o700);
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

test("secretPath resolves PASEO_HOME as Paseo 0.19.0 does", () => {
  const user = homedir();
  assert.equal(secretPath({}), join(user, ".paseo", "grokbot-bridge", "secret.json"));
  assert.equal(secretPath({ PASEO_HOME: "~/p" }), join(user, "p", "grokbot-bridge", "secret.json"));
  assert.equal(secretPath({ PASEO_HOME: "~" }), join(user, "grokbot-bridge", "secret.json"));
  // Set but empty is not unset: path.resolve("") is the working directory.
  assert.equal(secretPath({ PASEO_HOME: "" }), join(process.cwd(), "grokbot-bridge", "secret.json"));
  assert.equal(secretPath({ PASEO_HOME: "rel/home" }), join(process.cwd(), "rel", "home", "grokbot-bridge", "secret.json"));
});

const folder = () => join(home, "grokbot-bridge");
const mode = (path: string) => statSync(path).mode & 0o777;

test("a key file or folder that others can read is set back to 600 and 700 before the key is used, with a log line", async (t) => {
  resetKey();
  const logged = captureLogs(t);
  mkdirSync(folder(), { mode: 0o755 });
  chmodSync(folder(), 0o755);
  writeFileSync(secretPath(), JSON.stringify({ url, key: secret }), { mode: 0o644 });
  chmodSync(secretPath(), 0o644);
  assert.deepEqual(await readKey(), { url, key: secret });
  assert.equal(mode(folder()), 0o700);
  assert.equal(mode(secretPath()), 0o600);
  assert.equal(logged.filter((line) => /could be read by other users/.test(line)).length, 2);
  assert.ok(logged.every((line) => !line.includes(secret)));
});

// Root opens anything, so these modes block nothing there.
const asRoot = process.getuid?.() === 0;

test("a key folder or file that lost owner bits is set back to 700 and 600, and Save key works again", { skip: asRoot }, async (t) => {
  const logged = captureLogs(t);
  for (const lost of [0o500, 0o600, 0o400]) {
    resetKey();
    await writeKey({ url, key: "old" });
    chmodSync(folder(), lost);
    assert.deepEqual(await start(saved).rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret }), { ok: true, message: "Key saved for the saved URL." }, lost.toString(8));
    assert.equal(mode(folder()), 0o700);
    assert.deepEqual(await readKey(), { url, key: secret });
  }
  resetKey();
  await writeKey({ url, key: secret });
  chmodSync(secretPath(), 0o400);
  assert.deepEqual(await readKey(), { url, key: secret });
  assert.equal(mode(secretPath()), 0o600);
  assert.ok(logged.every((line) => !line.includes(secret)));
});

// Runs the chmod a refusal names, as the owner would paste it into a shell.
function pasteChmod(message: string) {
  const command = /run "(chmod .*)" on the daemon host/.exec(message)?.[1];
  assert.ok(command, message);
  execFileSync("sh", ["-c", command]);
}

// A Paseo home whose path needs quoting in a shell.
function oddHome(t: TestContext) {
  const odd = join(home, "it's a home");
  mkdirSync(odd, { recursive: true });
  process.env.PASEO_HOME = odd;
  t.after(() => {
    process.env.PASEO_HOME = home;
    for (const path of [join(odd, "grokbot-bridge", "secret.json"), join(odd, "grokbot-bridge")]) {
      if (lstatSync(path, { throwIfNoEntry: false })) chmodSync(path, 0o700);
    }
    rmSync(odd, { recursive: true, force: true });
  });
  return { dir: join(odd, "grokbot-bridge"), file: join(odd, "grokbot-bridge", "secret.json") };
}

test("a key folder or file the daemon cannot open is refused with its path, both modes and a chmod that is safe to paste", { skip: asRoot }, async (t) => {
  const logged = captureLogs(t);
  const { dir, file } = oddHome(t);
  for (const lost of [0o300, 0o100, 0o000]) {
    await writeKey({ url, key: secret });
    chmodSync(dir, lost);
    const expected = `the key folder ${dir} has mode ${lost.toString(8).padStart(3, "0")} and needs 700; the daemon cannot open it; run "chmod 700 '${home}/it'\\''s a home/grokbot-bridge'" on the daemon host, then try again`;
    const error = await readKey().then(() => null, (thrown: Error) => thrown.message);
    assert.equal(error, expected);
    const { rpc, hook } = start(saved);
    assert.deepEqual(await rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret }), { ok: false, message: `Not saved: ${error}.` });
    assert.deepEqual(await rpc("grokbot-bridge.key-status", {}), { revision: "r1", saved: false, error });
    assert.equal(await hook({ request }), undefined);
    // Pasting the command the message names is enough.
    pasteChmod(error!);
    assert.equal(mode(dir), 0o700);
    assert.deepEqual(await readKey(), { url, key: secret });
  }
  // A file without read access: the same advice for reads, and Save key replaces it.
  await writeKey({ url, key: "old" });
  chmodSync(file, 0o000);
  const error = await readKey().then(() => null, (thrown: Error) => thrown.message);
  assert.match(error ?? "", /^the key file .* has mode 000 and needs 600; the daemon cannot open it; run "chmod 600 '.*'" on the daemon host, then try again$/);
  pasteChmod(error!);
  assert.deepEqual(await readKey(), { url, key: "old" });
  chmodSync(file, 0o000);
  assert.equal((await start(saved).rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret })).ok, true);
  assert.deepEqual(await readKey(), { url, key: secret });
  assert.equal(mode(file), 0o600);
  assert.ok(logged.every((line) => !line.includes(secret)));
});

test("a key folder whose mode the daemon cannot change is refused with its path, both modes and the chmod, also by Save key", async (t) => {
  resetKey();
  await writeKey({ url, key: secret });
  chmodSync(folder(), 0o755);
  // A read-only file system, say: the descriptor opens, the mode change fails.
  const handle = await open(folder(), "r");
  const proto = Object.getPrototypeOf(handle) as { chmod(mode: number): Promise<void> };
  await handle.close();
  t.mock.method(proto, "chmod", async () => {
    throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
  });
  const expected = `the key folder ${folder()} has mode 755 and needs 700; the daemon could not change it (EROFS); run "chmod 700 '${folder()}'" on the daemon host, then try again`;
  await assert.rejects(readKey(), { message: expected });
  const { rpc, hook } = start(saved);
  assert.deepEqual(await rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret }), { ok: false, message: `Not saved: ${expected}.` });
  assert.deepEqual(await rpc("grokbot-bridge.key-status", {}), { revision: "r1", saved: false, error: expected });
  assert.equal(await hook({ request }), undefined);
  t.mock.restoreAll();
  chmodSync(folder(), 0o700);
});

test("a key folder or file of another user is refused, and the screen and the agent-open hook say so", async (t) => {
  resetKey();
  await writeKey({ url, key: secret });
  const logged = captureLogs(t);
  t.mock.method(process as unknown as { getuid(): number }, "getuid", () => (process.geteuid?.() ?? 0) + 4242);
  await assert.rejects(readKey(), /^Error: the saved key is not safe to use \(its folder belongs to another user\); delete the grokbot-bridge folder/);
  const { rpc, hook } = start(saved);
  const status = await rpc("grokbot-bridge.key-status", {});
  assert.equal(status.saved, false);
  assert.match(String((status as { error?: string }).error), /^the saved key is not safe to use \(its folder belongs to another user\)/);
  assert.equal(await hook({ request }), undefined);
  assert.ok(logged.some((line) => /opens without grokbot_send: the saved key is not safe to use/.test(line)));
});

test("a linked key folder is refused on read and on save, and its target keeps its mode and contents", async () => {
  resetKey();
  const elsewhere = mkdtempSync(join(home, "elsewhere-"));
  chmodSync(elsewhere, 0o755);
  writeFileSync(join(elsewhere, "secret.json"), JSON.stringify({ url, key: "other" }));
  symlinkSync(elsewhere, folder());
  await assert.rejects(readKey(), /not safe to use \(its folder is a link\)/);
  const saving = await start(saved).rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret });
  assert.equal(saving.ok, false);
  assert.match(String(saving.message), /^Not saved: the saved key is not safe to use \(its folder is a link\)/);
  assert.equal(mode(elsewhere), 0o755);
  assert.deepEqual(JSON.parse(readFileSync(join(elsewhere, "secret.json"), "utf8")), { url, key: "other" });
  rmSync(elsewhere, { recursive: true, force: true });
});

test("a linked or non-regular key file is refused on read and on save, a hard-linked one on read, and the other file keeps its mode and contents", async () => {
  resetKey();
  const outside = join(home, "outside.json");
  writeFileSync(outside, JSON.stringify({ url, key: "outside" }), { mode: 0o644 });
  chmodSync(outside, 0o644);
  mkdirSync(folder(), { mode: 0o700 });
  symlinkSync(outside, secretPath());
  await assert.rejects(readKey(), /not safe to use \(its file is a link\)/);
  const saving = await start(saved).rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret });
  assert.match(String(saving.message), /^Not saved: the saved key is not safe to use \(its file is a link\)/);
  assert.ok(lstatSync(secretPath()).isSymbolicLink());
  // A second name for the file would get the mode change too.
  rmSync(secretPath());
  linkSync(outside, secretPath());
  await assert.rejects(readKey(), /not safe to use \(its file has another name \(a hard link\)\)/);
  assert.equal(mode(outside), 0o644);
  assert.deepEqual(JSON.parse(readFileSync(outside, "utf8")), { url, key: "outside" });
  rmSync(outside);
  resetKey();
  mkdirSync(secretPath(), { recursive: true });
  await assert.rejects(readKey(), /not safe to use \(its file is not a real file\)/);
  assert.match(String((await start(saved).rpc("grokbot-bridge.set-key", { revision: "r1", url, key: secret })).message), /its file is not a real file/);
});

test("reads that meet saves from another process never report a damaged, linked or unsafe key", async () => {
  resetKey();
  await writeKey({ url, key: secret });
  // Atomic replacements as writeKey makes them, from a second process, so they really overlap the reads.
  const writer = spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs"); const [target, text] = process.argv.slice(1); const end = Date.now() + 1500;
       for (let i = 0; Date.now() < end; i++) { const temp = target + "." + i + ".tmp"; fs.writeFileSync(temp, text, { mode: 0o600 }); fs.renameSync(temp, target); }`,
      secretPath(),
      `${JSON.stringify({ url, key: secret })}\n`,
    ],
    { stdio: "ignore" },
  );
  const done = new Promise((resolve) => writer.on("exit", resolve));
  let reads = 0;
  while (writer.exitCode === null) {
    assert.deepEqual(await readKey(), { url, key: secret });
    reads++;
  }
  await done;
  assert.ok(reads > 100, String(reads));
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
    // Only the stale refusal offers Reload on the screen.
    const stale = input.revision === "r0" ? { stale: true } : {};
    assert.deepEqual(await start(values).rpc("grokbot-bridge.set-key", input), { ok: false, message, ...stale });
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
  const { hook, rpc } = start(saved);
  assert.equal(await hook({ request }), undefined);
  // The screen names the damaged file instead of blaming the connection.
  assert.deepEqual(await rpc("grokbot-bridge.key-status", {}), {
    revision: "r1",
    saved: false,
    error: "the saved key file is damaged; save the key again in Settings > Plugins > Grok Bot bridge",
  });
});

test("Send test refuses a stale revision without posting", async (t) => {
  resetKey();
  await writeKey({ url, key: secret });
  const webhook = httpsWebhook(t, [200]);
  const { rpc } = start(saved, "r2");
  assert.deepEqual(await rpc("grokbot-bridge.test", { revision: "r1", authHeader: "Authorization" }), {
    ok: false,
    message: "Not delivered: the settings changed since this screen showed them; check the URL shown and try again.",
    stale: true,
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
  const { hook, returned, hooks } = start(saved);
  assert.ok(hooks.has("agent.open.before"));
  await returned();
  assert.equal(hooks.size, 0);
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
  // A stored key that breaks the Save key rule gives no tool either, also one Headers would take,
  // and the screen counts it as not saved, so Send test stays off and the hint says to save it again.
  for (const bad of [`${secret}\nX-Other: y`, `${secret}\x01`, `${secret}\x7f`, `${secret}ē`, `${secret} `]) {
    await writeKey({ url, key: bad });
    const { hook, rpc } = start(saved);
    assert.equal(await hook({ request }), undefined, JSON.stringify(bad));
    const status = (await rpc("grokbot-bridge.key-status", {})) as { saved: boolean; error?: string };
    assert.equal(status.saved, false, JSON.stringify(bad));
    assert.match(String(status.error), /^the saved key cannot be sent \(.*\); save the key again in Settings > Plugins > Grok Bot bridge$/);
    assert.ok(!String(status.error).includes(secret));
  }
  resetKey();
  assert.equal(await start(saved).hook({ request }), undefined);
});

test("the status signing secret is made, exported and replaced in files only the daemon's user can read, and never leaves them", async (t) => {
  resetKey();
  const logged = captureLogs(t);
  const { rpc } = start(saved);
  const stored = join(folder(), "status-secret.json");
  const exported = join(folder(), "status-signing-secret.txt");
  assert.deepEqual(await rpc("grokbot-bridge.status-secret", { action: "status" }), { exists: false });
  const first = await rpc("grokbot-bridge.status-secret", { action: "export" });
  const secret = (JSON.parse(readFileSync(stored, "utf8")) as { secret: string }).secret;
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(exported, "utf8"), `${secret}\n`);
  assert.equal(mode(stored), 0o600);
  assert.equal(mode(exported), 0o600);
  assert.deepEqual(first, {
    exists: true,
    message: `The signing secret is in ${exported}, readable by the daemon's user only. Register it with the receiver, then delete the file.`,
  });
  // Export again: the same secret.
  rmSync(exported);
  await rpc("grokbot-bridge.status-secret", { action: "export" });
  assert.equal(readFileSync(exported, "utf8"), `${secret}\n`);
  const replaced = await rpc("grokbot-bridge.status-secret", { action: "replace" });
  const next = (JSON.parse(readFileSync(stored, "utf8")) as { secret: string }).secret;
  assert.notEqual(next, secret);
  assert.equal(readFileSync(exported, "utf8"), `${next}\n`);
  assert.match(String(replaced.message), /^A new signing secret, which the receiver must now use, is in /);
  assert.deepEqual(await rpc("grokbot-bridge.status-secret", { action: "status" }), { exists: true });
  // A damaged file is refused without quoting it, and Replace makes a good one.
  writeFileSync(stored, `{"secret":"${next.slice(0, 10)}`);
  assert.deepEqual(await rpc("grokbot-bridge.status-secret", { action: "export" }), {
    exists: false,
    error: "the status signing secret file is damaged; press Replace for it in Settings > Plugins > Grok Bot bridge.",
  });
  assert.equal((await rpc("grokbot-bridge.status-secret", { action: "replace" })).exists, true);
  const answers = JSON.stringify([first, replaced]);
  for (const value of [secret, next]) {
    assert.ok(!answers.includes(value));
    assert.ok(logged.every((line) => !line.includes(value)));
  }
});

test.after(() => rmSync(home, { recursive: true, force: true }));

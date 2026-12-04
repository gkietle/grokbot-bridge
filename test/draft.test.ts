import assert from "node:assert/strict";
import { test } from "node:test";
import { draftValues, keyAndTestRows, type RowsInput, testOutcome } from "../client/draft.ts";
import { type BridgeSettings, bridgeSettings, headerNameProblem, urlProblem } from "../shared/settings.ts";

const saved: BridgeSettings = { enabled: true, url: "https://bot.example/hook/1", authHeader: "Authorization", botName: "Grok Bot", textMax: 8000 };

test("an untouched form stores exactly the saved values, also for a URL with non-ASCII characters", () => {
  assert.deepEqual(draftValues(saved, {}), saved);
  for (const url of ["https://bot.example/hook/ü", "https://bücher.example/hook", " https://bot.example/x ", ""]) {
    const values = { ...saved, url, botName: "  " };
    assert.deepEqual(draftValues(values, {}), values, url);
    // Typed back to the same text, the field is clean again.
    assert.deepEqual(draftValues(values, { url }), { ...values, url: url.trim() }, url);
  }
});

test("the draft trims text, falls back to the default bot name and reads Message length as a number", () => {
  const next = draftValues(saved, { url: " https://bot.example/2 ", authHeader: " X-Automation-Key ", botName: "  ", textMax: "250", enabled: false });
  assert.deepEqual(next, { enabled: false, url: "https://bot.example/2", authHeader: "X-Automation-Key", botName: "Grok Bot", textMax: 250 });
  assert.ok(Number.isNaN(draftValues(saved, { textMax: "abc" }).textMax));
});

test("urlProblem takes an https URL with an ASCII host and nothing a reader could mistake for another host", () => {
  for (const url of [
    "https://bot.example/hook/1",
    "https://bot.example",
    "https://BOT.example.:8443/a/b?x=1&y=%20",
    "https://127.0.0.1/hook",
    "https://bot.example/hook/ü?q=日本",
    "https://bot.example/a@b",
    "https://bot.example:8443/hook/😀",
  ]) {
    assert.equal(urlProblem(url), null, url);
  }
  for (const url of [
    "",
    "http://bot.example/hook",
    "https//bot.example/hook",
    "bot.example/hook",
    "https://user@bot.example/hook",
    "https://user:pass@bot.example/hook",
    "https://evil.example\\@bot.example/hook",
    "https://evil.example\t@bot.example/hook",
    "https://bot.exa mple/hook",
    "https://bücher.example/hook",
    "https://bot.example/hook#frag",
    "https://bot.example:0/hook",
    "https://bot.example:65536/hook",
    "https://bot.example/a b",
    "https://bot.example/%zz",
    "https://-bot.example/",
    " https://bot.example/hook",
    "https://[::1]:8443/hook",
    "https://[:::]/",
    "https://999.999.999.999/",
    "https://256.1.1.1/",
    "https://1.2.3/",
    "https://01.2.3.4/",
    "https://0x7f.0.0.1/",
    "https://2130706433/",
    "https://a.1/",
    "https://example.0x/",
    "https://xn--zz/",
    "https://XN--a.example/",
    "https://127.0.0.1:25/hook",
    "https://bot.example:6667/hook",
    "https://bot.example:10080/hook",
    "https://bot.example/hook\uD800",
    "https://bot.example/hook\uDC00x",
  ]) {
    assert.ok(urlProblem(url), url);
  }
});

test("every URL urlProblem takes parses, and goes to the host it shows", () => {
  for (const url of ["https://bot.example/a@evil.example", "https://bot.example?@evil.example", "https://bot.example:8443/x", "https://BOT.example./x"]) {
    assert.equal(urlProblem(url), null, url);
    assert.equal(new URL(url).hostname.replace(/\.$/, ""), "bot.example", url);
  }
  const labels = ["a", "1", "01", "255", "256", "0x", "0x7f", "1e3", "xn--a", "a-b", "b"];
  for (const a of labels) {
    for (const b of labels) {
      for (const host of [`${a}.${b}`, `${a}.${b}.${a}.${b}`, a]) {
        const url = `https://${host}/p`;
        if (urlProblem(url) === null) assert.equal(new URL(url).hostname, host.toLowerCase(), url);
      }
    }
  }
});

test("headerNameProblem takes a header name the plugin can send", () => {
  for (const name of ["Authorization", "authorization", "X-Automation-Key", "X-Api-Key"]) assert.equal(headerNameProblem(name), null, name);
  for (const name of ["", "X Key", "X-Key:", "Bearer abc: x", "Content-Type", "content-length", "Host", "Transfer-Encoding", "Sec-Fetch-Mode", "Proxy-Authorization", "Origin", "Cookie", "__proto__", "__PROTO__", "Ä"]) {
    assert.ok(headerNameProblem(name), name);
  }
});

test("version 2 settings drop the Key and Header of version 1", async () => {
  assert.equal(bridgeSettings.version, 2);
  assert.deepEqual(Object.keys(bridgeSettings.schema.shape), ["enabled", "url", "authHeader", "botName", "textMax"]);
  const v1 = { enabled: false, url: "https://bot.example/hook", key: "old-secret", header: "X-Old: old-secret", botName: "Ops", textMax: 500 };
  const migrated = await bridgeSettings.migrate?.(v1, 1);
  assert.ok(!JSON.stringify(migrated).includes("old-secret"));
  assert.deepEqual(bridgeSettings.schema.parse(migrated), { enabled: false, url: "https://bot.example/hook", authHeader: "Authorization", botName: "Ops", textMax: 500 });
  assert.deepEqual(bridgeSettings.schema.parse(await bridgeSettings.migrate?.(null, 1)), bridgeSettings.schema.parse({}));
});

// A saved URL with a key and nothing in progress: the state where Save key and Send test work.
const ready: RowsInput = { saved, next: saved, savedUrlOk: true, headerOk: true, keySaved: true, keyError: null, typedKey: "", saving: false, savingKey: false, testing: false, test: null, stale: false, dirty: false, fieldsOk: true };

test("the Key input takes a key only while the URL shown is the saved URL", () => {
  const firstRun = { ...saved, url: "" };
  const cases: [Partial<RowsInput>, boolean][] = [
    [{}, false],
    [{ saved: firstRun, next: { ...firstRun, url: "https://bot.example/new" }, savedUrlOk: false, keySaved: false }, true],
    [{ next: { ...saved, url: "https://bot.example/other" } }, true],
    [{ next: { ...saved, authHeader: "X-Automation-Key", botName: "Ops" } }, false],
  ];
  for (const [patch, disabled] of cases) {
    const rows = keyAndTestRows({ ...ready, typedKey: "k", ...patch });
    assert.equal(rows.keyDisabled, disabled, JSON.stringify(patch));
    assert.equal(rows.canSaveKey, !disabled, JSON.stringify(patch));
    if (disabled) assert.equal(rows.keyPlaceholder, "key");
  }
  assert.equal(keyAndTestRows(ready).keyPlaceholder, "••••••••");
  // Save would remount the form and drop a typed key, so it waits for Save key or a cleared field.
  assert.equal(keyAndTestRows({ ...ready, typedKey: "k" }).saveHeldByKey, true);
  assert.equal(keyAndTestRows({ ...ready, typedKey: "  " }).saveHeldByKey, false);
});

test("Save key and Send test never overlap, and neither runs during a Save", () => {
  assert.equal(keyAndTestRows({ ...ready, typedKey: "k" }).canSaveKey, true);
  assert.equal(keyAndTestRows(ready).canTest, true);
  for (const busy of ["saving", "savingKey", "testing"] as const) {
    const rows = keyAndTestRows({ ...ready, typedKey: "k", [busy]: true });
    assert.equal(rows.canSaveKey, false, busy);
    assert.equal(rows.canTest, false, busy);
  }
});

test("a test with an unsaved Auth header says the daemon still uses the saved one", () => {
  const unsaved = { ...saved, authHeader: "X-Automation-Key" };
  const test = { message: "Delivered test gb-1 (1 try)." };
  assert.equal(
    keyAndTestRows({ ...ready, next: unsaved, test }).testHint,
    "Delivered test gb-1 (1 try). Auth header is not saved: agents still use Authorization until you press Save.",
  );
  assert.equal(keyAndTestRows({ ...ready, test }).testHint, "Delivered test gb-1 (1 try).");
});

test("the auth hint follows the HTTP status the daemon reports, not the message text", () => {
  const hint = " If the routine checks another header, change Auth header and test again.";
  assert.equal(keyAndTestRows({ ...ready, test: { message: "Not delivered: x.", status: 401 } }).testHint, `Not delivered: x.${hint}`);
  assert.equal(keyAndTestRows({ ...ready, test: { message: "Not delivered: x.", status: 403 } }).testHint, `Not delivered: x.${hint}`);
  assert.equal(keyAndTestRows({ ...ready, test: { message: "Not delivered: 1 try failed (HTTP 401).", status: 404 } }).testHint, "Not delivered: 1 try failed (HTTP 401).");
  assert.equal(keyAndTestRows({ ...ready, test: { message: "Not delivered: 1 try failed (HTTP 401)." } }).testHint, "Not delivered: 1 try failed (HTTP 401).");
});

test("the Key row shows a damaged key file, and Send test names what it still needs", () => {
  const damaged = "the saved key file is damaged; save the key again in Settings > Plugins > Grok Bot bridge.";
  const broken = keyAndTestRows({ ...ready, keySaved: false, keyError: damaged, typedKey: "k" });
  assert.equal(broken.keyHint, damaged);
  assert.equal(broken.canSaveKey, true);
  const missing: [Partial<RowsInput>, string][] = [
    [{ saved: { ...saved, enabled: false }, next: { ...saved, enabled: false } }, "Turn Enabled on and press Save."],
    [{ saved: { ...saved, url: "" }, next: { ...saved, url: "" }, savedUrlOk: false }, "Save an https webhook URL, then save a key for it."],
    [{ next: { ...saved, url: "https://bot.example/other" } }, "Save the new URL, then save a key for it."],
    [{ keySaved: undefined }, "Wait for the check for a saved key."],
    [{ keySaved: false }, "Save a key for the saved URL."],
    [{ keySaved: false, keyError: damaged }, "Save a key for the saved URL."],
    [{ headerOk: false }, "Enter a valid Auth header."],
  ];
  for (const [patch, hint] of missing) {
    const rows = keyAndTestRows({ ...ready, ...patch });
    assert.equal(rows.canTest, false, hint);
    assert.equal(rows.testHint, hint);
  }
});

test("a form older than the daemon's settings sends Key, Save key and Send test to Reload", () => {
  const rows = keyAndTestRows({ ...ready, typedKey: "k", stale: true, test: { message: "Not delivered: the settings changed since this screen showed them; check the URL shown and try again." } });
  assert.equal(rows.keyHint, "The settings changed on the daemon; press Reload.");
  assert.equal(rows.testHint, "The settings changed on the daemon; press Reload.");
  assert.equal(rows.canSaveKey, false);
  assert.equal(rows.canTest, false);
});

test("Save waits while Send test runs, so the remount cannot drop the test result", () => {
  const edited = { ...ready, next: { ...saved, authHeader: "X-Automation-Key" }, dirty: true };
  assert.equal(keyAndTestRows(edited).canSave, true);
  assert.equal(keyAndTestRows({ ...edited, testing: true }).canSave, false);
  assert.equal(keyAndTestRows({ ...edited, saving: true }).canSave, false);
  assert.equal(keyAndTestRows({ ...edited, typedKey: "k" }).canSave, false);
  assert.equal(keyAndTestRows({ ...edited, fieldsOk: false }).canSave, false);
  assert.equal(keyAndTestRows({ ...ready, dirty: false }).canSave, false);
});

test("a clean form whose key check found no key or failed offers Reload, which checks again", () => {
  const offered: [Partial<RowsInput>, boolean][] = [
    [{ keySaved: false }, true],
    [{ keySaved: undefined, keyError: "Could not ask the daemon whether a key is saved." }, true],
    [{ keySaved: false, keyError: "the saved key file is damaged." }, true],
    [{}, false],
    [{ keySaved: undefined }, false],
    // Reload would drop edits or a typed key, or the result of what is running.
    [{ keySaved: false, dirty: true }, false],
    [{ keySaved: false, typedKey: "k" }, false],
    [{ keySaved: false, testing: true }, false],
    [{ keySaved: false, savingKey: true }, false],
    // No key belongs to an unsaved or invalid URL.
    [{ keySaved: false, saved: { ...saved, url: "" }, next: { ...saved, url: "" }, savedUrlOk: false }, false],
    [{ stale: true }, true],
  ];
  for (const [patch, offer] of offered) assert.equal(keyAndTestRows({ ...ready, ...patch }).offerReload, offer, JSON.stringify(patch));
  // After Reload the check sees the key another app saved, and Send test can run.
  assert.equal(keyAndTestRows({ ...ready, keySaved: false }).canTest, false);
  assert.equal(keyAndTestRows({ ...ready, keySaved: true }).canTest, true);
});

test("a Send test whose daemon answer is lost is unconfirmed, not undelivered", async () => {
  const lost = await testOutcome(Promise.reject(new Error("socket closed")));
  assert.match(lost.message, /^Unconfirmed: /);
  assert.equal(lost.status, undefined);
  const answered = { message: "Not delivered: 1 try failed (HTTP 401). The webhook refused test gb-1.", status: 401 };
  assert.deepEqual(await testOutcome(Promise.resolve(answered)), answered);
});

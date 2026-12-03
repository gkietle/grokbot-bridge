import assert from "node:assert/strict";
import { test } from "node:test";
import { draftValues, keepsCredentials } from "../client/draft.ts";
import type { BridgeSettings } from "../shared/settings.ts";

const saved: BridgeSettings = { enabled: true, url: "https://bot.example/hook/1", key: "old-key", header: "X-Old: v", botName: "Grok Bot", textMax: 8000 };

test("an empty Key or Header field keeps the saved one while the URL keeps its origin", () => {
  assert.deepEqual(draftValues(saved, {}, false), saved);
  const moved = draftValues(saved, { url: " https://BOT.example/hook/2 " }, false);
  assert.equal(moved.url, "https://BOT.example/hook/2");
  assert.equal(moved.key, "old-key");
  assert.equal(moved.header, "X-Old: v");
  assert.equal(draftValues(saved, { key: " new-key " }, false).key, "new-key");
  for (const [from, to] of [
    ["https://bot.example:443/a", "https://bot.example/b"],
    ["https://bot.example/a", "https://bot.example:443"],
    ["https://bot.example:8443/a", "https://bot.example:8443/b?x=1"],
    ["https://user@bot.example/a", "https://bot.example/a"],
    ["https://[::1]:8443/a", "https://[::1]:8443/b"],
  ]) {
    assert.equal(keepsCredentials(from, to), true, `${from} -> ${to}`);
  }
});

test("a URL on another origin drops the saved Key and Header unless they are typed in the same save", () => {
  for (const url of ["https://other.example/hook/1", "https://bot.example:8443/hook/1", "http://bot.example/hook/1", "https://bot.example.evil/hook", "nonsense", ""]) {
    const next = draftValues(saved, { url }, false);
    assert.equal(next.key, "", url);
    assert.equal(next.header, "", url);
  }
  const retyped = draftValues(saved, { url: "https://other.example/hook", header: "X-New: w" }, false);
  assert.equal(retyped.key, "");
  assert.equal(retyped.header, "X-New: w");
  // From an http URL restored into the settings to the https one, or from a URL that does not parse.
  assert.equal(keepsCredentials("http://bot.example/hook", "https://bot.example/hook"), false);
  assert.equal(keepsCredentials("not a url", "not a url"), false);
  // fetch reads a backslash as "/", so this URL goes to evil.example; tabs and newlines it drops.
  for (const url of ["https://evil.example\\@bot.example/hook/1", "https://evil.example\t@bot.example/hook/1", "https://bot.exa\tmple/hook/1", "https://bücher.example/hook", "https://a@b@bot.example/hook/1"]) {
    assert.equal(keepsCredentials(saved.url, url), false, url);
  }
  assert.equal(new URL("https://evil.example\\@bot.example/hook/1").host, "evil.example");
});

test("a credential saved before any URL goes with the first URL", () => {
  assert.equal(keepsCredentials("", "https://bot.example/hook"), true);
  assert.equal(draftValues({ ...saved, url: "" }, { url: "https://bot.example/hook" }, false).key, "old-key");
});

test("Clear drops the saved Key and Header but keeps ones typed in the same save", () => {
  assert.deepEqual([draftValues(saved, {}, true).key, draftValues(saved, {}, true).header], ["", ""]);
  const next = draftValues(saved, { key: "new-key" }, true);
  assert.deepEqual([next.key, next.header], ["new-key", ""]);
});

test("the draft trims text, falls back to the default bot name and reads Message length as a number", () => {
  const next = draftValues(saved, { botName: "  ", textMax: "250", enabled: false }, false);
  assert.equal(next.botName, "Grok Bot");
  assert.equal(next.textMax, 250);
  assert.equal(next.enabled, false);
  assert.ok(Number.isNaN(draftValues(saved, { textMax: "abc" }, false).textMax));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { draftValues } from "../client/draft.ts";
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

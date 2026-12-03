import assert from "node:assert/strict";
import { test } from "node:test";
import { SendError, headersFor, postWebhook, reasonOf } from "../server/send.ts";
import { parseHeader } from "../shared/settings.ts";
import { deadUrl, webhook } from "./webhook.ts";

test("parseHeader takes a Name: value line", () => {
  assert.deepEqual(parseHeader("Authorization: Bearer abc"), { name: "Authorization", value: "Bearer abc" });
  assert.deepEqual(parseHeader("  X-Key :  a:b  "), { name: "X-Key", value: "a:b" });
  assert.ok("error" in parseHeader("no colon"));
  assert.ok("error" in parseHeader(": value"));
  assert.ok("error" in parseHeader("Bad Name: x"));
  assert.ok("error" in parseHeader("X-Key:"));
});

test("parseHeader never quotes the line it rejects", () => {
  for (const line of ["Bearer secret-123: x", "secret-123", "X-Key: "]) {
    const parsed = parseHeader(line);
    assert.ok("error" in parsed && !parsed.error.includes("secret"), line);
  }
});

test("key sends Authorization and X-Automation-Key; header replaces the same name", () => {
  assert.deepEqual(headersFor({ url: "", key: "k1", header: "" }), {
    "Content-Type": "application/json",
    Authorization: "Bearer k1",
    "X-Automation-Key": "k1",
  });
  const h = headersFor({ url: "", key: "k1", header: "authorization: Bearer h2" });
  assert.equal(h.authorization, "Bearer h2");
  assert.equal(h.Authorization, undefined);
  assert.equal(h["X-Automation-Key"], "k1");
  assert.throws(() => headersFor({ url: "", key: "", header: "nonsense" }), SendError);
});

test("a key or header that cannot be an HTTP header fails without naming it", () => {
  for (const webhook of [
    { url: "", key: "kē-secret", header: "" },
    { url: "", key: "", header: "X-Key: vē-secret" },
  ]) {
    assert.throws(
      () => headersFor(webhook),
      (error) => error instanceof SendError && !error.message.includes("secret"),
    );
  }
});

test("reasonOf shows a SendError's text and nothing of any other error", () => {
  assert.equal(reasonOf(new SendError("1 try failed (HTTP 401)")), "1 try failed (HTTP 401)");
  const named = new TypeError("https://hook.example/secret");
  named.name = "secret-name";
  assert.equal(reasonOf(named), "internal error");
  assert.equal(reasonOf("text"), "internal error");
});

test("delivers once on 2xx with the headers and body", async () => {
  const hook = await webhook([200]);
  try {
    const tries = await postWebhook({ url: hook.url, key: "", header: "X-Custom: v1" }, '{"a":1}', undefined, []);
    assert.equal(tries, 1);
    assert.equal(hook.got[0].headers["x-custom"], "v1");
    assert.equal(hook.got[0].headers["content-type"], "application/json");
    assert.equal(hook.got[0].body, '{"a":1}');
  } finally {
    hook.close();
  }
});

test("retries a 5xx and stops at a 4xx", async () => {
  const flaky = await webhook([502, 200]);
  try {
    assert.equal(await postWebhook({ url: flaky.url, key: "k", header: "" }, "{}", undefined, [1]), 2);
  } finally {
    flaky.close();
  }
  const denied = await webhook([401]);
  try {
    await assert.rejects(postWebhook({ url: denied.url, key: "k", header: "" }, "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 401)" });
    assert.equal(denied.got.length, 1);
  } finally {
    denied.close();
  }
});

test("gives up after the last retry and lists every try", async () => {
  const down = await webhook([503]);
  try {
    await assert.rejects(postWebhook({ url: down.url, key: "k", header: "" }, "{}", undefined, [1, 1]), {
      message: "3 tries failed (HTTP 503; HTTP 503; HTTP 503)",
    });
  } finally {
    down.close();
  }
});

test("does not follow or retry a redirect", async () => {
  const moved = await webhook([302]);
  try {
    await assert.rejects(postWebhook({ url: moved.url, key: "k", header: "" }, "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 302)" });
    assert.deepEqual(
      moved.got.map((r) => r.url),
      ["/hook"],
    );
  } finally {
    moved.close();
  }
});

test("a network error names its code, not the address", async () => {
  const url = await deadUrl();
  await assert.rejects(postWebhook({ url, key: "k", header: "" }, "{}", undefined, [1]), (error) => {
    assert.ok(error instanceof SendError);
    assert.equal(error.message, "2 tries failed (network error ECONNREFUSED; network error ECONNREFUSED)");
    return true;
  });
});

test("the signal cancels a send waiting to retry", async () => {
  const down = await webhook([503]);
  const controller = new AbortController();
  try {
    const sending = postWebhook({ url: down.url, key: "k", header: "" }, "{}", controller.signal, [60_000]);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(sending, { message: "cancelled" });
    assert.equal(down.got.length, 1);
  } finally {
    down.close();
  }
});

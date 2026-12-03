import assert from "node:assert/strict";
import { test } from "node:test";
import { SendError, headersFor, postWebhook, reasonOf } from "../server/send.ts";
import { headerNameProblem } from "../shared/settings.ts";
import { deadUrl, webhook } from "./webhook.ts";

test("Authorization sends the key as a Bearer token, and nothing else carries it", () => {
  assert.deepEqual(headersFor({ url: "", key: "k1", authHeader: "Authorization" }), { "Content-Type": "application/json", Authorization: "Bearer k1" });
  assert.deepEqual(headersFor({ url: "", key: "k1", authHeader: "authorization" }), { "Content-Type": "application/json", authorization: "Bearer k1" });
});

test("any other header name sends the key as its whole value", () => {
  assert.deepEqual(headersFor({ url: "", key: "k1", authHeader: "X-Automation-Key" }), { "Content-Type": "application/json", "X-Automation-Key": "k1" });
});

test("an auth header name or key that cannot be sent fails without naming the key", () => {
  for (const webhook of [
    { url: "", key: "kē-secret", authHeader: "Authorization" },
    { url: "", key: "k\nsecret", authHeader: "X-Key" },
    { url: "", key: "secret", authHeader: "Content-Type" },
    { url: "", key: "secret", authHeader: "Bad Name" },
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
    const tries = await postWebhook({ url: hook.url, key: "v1", authHeader: "X-Custom" }, '{"a":1}', undefined, []);
    assert.equal(tries, 1);
    assert.equal(hook.got[0].headers["x-custom"], "v1");
    assert.equal(hook.got[0].headers.authorization, undefined);
    assert.equal(hook.got[0].headers["x-automation-key"], undefined);
    assert.equal(hook.got[0].headers["content-type"], "application/json");
    assert.equal(hook.got[0].body, '{"a":1}');
  } finally {
    hook.close();
  }
});

test("every header name the settings take reaches the webhook with the key", async () => {
  const hook = await webhook([200]);
  try {
    for (const name of ["Authorization", "X-Automation-Key", "constructor", "toString", "hasOwnProperty", "Accept", "User-Agent"]) {
      assert.equal(headerNameProblem(name), null, name);
      await postWebhook({ url: hook.url, key: "k9", authHeader: name }, "{}", undefined, []);
      const got = hook.got[hook.got.length - 1].headers;
      const carrying = Object.entries(got).filter(([, value]) => String(value).includes("k9"));
      assert.deepEqual(carrying, [[name.toLowerCase(), name.toLowerCase() === "authorization" ? "Bearer k9" : "k9"]], name);
    }
  } finally {
    hook.close();
  }
});

test("retries a 5xx and stops at a 4xx", async () => {
  const flaky = await webhook([502, 200]);
  try {
    assert.equal(await postWebhook({ url: flaky.url, key: "k", authHeader: "Authorization" }, "{}", undefined, [1]), 2);
  } finally {
    flaky.close();
  }
  const denied = await webhook([401]);
  try {
    await assert.rejects(postWebhook({ url: denied.url, key: "k", authHeader: "Authorization" }, "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 401)" });
    assert.equal(denied.got.length, 1);
  } finally {
    denied.close();
  }
});

test("gives up after the last retry and lists every try", async () => {
  const down = await webhook([503]);
  try {
    await assert.rejects(postWebhook({ url: down.url, key: "k", authHeader: "Authorization" }, "{}", undefined, [1, 1]), {
      message: "3 tries failed (HTTP 503; HTTP 503; HTTP 503)",
    });
  } finally {
    down.close();
  }
});

test("does not follow or retry a redirect", async () => {
  const moved = await webhook([302]);
  try {
    await assert.rejects(postWebhook({ url: moved.url, key: "k", authHeader: "Authorization" }, "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 302)" });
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
  await assert.rejects(postWebhook({ url, key: "k", authHeader: "Authorization" }, "{}", undefined, [1]), (error) => {
    assert.ok(error instanceof SendError);
    assert.equal(error.message, "2 tries failed (network error ECONNREFUSED; network error ECONNREFUSED)");
    return true;
  });
});

test("the signal cancels a send waiting to retry", async () => {
  const down = await webhook([503]);
  const controller = new AbortController();
  try {
    const sending = postWebhook({ url: down.url, key: "k", authHeader: "Authorization" }, "{}", controller.signal, [60_000]);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(sending, { message: "cancelled" });
    assert.equal(down.got.length, 1);
  } finally {
    down.close();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { DeliveryError, SendError, headersFor, postWebhook, reasonOf } from "../server/send.ts";
import { headerNameProblem } from "../shared/settings.ts";
import { deadUrl, webhook } from "./webhook.ts";

const at = (url: string, key: string, authHeader: string) => ({ url, headers: headersFor({ key, authHeader }) });

test("Authorization sends the key as a Bearer token, and nothing else carries it", () => {
  assert.deepEqual(headersFor({ key: "k1", authHeader: "Authorization" }), { "Content-Type": "application/json", Authorization: "Bearer k1" });
  assert.deepEqual(headersFor({ key: "k1", authHeader: "authorization" }), { "Content-Type": "application/json", authorization: "Bearer k1" });
});

test("any other header name sends the key as its whole value", () => {
  assert.deepEqual(headersFor({ key: "k1", authHeader: "X-Automation-Key" }), { "Content-Type": "application/json", "X-Automation-Key": "k1" });
});

test("an auth header name or key that cannot be sent fails without naming the key", () => {
  for (const webhook of [
    { key: "kē-secret", authHeader: "Authorization" },
    { key: "k\nsecret", authHeader: "X-Key" },
    { key: "secret", authHeader: "Content-Type" },
    { key: "secret", authHeader: "Bad Name" },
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
    const tries = await postWebhook(at(hook.url, "v1", "X-Custom"), '{"a":1}', undefined, []);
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
      await postWebhook(at(hook.url, "k9", name), "{}", undefined, []);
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
    assert.equal(await postWebhook(at(flaky.url, "k", "Authorization"), "{}", undefined, [1]), 2);
  } finally {
    flaky.close();
  }
  const denied = await webhook([401]);
  try {
    await assert.rejects(postWebhook(at(denied.url, "k", "Authorization"), "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 401)" });
    assert.equal(denied.got.length, 1);
  } finally {
    denied.close();
  }
});

test("gives up after the last retry and lists every try", async () => {
  const down = await webhook([503]);
  try {
    await assert.rejects(postWebhook(at(down.url, "k", "Authorization"), "{}", undefined, [1, 1]), {
      message: "3 tries failed (HTTP 503; HTTP 503; HTTP 503)",
    });
  } finally {
    down.close();
  }
});

test("does not follow or retry a redirect", async () => {
  const moved = await webhook([302]);
  try {
    await assert.rejects(postWebhook(at(moved.url, "k", "Authorization"), "{}", undefined, [1, 1]), { message: "1 try failed (HTTP 302)" });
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
  await assert.rejects(postWebhook(at(url, "k", "Authorization"), "{}", undefined, [1]), (error) => {
    assert.ok(error instanceof SendError);
    assert.equal(error.message, "2 tries failed (network error ECONNREFUSED; network error ECONNREFUSED)");
    return true;
  });
});

test("the signal cancels a send waiting to retry", async () => {
  const down = await webhook([503]);
  const controller = new AbortController();
  try {
    const sending = postWebhook(at(down.url, "k", "Authorization"), "{}", controller.signal, [60_000]);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(sending, { message: "cancelled" });
    assert.equal(down.got.length, 1);
  } finally {
    down.close();
  }
});

test("a failed POST says whether the webhook refused it and the last HTTP status, apart from its text", async () => {
  const cases: [number[], number[], boolean, number | undefined][] = [
    [[401], [1, 1], true, 401],
    [[302], [1, 1], true, 302],
    [[503, 409], [1, 1], false, 409],
    [[503], [1, 1], false, 503],
  ];
  for (const [statuses, waits, refused, status] of cases) {
    const hook = await webhook(statuses);
    try {
      await assert.rejects(postWebhook(at(hook.url, "k", "Authorization"), "{}", undefined, waits), (error) => {
        assert.ok(error instanceof DeliveryError, String(statuses));
        assert.equal(error.refused, refused, String(statuses));
        assert.equal(error.status, status, String(statuses));
        return true;
      });
    } finally {
      hook.close();
    }
  }
  await assert.rejects(postWebhook(at(await deadUrl(), "k", "Authorization"), "{}", undefined, []), (error) => {
    assert.ok(error instanceof DeliveryError && !error.refused && error.status === undefined);
    return true;
  });
});

test("headers given as a function are built again for each try, and a caller can choose which statuses are retried", async () => {
  const flaky = await webhook([429, 200]);
  try {
    let built = 0;
    const headers = () => ({ "Content-Type": "application/json", "X-Try": String(++built) });
    assert.equal(await postWebhook({ url: flaky.url, headers }, "{}", undefined, [1, 1], (status) => status === 429), 2);
    assert.deepEqual(
      flaky.got.map((got) => got.headers["x-try"]),
      ["1", "2"],
    );
  } finally {
    flaky.close();
  }
});

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test } from "node:test";
import { SendError, headersFor, postWebhook } from "./server/send.ts";
import { parseHeader } from "./shared/settings.ts";

// A local webhook that answers with the given statuses in turn and records what it got.
async function webhook(statuses: number[]) {
  const got: { headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push({ headers: req.headers, body });
      res.statusCode = statuses[Math.min(got.length - 1, statuses.length - 1)];
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/hook`, got, close: () => server.close() };
}

test("parseHeader takes a Name: value line", () => {
  assert.deepEqual(parseHeader("Authorization: Bearer abc"), { name: "Authorization", value: "Bearer abc" });
  assert.ok("error" in parseHeader("no colon"));
  assert.ok("error" in parseHeader("Bad Name: x"));
  assert.ok("error" in parseHeader("X-Key:"));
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

test("delivers once on 2xx with the headers and body", async () => {
  const hook = await webhook([200]);
  try {
    const tries = await postWebhook({ url: hook.url, key: "", header: "X-Custom: v1" }, '{"a":1}', undefined, []);
    assert.equal(tries, 1);
    assert.equal(hook.got[0].headers["x-custom"], "v1");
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
    await assert.rejects(postWebhook({ url: denied.url, key: "k", header: "" }, "{}", undefined, [1, 1]), /HTTP 401/);
    assert.equal(denied.got.length, 1);
  } finally {
    denied.close();
  }
});

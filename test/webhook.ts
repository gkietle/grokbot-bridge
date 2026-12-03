import { createServer, type IncomingHttpHeaders } from "node:http";
import type { TestContext } from "node:test";

// A local webhook that answers with the given statuses in turn and records what it got.
// A status of 302 also sends a Location header, to check that redirects are not followed.
export async function webhook(statuses: number[]) {
  const got: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      got.push({ url: req.url ?? "", headers: req.headers, body });
      res.statusCode = statuses[Math.min(got.length - 1, statuses.length - 1)];
      if (res.statusCode === 302) res.setHeader("Location", "/elsewhere");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/hook`, got, close: () => server.close() };
}

// A URL on which nothing listens.
export async function deadUrl(): Promise<string> {
  const hook = await webhook([200]);
  hook.close();
  return hook.url;
}

// Stands in for fetch to an https webhook, which the plugin requires: answers with the given
// statuses in turn and records what it got. The mock ends with the test.
export function httpsWebhook(t: TestContext, statuses: number[]) {
  const url = "https://hook.example/hook";
  const got: { url: string; headers: Record<string, string>; body: string }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    got.push({ url: String(input), headers: Object.fromEntries(new Headers(init.headers)), body: String(init.body) });
    return new Response(null, { status: statuses[Math.min(got.length - 1, statuses.length - 1)] });
  });
  return { url, got };
}

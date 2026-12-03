import { parseHeader } from "../shared/settings.ts";

// Thrown with text that names no secret, URL or address: it goes back to the agent as is.
export class SendError extends Error {}

export type Webhook = { url: string; key: string; header: string };

const timeoutMs = 8_000;
// Waits before each retry; the bot's side never retries.
const backoffMs = [1_000, 3_000];

// The error code only: a message may carry the address it failed to reach.
function failure(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return `no answer in ${timeoutMs / 1000} s`;
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? `network error ${code}` : "network error";
}

export function headersFor(webhook: Webhook): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (webhook.key) {
    headers.Authorization = `Bearer ${webhook.key}`;
    headers["X-Automation-Key"] = webhook.key;
  }
  if (webhook.header) {
    const parsed = parseHeader(webhook.header);
    if ("error" in parsed) throw new SendError(`the header setting ${parsed.error}`);
    for (const name of Object.keys(headers)) if (name.toLowerCase() === parsed.name.toLowerCase()) delete headers[name];
    headers[parsed.name] = parsed.value;
  }
  return headers;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One POST of `body`; retried on a network error, a timeout or a 5xx. Resolves on HTTP 2xx.
export async function postWebhook(webhook: Webhook, body: string, signal?: AbortSignal, waits = backoffMs): Promise<number> {
  const headers = headersFor(webhook);
  const tries: string[] = [];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) await sleep(waits[attempt - 1]);
    signal?.throwIfAborted();
    let response: Response;
    try {
      // No redirects: the key would follow one to another host.
      response = await fetch(webhook.url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      tries.push(`webhook: ${failure(error)}`);
      continue;
    }
    await response.body?.cancel();
    if (response.ok) return attempt + 1;
    tries.push(`webhook: HTTP ${response.status}`);
    if (response.status < 500) break;
  }
  throw new SendError(`not delivered after ${tries.length} tries (${tries.join("; ")})`);
}

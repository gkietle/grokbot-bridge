import { setTimeout as sleep } from "node:timers/promises";
import { parseHeader } from "../shared/settings.ts";

// Thrown with text that names no secret, URL or address: it goes back to the agent as is.
export class SendError extends Error {}

export type Webhook = { url: string; key: string; header: string };

const timeoutMs = 8_000;
// Waits before each retry; the bot's side never retries.
const backoffMs = [1_000, 3_000];

// What went wrong, safe to show: a SendError's text, otherwise only the error's class name.
export function reasonOf(error: unknown): string {
  if (error instanceof SendError) return error.message;
  return `internal error (${error instanceof Error ? error.name : "unknown"})`;
}

// The error code only: a message may carry the address it failed to reach.
function failure(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return `no answer in ${timeoutMs / 1000} s`;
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
  try {
    new Headers(headers);
  } catch {
    // fetch would reject the same values on every try, as a "network error".
    throw new SendError("the key or header setting has characters an HTTP header cannot carry");
  }
  return headers;
}

// One POST of `body`; retried on a network error, a timeout or a 5xx. Resolves with the number of
// tries on HTTP 2xx. `signal` cancels the send, including a wait between tries.
export async function postWebhook(webhook: Webhook, body: string, signal?: AbortSignal, waits = backoffMs): Promise<number> {
  const headers = headersFor(webhook);
  const tries: string[] = [];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    let response: Response;
    try {
      if (attempt > 0) await sleep(waits[attempt - 1], undefined, { signal });
      const timeout = AbortSignal.timeout(timeoutMs);
      // Redirects are not followed: the key would go with them to another host.
      response = await fetch(webhook.url, { method: "POST", headers, body, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      if (signal?.aborted) throw new SendError("cancelled");
      tries.push(failure(error));
      continue;
    }
    await response.body?.cancel();
    if (response.ok) return attempt + 1;
    tries.push(`HTTP ${response.status}`);
    if (response.status < 500) break;
  }
  throw new SendError(`${tries.length} ${tries.length === 1 ? "try" : "tries"} failed (${tries.join("; ")})`);
}

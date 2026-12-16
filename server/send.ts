import { setTimeout as sleep } from "node:timers/promises";
import { type BridgeSettings, headerNameProblem } from "../shared/settings.ts";

// Thrown with text that names no secret, URL or address: it goes back to the agent as is.
export class SendError extends Error {}

// The settings with the key stored for the saved URL, "" when none is.
export type SettingsWithKey = BridgeSettings & { key: string };

// The URL and the complete headers of one send, built and checked once, before the send counts.
// A function builds them again for each try, as a signature over the time of the try needs.
// timeoutMs: how long each try waits for an answer, 8 s unless the webhook says otherwise.
export type Webhook = { url: string; headers: Record<string, string> | (() => Record<string, string>); timeoutMs?: number };

// A POST that ended without a 2xx. `refused`: its only try got a 3xx or 4xx, so the webhook did not
// take the message. `status`: the HTTP status of the last try, when it got one.
export class DeliveryError extends SendError {
  readonly refused: boolean;
  readonly status?: number;
  constructor(message: string, refused: boolean, status?: number) {
    super(message);
    this.refused = refused;
    this.status = status;
  }
}

const timeoutMs = 8_000;
// Waits before each retry; the bot's side never retries.
const backoffMs = [1_000, 3_000];

// What went wrong, safe to show: a SendError's text; nothing of any other error.
export function reasonOf(error: unknown): string {
  return error instanceof SendError ? error.message : "internal error";
}

// The error code only: a message may carry the address it failed to reach.
function failure(error: unknown, waitedMs: number): string {
  if (error instanceof Error && error.name === "TimeoutError") return `no answer in ${waitedMs / 1000} s`;
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z_]+$/.test(code) ? `network error ${code}` : "network error";
}

// One auth header: Authorization carries "Bearer <key>", any other name carries the key as is.
export function headersFor({ key, authHeader }: { key: string; authHeader: string }): Record<string, string> {
  if (headerNameProblem(authHeader)) throw new SendError("the Auth header setting is not a header name the plugin can send");
  const value = authHeader.toLowerCase() === "authorization" ? `Bearer ${key}` : key;
  const headers: Record<string, string> = { "Content-Type": "application/json", [authHeader]: value };
  try {
    new Headers(headers);
  } catch {
    // fetch would reject the same values on every try, as a "network error".
    throw new SendError("the saved key has characters an HTTP header cannot carry");
  }
  return headers;
}

// One POST of `body`; retried on a network error, a timeout or an HTTP status that `retryable`
// accepts, a 5xx by default. Resolves with the number of tries on HTTP 2xx, otherwise throws a
// DeliveryError. `signal` cancels the send, including a wait between tries.
export async function postWebhook(
  { url, headers, timeoutMs: waitMs = timeoutMs }: Webhook,
  body: string,
  signal?: AbortSignal,
  waits = backoffMs,
  retryable = (status: number) => status >= 500,
): Promise<number> {
  const tries: string[] = [];
  let status: number | undefined;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    let response: Response;
    try {
      if (attempt > 0) await sleep(waits[attempt - 1], undefined, { signal });
      const timeout = AbortSignal.timeout(waitMs);
      // Redirects are not followed: the key would go with them to another host.
      const sent = typeof headers === "function" ? headers() : headers;
      response = await fetch(url, { method: "POST", headers: sent, body, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      if (signal?.aborted) throw new SendError("cancelled");
      tries.push(failure(error, waitMs));
      status = undefined;
      continue;
    }
    await response.body?.cancel();
    if (response.ok) return attempt + 1;
    status = response.status;
    tries.push(`HTTP ${status}`);
    if (!retryable(status)) break;
  }
  const refused = tries.length === 1 && status !== undefined && !retryable(status);
  throw new DeliveryError(`${tries.length} ${tries.length === 1 ? "try" : "tries"} failed (${tries.join("; ")})`, refused, status);
}

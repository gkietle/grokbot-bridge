import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// The bot's webhook belongs to the machine the daemon runs on, so the scope is "host".
// The key is not a setting: every app allowed to manage the daemon receives host settings. It lives
// in a file on the daemon host (server/secret.ts), written only through setKeyRpc.
export const bridgeSettings = defineSettings({
  id: "grokbot-bridge",
  scope: "host",
  version: 2,
  schema: z.object({
    enabled: z.boolean().default(true),
    url: z.string().default(""),
    // "Authorization" sends Authorization: Bearer <key>; any other name sends the key as the value.
    authHeader: z.string().default("Authorization"),
    botName: z.string().default("Grok Bot"),
    textMax: z.number().int().min(200).max(100_000).default(8_000),
  }),
  // Version 1 kept Key and Header in these settings. They are dropped, not moved: the owner saves
  // the key once more on the settings screen.
  migrate: (values) => {
    const next: Record<string, unknown> = values && typeof values === "object" ? { ...values } : {};
    delete next.key;
    delete next.header;
    return next;
  },
});
export type BridgeSettings = z.infer<typeof bridgeSettings.schema>;

const result = z.object({ ok: z.boolean(), message: z.string() });

// Sends one test message to the saved URL with the saved key. `revision` is the settings revision
// the screen shows, refused when another save came since; `authHeader` is the header name shown on
// the screen, saved or not, so the owner can try names before saving one.
export const testRpc = defineRpc({
  name: "grokbot-bridge.test",
  input: z.object({ revision: z.string(), authHeader: z.string() }),
  output: result,
});

// Stores the key for the saved URL. Refused unless `revision` and `url` are the ones saved, so a
// screen showing an old URL cannot bind a key to a URL it does not show. Nothing returns the key.
export const setKeyRpc = defineRpc({
  name: "grokbot-bridge.set-key",
  input: z.object({ revision: z.string(), url: z.string(), key: z.string() }),
  output: result,
});

// Whether a key is stored for the URL saved at `revision`; never the key.
export const keyStatusRpc = defineRpc({
  name: "grokbot-bridge.key-status",
  input: z.object({}),
  output: z.object({ revision: z.string(), saved: z.boolean() }),
});

// The checks below run on the settings screen before Save and on the daemon before a send, so both
// accept exactly the same values. Hand-written: the app's runtime may lack a full URL class.

// https://, an ASCII host name, IPv4 or bracketed IPv6 address, an optional port, then an optional
// path and query. No user info, backslash, whitespace or fragment, so no reader can see another
// host than fetch does. Non-ASCII characters are allowed after the host; fetch percent-encodes them.
const webhookUrl =
  /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?(?:[/?](?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2}|[^\x00-\x7f\s])*)?$/u;

export function urlProblem(url: string): string | null {
  const match = webhookUrl.exec(url);
  if (!match || (match[1] !== undefined && (Number(match[1]) < 1 || Number(match[1]) > 65_535))) {
    return "Use the https URL of the bot's webhook: an ASCII host, no user name, spaces or #.";
  }
  return null;
}

const token = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
// Headers fetch sets or refuses itself, and the body's type, which the plugin sets.
const reserved = new Set(["content-type", "content-length", "host", "connection", "keep-alive", "transfer-encoding", "upgrade", "expect", "te", "trailer"]);

export function headerNameProblem(name: string): string | null {
  if (!token.test(name)) return "Use a header name such as Authorization or X-Automation-Key.";
  if (reserved.has(name.toLowerCase())) return "The plugin or fetch sets this header itself; use another name.";
  return null;
}

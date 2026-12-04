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

// `stale`: refused because the settings changed since the screen loaded them; the screen offers Reload.
const result = z.object({ ok: z.boolean(), message: z.string(), stale: z.boolean().optional() });

// Sends one test message to the saved URL with the saved key. `revision` is the settings revision
// the screen shows, refused when another save came since; `authHeader` is the header name shown on
// the screen, saved or not, so the owner can try names before saving one.
// `status` is the HTTP status of the last try of a failed POST, when it got one.
export const testRpc = defineRpc({
  name: "grokbot-bridge.test",
  input: z.object({ revision: z.string(), authHeader: z.string() }),
  output: result.extend({ status: z.number().int().optional() }),
});

// Stores the key for the saved URL. Refused unless `revision` and `url` are the ones saved, so a
// screen showing an old URL cannot bind a key to a URL it does not show. Nothing returns the key.
export const setKeyRpc = defineRpc({
  name: "grokbot-bridge.set-key",
  input: z.object({ revision: z.string(), url: z.string(), key: z.string() }),
  output: result,
});

// Whether a key is stored for the URL saved at `revision`; never the key. `error`: the key file
// cannot be used, and why, in text that quotes nothing of it.
export const keyStatusRpc = defineRpc({
  name: "grokbot-bridge.key-status",
  input: z.object({}),
  output: z.object({ revision: z.string(), saved: z.boolean(), error: z.string().optional() }),
});

// The checks below run on the settings screen before Save and on the daemon before a send, so both
// accept exactly the same values. Hand-written: the app's runtime may lack a full URL class.

// https://, an ASCII host name or IPv4 address, an optional port, then an optional path and query.
// No user info, backslash, whitespace or fragment, so no reader can see another host than fetch
// does. Non-ASCII characters are allowed after the host, but not a lone surrogate; fetch
// percent-encodes them.
const webhookUrl =
  /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)\.?(?::(\d{1,5}))?(?:[/?](?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2}|[^\x00-\x7f\s\uD800-\uDFFF])*)?$/u;
const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const ipv4 = new RegExp(`^${octet}(?:\\.${octet}){3}$`);

// fetch reads a host whose last label is a number as an IPv4 address, in forms such as 0x7f.1 or
// 2130706433: only the plain dotted form is taken. Punycode (xn--) labels are refused, since
// checking them needs the full IDNA rules; IPv6 addresses are refused too.
function hostProblem(host: string): boolean {
  const labels = host.split(".");
  if (/^(?:\d+|0x[0-9a-f]*)$/i.test(labels[labels.length - 1])) return !ipv4.test(host);
  return labels.some((label) => /^xn--/i.test(label));
}

// The Fetch standard's bad ports, which fetch refuses before it connects.
const badPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

function portProblem(port: string | undefined): boolean {
  if (port === undefined) return false;
  const n = Number(port);
  return n < 1 || n > 65_535 || badPorts.has(n);
}

export function urlProblem(url: string): string | null {
  const match = webhookUrl.exec(url);
  if (!match || hostProblem(match[1]) || portProblem(match[2])) {
    return "Use the https URL of the bot's webhook: a plain ASCII host name or IPv4 address, a port fetch allows, no user name, spaces or #.";
  }
  return null;
}

const token = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
// The Fetch standard's forbidden request headers, which fetch sets, drops or refuses (Node, for one,
// replaces Sec-Fetch-Mode, so the key would silently go missing), and the body's type, which the
// plugin sets.
const reserved = new Set([
  "content-type",
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
]);

export function headerNameProblem(name: string): string | null {
  if (!token.test(name)) return "Use a header name such as Authorization or X-Automation-Key.";
  const lower = name.toLowerCase();
  // fetch keeps headers in an object, where a key named __proto__ is lost.
  if (lower === "__proto__") return "Use a header name such as Authorization or X-Automation-Key.";
  if (reserved.has(lower) || lower.startsWith("sec-") || lower.startsWith("proxy-")) return "The plugin or fetch sets this header itself; use another name.";
  return null;
}

// The key Save key stores, and the stored key a send uses: printable ASCII without spaces at either
// end, which every header value can carry as is (fetch refuses control characters that Headers takes).
export function keyProblem(key: string): string | null {
  return key.length > 0 && key.length <= 4_096 && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(key) ? null : "a key is 1 to 4096 printable ASCII characters";
}

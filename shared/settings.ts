import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// The bot's webhook belongs to the machine the daemon runs on, so the scope is "host".
// url plus key or header must be set before grokbot_send can deliver.
export const bridgeSettings = defineSettings({
  id: "grokbot-bridge",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    url: z.string().default(""),
    // Sent as Authorization: Bearer <key> and X-Automation-Key: <key>.
    key: z.string().default(""),
    // A whole header line, "Name: value", sent as is; it replaces a header of the same name.
    header: z.string().default(""),
    botName: z.string().default("Grok Bot"),
    textMax: z.number().int().min(200).max(100_000).default(8_000),
  }),
});
export type BridgeSettings = z.infer<typeof bridgeSettings.schema>;

// Sends one test message to the webhook with the saved settings.
export const testRpc = defineRpc({
  name: "grokbot-bridge.test",
  input: z.object({}),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

const headerName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

// "Name: value" → [name, value], or a reason it cannot be used. The reason never quotes the line:
// a mistyped header may hold the secret in its name part.
export function parseHeader(line: string): { name: string; value: string } | { error: string } {
  const at = line.indexOf(":");
  if (at < 1) return { error: 'must look like "Name: value"' };
  const name = line.slice(0, at).trim();
  const value = line.slice(at + 1).trim();
  if (!headerName.test(name)) return { error: "has an invalid header name" };
  if (!value) return { error: "has no value after the colon" };
  return { name, value };
}

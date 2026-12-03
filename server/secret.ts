import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SendError } from "./send.ts";

// The key and the URL it was saved for. The key goes only to that exact URL: once the saved URL
// changes, it counts as not saved until the owner saves a key again.
export type StoredKey = { url: string; key: string };

// $PASEO_HOME/grokbot-bridge/secret.json, ~/.paseo when PASEO_HOME is not set: beside the daemon's
// own data, outside the plugin checkout, which an update replaces.
export function secretPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PASEO_HOME?.trim();
  const home = !configured ? join(homedir(), ".paseo") : configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return join(resolve(home), "grokbot-bridge", "secret.json");
}

// The stored key, or null when none was saved. A broken file is an error that quotes nothing of it.
export async function readKey(): Promise<StoredKey | null> {
  let text: string;
  try {
    text = await readFile(secretPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SendError("the saved key cannot be read; save it again in Settings > Plugins > Grok Bot bridge");
  }
  try {
    const stored = JSON.parse(text) as Partial<StoredKey>;
    if (typeof stored.url === "string" && typeof stored.key === "string") return { url: stored.url, key: stored.key };
  } catch {
    // The parser's message quotes the text around the mistake.
  }
  throw new SendError("the saved key file is damaged; save the key again in Settings > Plugins > Grok Bot bridge");
}

// Replaces the stored key: written to a temp file only the daemon's user can read, then renamed, so
// a reader never sees half a file.
export async function writeKey(stored: StoredKey): Promise<void> {
  const target = secretPath();
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const temporary = join(directory, `.secret.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(stored)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

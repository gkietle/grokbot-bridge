import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SendError } from "./send.ts";

// The key and the URL it was saved for. The key goes only to that exact URL: once the saved URL
// changes, it counts as not saved until the owner saves a key again.
export type StoredKey = { url: string; key: string };

const settingsPath = "Settings > Plugins > Grok Bot bridge";
// 0 where the OS has no such flag (Windows); the link check before each open still applies there.
const noFollow = constants.O_NOFOLLOW ?? 0;

// $PASEO_HOME/grokbot-bridge/secret.json, beside the daemon's own data and outside the plugin
// checkout, which an update replaces. The Paseo home is resolved as Paseo 0.19.0's
// resolvePaseoHome does: ~/.paseo when PASEO_HOME is unset, a leading ~/ or a bare ~ expanded.
export function secretPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  const home = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw === "~" ? homedir() : raw;
  return join(resolve(home), "grokbot-bridge", "secret.json");
}

function unsafe(why: string): SendError {
  return new SendError(`the saved key is not safe to use (${why}); delete the grokbot-bridge folder in the Paseo home, then save the key again in ${settingsPath}`);
}

// Checks the key's folder or file before it is used: false when it does not exist; otherwise it must
// be a real folder or file, not a link, of the daemon's user. Access for group or others is taken
// away; anything else is refused. Windows has no owner or mode bits here, so only the link and
// type checks run there.
async function checkOwn(path: string, folder: boolean): Promise<boolean> {
  const name = folder ? "folder" : "file";
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) throw unsafe(`its ${name} is a link`);
  if (folder ? !info.isDirectory() : !info.isFile()) throw unsafe(`its ${name} is not a real ${name}`);
  const user = process.getuid?.();
  if (user === undefined) return true;
  if (info.uid !== user) throw unsafe(`its ${name} belongs to another user`);
  if (info.mode & 0o077) {
    const mode = folder ? 0o700 : 0o600;
    // Changed through a descriptor opened without following a link, after checking it is still the
    // one looked at: never the mode of a path that was not checked.
    const handle = await open(path, constants.O_RDONLY | noFollow | (folder ? constants.O_DIRECTORY : constants.O_NONBLOCK));
    try {
      const now = await handle.stat();
      if (now.dev !== info.dev || now.ino !== info.ino) throw unsafe(`its ${name} changed while it was checked`);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    console.error(
      `grokbot-bridge: the key ${name} could be read by other users; its mode is now ${mode.toString(8)}. If anyone else could read the key, issue a new one in the bot and save it again.`,
    );
  }
  return true;
}

// The stored key, or null when none was saved. A broken file is an error that quotes nothing of it.
export async function readKey(): Promise<StoredKey | null> {
  const target = secretPath();
  let text: string;
  try {
    if (!(await checkOwn(dirname(target), true)) || !(await checkOwn(target, false))) return null;
    text = await readFile(target, { encoding: "utf8", flag: constants.O_RDONLY | noFollow });
  } catch (error) {
    if (error instanceof SendError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SendError(`the saved key cannot be read; save it again in ${settingsPath}`);
  }
  try {
    const stored = JSON.parse(text) as Partial<StoredKey>;
    if (typeof stored.url === "string" && typeof stored.key === "string") return { url: stored.url, key: stored.key };
  } catch {
    // The parser's message quotes the text around the mistake.
  }
  throw new SendError(`the saved key file is damaged; save the key again in ${settingsPath}`);
}

// Replaces the stored key: written to a temp file only the daemon's user can read, then renamed, so
// a reader never sees half a file. The rename replaces a link in the file's place, not its target.
export async function writeKey(stored: StoredKey): Promise<void> {
  const target = secretPath();
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkOwn(directory, true);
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

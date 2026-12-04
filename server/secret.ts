import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SendError } from "./send.ts";

// The key and the URL it was saved for. The key goes only to that exact URL: once the saved URL
// changes, it counts as not saved until the owner saves a key again.
export type StoredKey = { url: string; key: string };

const settingsPath = "Settings > Plugins > Grok Bot bridge";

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

const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, "0");

// A mode the daemon cannot set itself: the path, both modes, and a chmod that is safe to paste.
function modeError(name: string, path: string, current: number, mode: number, why: string): SendError {
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  return new SendError(`the key ${name} ${path} has mode ${octal(current)} and needs ${octal(mode)}; ${why}; run "chmod ${octal(mode)} ${quoted}" on the daemon host, then try again`);
}

// Refuses a link or the wrong kind of entry, as lstat sees it. On Linux and macOS this only words
// the refusal; the checks that count run on the open descriptor.
async function checkEntry(path: string, folder: boolean): Promise<boolean> {
  const name = folder ? "folder" : "file";
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) throw unsafe(`its ${name} is a link`);
  if (folder ? !info.isDirectory() : !info.isFile()) throw unsafe(`its ${name} is not a real ${name}`);
  return true;
}

// Opens the key's folder or file without following a link and checks what was opened: a real folder,
// or a regular file with no other name, of the daemon's user. Its mode is set back to 700 or 600
// through the same descriptor; anything else is refused. Null when it does not exist.
async function openOwn(path: string, folder: boolean): Promise<FileHandle | null> {
  const name = folder ? "folder" : "file";
  let handle: FileHandle;
  const mode = folder ? 0o700 : 0o600;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (folder ? constants.O_DIRECTORY : constants.O_NONBLOCK));
  } catch (error) {
    if (code(error) === "ENOENT") return null;
    if (["ELOOP", "ENOTDIR", "EMLINK"].includes(code(error) ?? "")) {
      await checkEntry(path, folder);
      throw unsafe(`its ${name} changed while it was checked`);
    }
    // No descriptor to repair through, and a change by path could follow a link: the owner fixes it.
    if (code(error) === "EACCES" && (await checkEntry(path, folder))) {
      const info = await lstat(path);
      if (info.uid !== process.getuid?.()) throw unsafe(`its ${name} belongs to another user`);
      throw modeError(name, path, info.mode, mode, "the daemon cannot open it");
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (folder ? !info.isDirectory() : !info.isFile()) throw unsafe(`its ${name} is not a real ${name}`);
    if (info.uid !== process.getuid?.()) throw unsafe(`its ${name} belongs to another user`);
    // Another name for the file would get the mode change too, and could keep a copy of the key. A
    // count of 0 is a file a concurrent save just replaced: complete, and fine to read.
    if (!folder && info.nlink > 1) throw unsafe("its file has another name (a hard link)");
    // Owner bits a restore dropped would make every save fail; group and other bits would expose the key.
    if ((info.mode & 0o777) !== mode) {
      try {
        await handle.chmod(mode);
      } catch (error) {
        throw modeError(name, path, info.mode, mode, `the daemon could not change it${code(error) ? ` (${code(error)})` : ""}`);
      }
      console.error(
        info.mode & 0o077
          ? `grokbot-bridge: the key ${name} could be read by other users; its mode is now ${mode.toString(8)}. If anyone else could read the key, issue a new one in the bot and save it again.`
          : `grokbot-bridge: the key ${name} had mode ${octal(info.mode)}; its mode is now ${mode.toString(8)}.`,
      );
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// Windows has no O_NOFOLLOW, owner or mode bits here: only the link and type checks run there.
const posix = process.platform !== "win32";

// The text of the key file after its folder and file passed the checks; null when there is none.
async function readChecked(target: string): Promise<string | null> {
  if (!posix) return (await checkEntry(dirname(target), true)) && (await checkEntry(target, false)) ? await readFile(target, "utf8") : null;
  const folder = await openOwn(dirname(target), true);
  if (!folder) return null;
  await folder.close();
  const file = await openOwn(target, false);
  if (!file) return null;
  try {
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

// The stored key, or null when none was saved. A broken file is an error that quotes nothing of it.
export async function readKey(): Promise<StoredKey | null> {
  let text: string | null;
  try {
    text = await readChecked(secretPath());
  } catch (error) {
    if (error instanceof SendError) throw error;
    throw new SendError(`the saved key cannot be read; save it again in ${settingsPath}`);
  }
  if (text === null) return null;
  try {
    const stored = JSON.parse(text) as Partial<StoredKey>;
    if (typeof stored.url === "string" && typeof stored.key === "string") return { url: stored.url, key: stored.key };
  } catch {
    // The parser's message quotes the text around the mistake.
  }
  throw new SendError(`the saved key file is damaged; save the key again in ${settingsPath}`);
}

// Replaces the stored key: written to a temp file only the daemon's user can read, then renamed, so
// a reader never sees half a file. A link or anything but a regular file in the file's place is refused.
export async function writeKey(stored: StoredKey): Promise<void> {
  const target = secretPath();
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (posix) await (await openOwn(directory, true))?.close();
  else await checkEntry(directory, true);
  await checkEntry(target, false);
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

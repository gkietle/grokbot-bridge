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
  return dataPath("secret.json", env);
}

// A file of the plugin's own in $PASEO_HOME/grokbot-bridge.
export function dataPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  const home = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw === "~" ? homedir() : raw;
  return join(resolve(home), "grokbot-bridge", name);
}

// What the messages call a stored secret, how the owner makes it again, and what to do when
// another user could have read it.
type Secret = { noun: string; redo: string; leaked: string };
const key: Secret = { noun: "key", redo: `save the key again in ${settingsPath}`, leaked: "issue a new one in the bot and save it again" };
const signing: Secret = {
  noun: "status signing secret",
  redo: `press Replace for it in ${settingsPath}`,
  leaked: `replace it in ${settingsPath} and register the new one with the receiver`,
};

function unsafe(why: string, secret: Secret): SendError {
  return new SendError(`the saved ${secret.noun} is not safe to use (${why}); delete the grokbot-bridge folder in the Paseo home, then ${secret.redo}`);
}

const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, "0");

// A mode the daemon cannot set itself: the path, both modes, and a chmod that is safe to paste.
function modeError(name: string, path: string, current: number, mode: number, why: string, secret: Secret): SendError {
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  return new SendError(`the ${secret.noun} ${name} ${path} has mode ${octal(current)} and needs ${octal(mode)}; ${why}; run "chmod ${octal(mode)} ${quoted}" on the daemon host, then try again`);
}

// Refuses a link or the wrong kind of entry, as lstat sees it. On Linux and macOS this only words
// the refusal; the checks that count run on the open descriptor.
async function checkEntry(path: string, folder: boolean, secret: Secret): Promise<boolean> {
  const name = folder ? "folder" : "file";
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) throw unsafe(`its ${name} is a link`, secret);
  if (folder ? !info.isDirectory() : !info.isFile()) throw unsafe(`its ${name} is not a real ${name}`, secret);
  return true;
}

// Opens the key's folder or file without following a link and checks what was opened: a real folder,
// or a regular file with no other name, of the daemon's user. Its mode is set back to 700 or 600
// through the same descriptor; anything else is refused. Null when it does not exist.
async function openOwn(path: string, folder: boolean, secret: Secret): Promise<FileHandle | null> {
  const name = folder ? "folder" : "file";
  let handle: FileHandle;
  const mode = folder ? 0o700 : 0o600;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (folder ? constants.O_DIRECTORY : constants.O_NONBLOCK));
  } catch (error) {
    if (code(error) === "ENOENT") return null;
    if (["ELOOP", "ENOTDIR", "EMLINK"].includes(code(error) ?? "")) {
      await checkEntry(path, folder, secret);
      throw unsafe(`its ${name} changed while it was checked`, secret);
    }
    // No descriptor to repair through, and a change by path could follow a link: the owner fixes it.
    if (code(error) === "EACCES" && (await checkEntry(path, folder, secret))) {
      const info = await lstat(path);
      if (info.uid !== process.getuid?.()) throw unsafe(`its ${name} belongs to another user`, secret);
      throw modeError(name, path, info.mode, mode, "the daemon cannot open it", secret);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (folder ? !info.isDirectory() : !info.isFile()) throw unsafe(`its ${name} is not a real ${name}`, secret);
    if (info.uid !== process.getuid?.()) throw unsafe(`its ${name} belongs to another user`, secret);
    // Another name for the file would get the mode change too, and could keep a copy of the key. A
    // count of 0 is a file a concurrent save just replaced: complete, and fine to read.
    if (!folder && info.nlink > 1) throw unsafe("its file has another name (a hard link)", secret);
    // Owner bits a restore dropped would make every save fail; group and other bits would expose the key.
    if ((info.mode & 0o777) !== mode) {
      try {
        await handle.chmod(mode);
      } catch (error) {
        throw modeError(name, path, info.mode, mode, `the daemon could not change it${code(error) ? ` (${code(error)})` : ""}`, secret);
      }
      console.error(
        info.mode & 0o077
          ? `grokbot-bridge: the ${secret.noun} ${name} could be read by other users; its mode is now ${mode.toString(8)}. If anyone else could read the ${secret.noun}, ${secret.leaked}.`
          : `grokbot-bridge: the ${secret.noun} ${name} had mode ${octal(info.mode)}; its mode is now ${mode.toString(8)}.`,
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

// The text of a secret's file after its folder and file passed the checks; null when there is none.
async function readChecked(target: string, secret: Secret): Promise<string | null> {
  if (!posix) return (await checkEntry(dirname(target), true, secret)) && (await checkEntry(target, false, secret)) ? await readFile(target, "utf8") : null;
  const folder = await openOwn(dirname(target), true, secret);
  if (!folder) return null;
  await folder.close();
  const file = await openOwn(target, false, secret);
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
    text = await readChecked(secretPath(), key);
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

// Replaces the stored key.
export async function writeKey(stored: StoredKey): Promise<void> {
  await writePrivate(secretPath(), `${JSON.stringify(stored)}\n`, key);
}

// Replaces a secret's file: written to a temp file only the daemon's user can read, then renamed, so
// a reader never sees half a file. A link or anything but a regular file in the file's place is refused.
async function writePrivate(target: string, text: string, secret: Secret): Promise<void> {
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (posix) await (await openOwn(directory, true, secret))?.close();
  else await checkEntry(directory, true, secret);
  await checkEntry(target, false, secret);
  const temporary = join(directory, `.secret.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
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

// The status webhook's signing secret: 32 random bytes as 64 hex digits, made by the plugin. The
// signature uses the hex text itself as the HMAC key. It stays in files on the daemon host.
const signingFile = "status-secret.json";
export const signingExport = "status-signing-secret.txt";

export async function readStatusSecret(): Promise<string | null> {
  let text: string | null;
  try {
    text = await readChecked(dataPath(signingFile), signing);
  } catch (error) {
    if (error instanceof SendError) throw error;
    throw new SendError(`the ${signing.noun} cannot be read; ${signing.redo}`);
  }
  if (text === null) return null;
  try {
    const stored = JSON.parse(text) as { secret?: unknown };
    if (typeof stored.secret === "string" && /^[0-9a-f]{64}$/.test(stored.secret)) return stored.secret;
  } catch {
    // The parser's message quotes the text around the mistake.
  }
  throw new SendError(`the ${signing.noun} file is damaged; ${signing.redo}`);
}

let exporting: Promise<unknown> = Promise.resolve();

// Writes the signing secret to the export file for the owner to register with the receiver, after
// making one when there is none, or a new one with `replace`. Returns the export file's path. Runs
// one at a time, so the export always holds the stored secret.
export function exportStatusSecret(replace: boolean): Promise<string> {
  const run = exporting.then(async () => {
    let secret = replace ? null : await readStatusSecret();
    if (!secret) {
      secret = randomBytes(32).toString("hex");
      await writePrivate(dataPath(signingFile), `${JSON.stringify({ secret })}\n`, signing);
    }
    const target = dataPath(signingExport);
    await writePrivate(target, `${secret}\n`, signing);
    return target;
  });
  exporting = run.catch(() => undefined);
  return run;
}

// The installed paseo CLI's own daemon client, for calls the CLI has no command for.
// connectHome(home) opens a client to the daemon of that home, as `paseo --home <home>` does.
import { readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
const bin = execFileSync("readlink", ["-f", execFileSync("which", ["paseo"]).toString().trim()]).toString().trim();
const chunks = join(dirname(bin), "..", "dist", "chunks");
const chunk = readdirSync(chunks).find((f) => f.endsWith(".js") && readFileSync(join(chunks, f), "utf8").includes('t.kind==="instance"?t.home'));
if (!chunk) throw new Error("paseo CLI client not found");
const { e: connect } = await import(join(chunks, chunk));
export const connectHome = (home) => connect({ target: { kind: "instance", home } });

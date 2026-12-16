// Usage: node lead-sample.mjs <home> <lead id> <job id> [line|snapshot]
// line: time, Lead status, activeTurn, lastUserMessageAt, updatedAt, the plugin's turn record and the
// job's last report from <home>/grokbot-bridge/watch.json. snapshot: the Lead's fields as JSON.
// Reads with fetchAgent, which does not reopen a closed agent.
import { readFileSync } from "node:fs";
import { connectHome } from "./paseo-client.mjs";
const [home, lead, jobId, mode = "line"] = process.argv.slice(2);
const client = await connectHome(home);
const a = (await client.fetchAgent({ agentId: lead }))?.agent ?? {};
await client.close();
if (mode === "snapshot") {
  const keep = ["id", "title", "status", "activeTurn", "labels", "lastUserMessageAt", "createdAt", "updatedAt", "archivedAt", "workspaceId", "cwd", "provider", "model"];
  console.log(JSON.stringify(Object.fromEntries(keep.map((k) => [k, a[k] ?? null])), null, 2));
  process.exit(0);
}
let store = {};
try { store = JSON.parse(readFileSync(`${home}/grokbot-bridge/watch.json`, "utf8")); } catch {}
const turn = store.turns?.[lead] ?? {};
const job = store.jobs?.[jobId] ?? {};
const last = job.last ?? {};
let run = "-";
try { run = JSON.parse(last.body ?? "{}").runId ?? "-"; } catch { run = "?"; }
console.log([new Date().toISOString().slice(0, 19) + "Z", `lead=${a.status ?? "missing"}`, `activeTurn=${a.activeTurn?.turnId ?? "-"}`,
  `lastUserMessageAt=${a.lastUserMessageAt ?? null}`, `updatedAt=${a.updatedAt ?? "-"}`, `pluginTurn=${turn.turnId ?? "-"}/${turn.state ?? "-"}/daemon=${turn.daemon ?? "-"}`,
  `lastReport=${last.status ?? "-"}`, `run=${run}`, `delivery=${last.delivery?.state ?? "-"}`, `queued=${(job.queue ?? []).length}`].join(" "));

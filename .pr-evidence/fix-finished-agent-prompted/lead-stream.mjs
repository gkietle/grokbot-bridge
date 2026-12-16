// Usage: node lead-stream.mjs <daemon home> <agent id>
// Subscribes to the daemon's agent list as the plugin does and prints one JSON line per update of
// that agent: time, status, activeTurn id, lastUserMessageAt, updatedAt. Exits when the daemon stops
// answering (a restart), so a caller's loop reconnects. Uses the installed paseo CLI's own client.
import { connectHome } from "./paseo-client.mjs";
const [home, id] = process.argv.slice(2);
const client = await connectHome(home);
const line = (source, a) => console.log(JSON.stringify({ at: new Date().toISOString(), source, status: a.status, activeTurn: a.activeTurn?.turnId ?? null, lastUserMessageAt: a.lastUserMessageAt ?? null, updatedAt: a.updatedAt }));
const first = await client.fetchAgents({ subscribe: {} });
first.subscription.subscribe({
  snapshot: () => {},
  update: (m) => { if (m?.type === "agent_update" && m.payload?.kind === "upsert" && m.payload.agent?.id === id) line("update", m.payload.agent); },
  error: () => process.exit(1),
});
const now = await client.fetchAgent({ agentId: id }).catch(() => null);
if (now?.agent) line("connect", now.agent);
setInterval(async () => {
  const ok = await Promise.race([client.fetchAgent({ agentId: id }).then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 3000))]);
  if (!ok) process.exit(1);
}, 2000);

// Usage: node create-lead.mjs <home> <caller agent id> <workspace id> <provider/model> <cwd> <title> <key=value>
// Creates an agent with no initial prompt, as the caller agent (callerAgentId, which `paseo run` sets
// from PASEO_AGENT_ID). `paseo run` itself refuses an empty prompt. Prints {"agentId","status"}.
import { connectHome } from "./paseo-client.mjs";
const [home, caller, workspaceId, providerModel, cwd, title, label] = process.argv.slice(2);
const [provider, ...model] = providerModel.split("/");
const [key, ...value] = label.split("=");
const client = await connectHome(home);
const agent = await client.createAgent({ provider, model: model.join("/"), cwd, workspaceId, callerAgentId: caller, title, labels: { [key]: value.join("=") } });
console.log(JSON.stringify({ agentId: agent.id, status: agent.status }));
await client.close();

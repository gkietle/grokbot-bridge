import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentInstructions, prefix, rateLimit, type ReadSettings, sendTest, sendTool } from "./server/bridge.ts";
import { reasonOf, SendError } from "./server/send.ts";
import { type BridgeSettings, bridgeSettings, testRpc } from "./shared/settings.ts";

// One bridge between every agent on this daemon and the external bot: an agent sends with the
// tool grokbot_send through a single webhook routine; the bot answers into the agent with Paseo's
// send_agent_prompt. The plugin fills in who sent each message, so no agent needs its own link.
export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(bridgeSettings);
  const read: ReadSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new SendError(`the ${prefix} settings are invalid; fix them in Settings > Plugins > Grok Bot bridge`);
    return state.values;
  };
  const limit = rateLimit();

  server.handle(testRpc, () => sendTest(read));

  server.addHook("agent.open.before", async ({ request }) => {
    // A background helper is hidden from tabs and lists, so the bot's answers would land unseen.
    if (request.background) return;
    let current: BridgeSettings;
    try {
      current = await read();
    } catch (error) {
      console.error(`${prefix}: agent ${request.agentId} opens without grokbot_send: ${reasonOf(error)}`);
      return;
    }
    if (!current.enabled) return;
    const role = typeof request.labels?.role === "string" ? request.labels.role : null;
    return {
      ...request,
      tools: [...request.tools, sendTool(role, current, read, limit)],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), agentInstructions(current.botName)],
    };
  });
  return () => {};
}

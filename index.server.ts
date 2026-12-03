import { randomBytes } from "node:crypto";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { protocolVersion } from "./shared/routine.ts";
import { type BridgeSettings, bridgeSettings, testRpc } from "./shared/settings.ts";
import { SendError, postWebhook, type Webhook } from "./server/send.ts";

// One bridge between every agent on this daemon and the external bot: an agent sends with the
// tool grokbot_send through a single webhook routine; the bot answers into the agent with Paseo's
// send_agent_prompt. The plugin fills in who sent each message, so no agent needs its own link.

export const prefix = "grokbot-bridge";

export function newId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  return `gb-${stamp}-${randomBytes(2).toString("hex")}`;
}

type Read = () => Promise<BridgeSettings>;

// The settings a send needs, or why it cannot send.
async function webhookOf(read: Read): Promise<Webhook> {
  const s = await read();
  if (!s.enabled) throw new SendError(`${prefix} is turned off in Settings > Plugins > Grok Bot bridge`);
  if (!s.url || !(s.key || s.header)) throw new SendError(`${prefix} is not configured: set the webhook URL and a key or header in Settings > Plugins > Grok Bot bridge`);
  return { url: s.url, key: s.key, header: s.header };
}

function sendTool(role: string | null, s: BridgeSettings, read: Read) {
  return defineAgentTool({
    name: "grokbot_send",
    title: `Send a message to ${s.botName}`,
    description:
      `Send one message to ${s.botName}, the external Supervisor bot, through ${prefix}. It wakes the bot with your text and who you are. ` +
      `When reply is true, the bot answers into this agent with a message whose first line starts with "${prefix} re <id>". ` +
      `Returns the id of the message.`,
    input: z.object({
      text: z.string().min(1).describe(`The message, self-contained: the bot sees nothing else of your session. At most ${s.textMax} characters.`),
      reply: z.boolean().default(true).describe("Whether you want an answer back in this agent. False when your message itself is the answer or the end of the exchange."),
      inReplyTo: z.string().max(200).optional().describe("The id of the bot message you are answering, if any."),
    }),
    async execute({ text, reply, inReplyTo }, { agent, signal }) {
      const id = newId();
      try {
        const current = await read();
        if (text.length > current.textMax) throw new SendError(`text is ${text.length} characters, the limit is ${current.textMax}`);
        const body = {
          v: protocolVersion,
          id,
          sentAt: new Date().toISOString(),
          from: { agentId: agent.id, title: agent.title, role, workspaceId: agent.workspaceId },
          reply,
          ...(inReplyTo ? { inReplyTo } : {}),
          text,
        };
        const tries = await postWebhook(await webhookOf(read), JSON.stringify(body), signal);
        console.log(`${prefix}: ${id} from ${agent.id} delivered (${tries} ${tries === 1 ? "try" : "tries"})`);
        return { text: `Delivered ${id}.${reply ? ` An answer will arrive as a message starting "${prefix} re ${id}".` : ""}` };
      } catch (error) {
        const reason = error instanceof SendError ? error.message : `internal error (${error instanceof Error ? error.name : "unknown"})`;
        console.error(`${prefix}: ${id} from ${agent.id} not delivered: ${reason}`);
        return { isError: true, text: `Not delivered: ${reason}.` };
      }
    },
  });
}

function howTo(botName: string): string {
  return (
    `${prefix}: the tool grokbot_send sends a message to ${botName}, the external Supervisor bot. ` +
    `A message to you whose first line is "${prefix} re <id>" is the bot's answer to your message <id>: read it, and send again only if you need more. ` +
    `A message whose first line is "${prefix} id=<id>" is a request from the bot: answer it with grokbot_send, inReplyTo <id>, and reply false unless you need something back.`
  );
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(bridgeSettings);
  // Read at send time, so a change in Settings applies without a reload.
  const read: Read = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new SendError(`the ${prefix} settings are invalid; fix them in Settings > Plugins > Grok Bot bridge`);
    return state.values;
  };

  server.handle(testRpc, async () => {
    const id = newId();
    try {
      const body = { v: protocolVersion, id, sentAt: new Date().toISOString(), from: { agentId: null, title: "Settings test", role: null, workspaceId: null }, reply: false, test: true, text: "ping" };
      const tries = await postWebhook(await webhookOf(read), JSON.stringify(body));
      return { ok: true, message: `Delivered test ${id} (${tries} ${tries === 1 ? "try" : "tries"}).` };
    } catch (error) {
      return { ok: false, message: error instanceof SendError ? error.message : `internal error (${error instanceof Error ? error.name : "unknown"})` };
    }
  });

  server.addHook("agent.open.before", async ({ request }) => {
    let s: BridgeSettings;
    try {
      s = await read();
    } catch (error) {
      console.error(`${prefix}: agent ${request.agentId} opens without grokbot_send: ${error instanceof Error ? error.message : error}`);
      return;
    }
    if (!s.enabled) return;
    const role = typeof request.labels?.role === "string" ? request.labels.role : null;
    return {
      ...request,
      tools: [...request.tools, sendTool(role, s, read)],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), howTo(s.botName)],
    };
  });
  return () => {};
}

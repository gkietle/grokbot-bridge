import type { PluginServerContext } from "@getpaseo/plugin/server";
import { agentInstructions, prefix, rateLimit, type ReadSettings, sendTest, sendTool, storedKeyProblem, webhookOf } from "./server/bridge.ts";
import { readKey, writeKey } from "./server/secret.ts";
import { reasonOf, SendError, type SettingsWithKey } from "./server/send.ts";
import { type BridgeSettings, bridgeSettings, keyProblem, keyStatusRpc, setKeyRpc, testRpc, urlProblem } from "./shared/settings.ts";

const settingsPath = "Settings > Plugins > Grok Bot bridge";
const stale = "the settings changed since this screen showed them; check the URL shown and try again";
class StaleError extends SendError {
  constructor() {
    super(stale);
  }
}

// The stored key counts only for the exact URL it was saved for.
async function withKey(values: BridgeSettings): Promise<SettingsWithKey> {
  const stored = await readKey();
  return { ...values, key: stored && stored.url === values.url ? stored.key : "" };
}

// One bridge between every agent on this daemon and the external bot: an agent sends with the
// tool grokbot_send through a single webhook routine; the bot answers into the agent with Paseo's
// send_agent_prompt. The plugin fills in who sent each message, so no agent needs its own link.
export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(bridgeSettings);
  const ready = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new SendError(`the ${prefix} settings are invalid; fix them in ${settingsPath}`);
    return state;
  };
  const read: ReadSettings = async () => withKey((await ready()).values);
  const limit = rateLimit();

  server.handle(testRpc, async ({ revision, authHeader }) => {
    try {
      const state = await ready();
      if (state.revision !== revision) throw new StaleError();
      const current = { ...(await withKey(state.values)), authHeader };
      return await sendTest(async () => current);
    } catch (error) {
      return { ok: false, message: `Not delivered: ${reasonOf(error)}.`, ...(error instanceof StaleError && { stale: true }) };
    }
  });

  // Write-only: the key comes in and is never returned, logged or quoted in an error.
  server.handle(setKeyRpc, async ({ revision, url, key }) => {
    try {
      const state = await ready();
      if (state.revision !== revision) throw new StaleError();
      if (url !== state.values.url) throw new SendError("the URL shown is not the saved URL; save the URL first, then the key");
      if (urlProblem(url)) throw new SendError("save an https webhook URL first");
      const value = key.trim();
      const problem = keyProblem(value);
      if (problem) throw new SendError(problem);
      try {
        await writeKey({ url, key: value });
      } catch (error) {
        if (error instanceof SendError) {
          console.error(`${prefix}: the key file was not written: ${error.message}`);
          throw error;
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        console.error(`${prefix}: the key file could not be written${typeof code === "string" ? ` (${code})` : ""}`);
        throw new SendError("the key file could not be written; see the daemon log");
      }
      console.log(`${prefix}: a key was saved for the webhook URL`);
      return { ok: true, message: "Key saved for the saved URL." };
    } catch (error) {
      return { ok: false, message: `Not saved: ${reasonOf(error)}.`, ...(error instanceof StaleError && { stale: true }) };
    }
  });

  server.handle(keyStatusRpc, async () => {
    const state = await ready();
    try {
      const { key } = await withKey(state.values);
      // A key no send would use counts as not saved, as for the agent-open hook.
      const problem = key ? storedKeyProblem(key) : null;
      return problem ? { revision: state.revision, saved: false, error: problem } : { revision: state.revision, saved: !!key };
    } catch (error) {
      return { revision: state.revision, saved: false, error: reasonOf(error) };
    }
  });

  return server.addHook("agent.open.before", async ({ request }) => {
    // A background helper is hidden from tabs and lists, so the bot's answers would land unseen;
    // a history open only shows the agent's past.
    if (request.background || request.purpose === "history") return;
    let current: SettingsWithKey;
    try {
      current = await read();
    } catch (error) {
      console.error(`${prefix}: agent ${request.agentId} opens without grokbot_send: ${reasonOf(error)}`);
      return;
    }
    // Only while a send could go out: enabled, an https URL and a key saved for it.
    try {
      webhookOf(current);
    } catch {
      return;
    }
    const role = typeof request.labels?.role === "string" ? request.labels.role : null;
    return {
      ...request,
      tools: [...request.tools, sendTool(role, current, read, limit)],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), agentInstructions(current.botName)],
    };
  });
}

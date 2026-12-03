import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BridgeSettingsScreen } from "./client/bridge-settings";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({ id: "grokbot-bridge", title: "Grok Bot bridge", icon: "Send", Component: BridgeSettingsScreen });
}

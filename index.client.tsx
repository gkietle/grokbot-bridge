import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BridgeSettingsScreen } from "./client/bridge-settings";
import { StatusSettings } from "./client/status-settings";
import { WatchBadge } from "./client/watch-badge";
import { JobsScreen, jobsScreenId, JobsSidebarItem } from "./client/watched-jobs";

function SettingsScreen() {
  return (
    <>
      <BridgeSettingsScreen />
      <StatusSettings />
    </>
  );
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSettingsScreen({ id: "grokbot-bridge", title: "Grok Bot bridge", icon: "Send", Component: SettingsScreen }),
    client.addWorkspaceRowBadgeItem({ id: "grokbot-bridge-watch", title: "Grok Bot job status", icon: "Activity", Component: WatchBadge }),
    client.addScreen({ id: jobsScreenId, title: "Grok Bot jobs", Component: JobsScreen }),
    client.addSidebarFooterItem({ id: "grokbot-bridge-jobs", title: "Grok jobs", Component: JobsSidebarItem }),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}

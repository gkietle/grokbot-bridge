import { type PluginWorkspaceRowBadgeItemProps, useSubscription } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { type JobView, watchSubscription } from "../shared/watch";
import { workspaceBadge } from "./jobs";

// Under the title of each workspace that holds a watched Lead: the job that most needs a look, its
// status or a failed send, and how many more jobs the workspace holds.
export function WatchBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  useSubscription(watchSubscription, { workspaceId }, (event) => setJobs(event.jobs));
  const badge = workspaceBadge(jobs);
  return badge && <WorkspaceRowBadge icon="Activity" {...badge} />;
}

import { type PluginWorkspaceRowBadgeItemProps, useSubscription } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { badgeOf, type JobView, watchSubscription } from "../shared/watch";

// Under the title of each workspace that holds a watched Lead: the job's status, or a failed send.
export function WatchBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  useSubscription(watchSubscription, { workspaceId }, (event) => setJobs(event.jobs));
  const badge = badgeOf(jobs);
  return badge && <WorkspaceRowBadge icon="Activity" label={badge.label} tone={badge.tone} />;
}

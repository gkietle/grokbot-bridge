import { type PluginScreenProps, type PluginSidebarItemProps, useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsRow, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { type JobView, resendRpc, watchSubscription } from "../shared/watch";
import { jobHint, jobsSummary, reportRow, type Resend, workspaceName } from "./jobs";

export const jobsScreenId = "jobs";

// Opens a job's Lead. Settings screens get no navigation from Paseo, so there the jobs have no Open.
type OpenAgent = (agentId: string) => void;

// Every watched job, each with its workspace, its last report and Resend, and Open where it can.
export function WatchedJobs({ openAgent }: { openAgent?: OpenAgent }) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  useSubscription(watchSubscription, {}, (event) => setJobs(event.jobs));
  return (
    <>
      <SettingsCard>
        <SettingsRow label="Watched jobs" {...jobsSummary(jobs, !!openAgent)} />
      </SettingsCard>
      {jobs.map((job) => (
        <JobCard key={job.jobId} job={job} openAgent={openAgent} />
      ))}
    </>
  );
}

function JobCard({ job, openAgent }: { job: JobView; openAgent?: OpenAgent }) {
  const workspace = useWorkspace(job.workspaceId ?? "", workspaceName);
  const resendNow = useRpc(resendRpc);
  const [resend, setResend] = useState<Resend>();
  const label = `${job.jobId} · ${job.title ?? job.leadId}`;
  const hint = jobHint(job, job.workspaceId ? workspace : null);
  const report = reportRow(job, resend);
  const press = () => {
    const pressed = { eventId: job.eventId, before: job.delivery?.at ?? null };
    setResend({ ...pressed, state: "sending" });
    void resendNow({ jobId: job.jobId }).then(
      (result) => setResend({ ...pressed, state: "done", ...result }),
      () => setResend({ ...pressed, state: "done", ok: false, message: "Not resent: the daemon did not answer." }),
    );
  };
  return (
    <SettingsCard>
      {openAgent && job.leadId ? (
        <SettingsAction label={label} hint={hint} actionLabel="Open" onPress={() => openAgent(job.leadId)} />
      ) : (
        <SettingsRow label={label} hint={hint} />
      )}
      <SettingsAction label="Last report" hint={report.hint} error={report.error} actionLabel={report.actionLabel} disabled={report.disabled} onPress={press} />
    </SettingsCard>
  );
}

// The Grok jobs screen: the same list, where Paseo lets a plugin open an agent.
export function JobsScreen({ navigation, host }: PluginScreenProps) {
  const openAgent = navigation && ((agentId: string) => navigation.openAgent({ agentId, serverId: host.id }));
  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
      <WatchedJobs openAgent={openAgent} />
    </ScrollView>
  );
}

export function JobsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="Activity" active={currentScreen?.screenId === jobsScreenId} onPress={() => openScreen({ screenId: jobsScreenId })} />;
}

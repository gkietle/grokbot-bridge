import { badgeOf, type BadgeTone, deliveryText, type JobView, watchLabel } from "../shared/watch.ts";

// What the app shows about watched jobs, apart from the components so it can be tested.

const failedSend = (job: JobView) => job.delivery?.state === "not_delivered" || job.delivery?.state === "unconfirmed";
// badgeOf's label without its "Grok · " lead: the status, and "send failed" when the last send failed.
const statusOf = (jobs: JobView[]) => badgeOf(jobs)?.label.replace(/^Grok · /, "") ?? "";

// The workspace badge: the job that most needs a look, by id, and how many more the workspace holds.
export function workspaceBadge(jobs: JobView[]): { label: string; tone: BadgeTone; accessibilityLabel: string } | null {
  const badge = badgeOf(jobs);
  if (!badge) return null;
  const shown = jobs.find((job) => badgeOf([job])?.label === badge.label) ?? jobs[0];
  const more = jobs.length > 1 ? ` +${jobs.length - 1}` : "";
  return {
    label: `Grok · ${shown.jobId} · ${statusOf([shown])}${more}`,
    tone: badge.tone,
    accessibilityLabel: `Grok Bot jobs: ${jobs.map((job) => `${job.jobId} ${statusOf([job])}`).join(", ")}`,
  };
}

// The Watched jobs header: how many, and which last sends failed. `canOpen`: the jobs below have Open.
export function jobsSummary(jobs: JobView[], canOpen: boolean): { hint: string; error: string | null } {
  const failed = jobs.filter(failedSend).map((job) => job.jobId);
  const open = canOpen ? "Open goes to the job's Lead." : "Grok jobs, in the sidebar, lists them with Open to go to each Lead.";
  return {
    hint: `${jobs.length === 0 ? "None yet." : `${jobs.length} watched.`} A dispatcher has a job watched by creating its Lead with the label ${watchLabel}=<job id>. ${open} Resend posts the job's last report again, with the same X-Webhook-ID.`,
    error: failed.length === 0 ? null : `Last send failed: ${failed.join(", ")}.`,
  };
}

// Where a job runs, as the sidebar names it: "project › workspace".
export const workspaceName = (workspace: { projectDisplayName: string; title: string | null; name: string }) =>
  `${workspace.projectDisplayName} › ${workspace.title ?? workspace.name}`;

// The job's status and workspace; the workspace's id when this app does not know it, such as after it was archived.
export function jobHint(job: JobView, workspace: string | null): string {
  const where = workspace ?? (job.workspaceId ? `workspace ${job.workspaceId}` : "no workspace");
  return `${job.status ?? "Not started"} · ${where}`;
}

// A Resend pressed in this app, for the report with this event id; `before` is when that report's
// delivery last changed. A reply that left the delivery as it was means no send happened.
export type Resend = { eventId: string | null; before: string | null } & ({ state: "sending" } | { state: "done"; ok: boolean; message: string });

// The job's Last report row. A failed send, and a Resend that did not send, show as errors.
export function reportRow(job: JobView, resend: Resend | undefined): { hint?: string; error: string | null; actionLabel: string; disabled: boolean } {
  const current = resend && resend.eventId === job.eventId ? resend : undefined;
  const sending = current?.state === "sending";
  const row = { actionLabel: sending ? "Resending…" : "Resend", disabled: !job.eventId || job.delivery?.state === "pending" || sending };
  if (current?.state === "done" && !current.ok && (job.delivery?.at ?? null) === current.before) return { ...row, error: current.message };
  const text = `${current?.state === "done" ? "Resent. " : ""}${deliveryText(job)}`;
  return failedSend(job) ? { ...row, error: text } : { ...row, hint: text, error: null };
}

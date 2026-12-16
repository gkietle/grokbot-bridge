import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// The job status webhook is its own receiver, apart from grokbot_send's: its own URL, and a signing
// secret the plugin makes and keeps in a file on the daemon host (server/secret.ts), never here.
export const statusSettings = defineSettings({
  id: "grokbot-bridge-status",
  scope: "host",
  version: 1,
  schema: z.object({ url: z.string().default("") }),
});

export const jobStatuses = ["RUNNING", "NEEDS_INPUT", "STALLED", "ERROR", "CANCELLED", "FINISHED"] as const;
export type JobStatus = (typeof jobStatuses)[number];

// A job reports these only after holding one for settleMs: an agent that finishes wakes its
// parent, and an interrupt cancels a turn before the next one starts.
export const settled: ReadonlySet<JobStatus> = new Set(["ERROR", "CANCELLED", "FINISHED"]);
export const settleMs = 30_000;
// A running job whose agents send no update for this long is STALLED.
export const stalledMs = 30 * 60_000;

// The dispatcher marks a job's Lead with this label; Paseo marks every agent another agent creates
// with its parent.
export const watchLabel = "grokbot.watch";
export const parentLabel = "paseo.parent-agent-id";
const jobIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
// Jobs are keyed by id in plain objects, so a name such as __proto__ or constructor is no job id.
const isJobId = (value: string) => jobIdPattern.test(value) && !(value in Object.prototype);

// What one agent means for its job.
export type AgentState = "needs_input" | "failed" | "running" | "stopped";

export type AgentFacts = {
  id: string;
  parentId: string | null;
  // The watch label's value, when it is a valid job id.
  jobId: string | null;
  title: string | null;
  workspaceId: string | null;
  createdAt: number;
  updatedAt: number;
  // Archived, or gone from Paseo's list of agents.
  archived: boolean;
  activeTurnId: string | null;
  // The daemon recorded a person's prompt. A prompt from another agent leaves lastUserMessageAt unset.
  userPrompted: boolean;
  state: AgentState;
  // Its state if it is a stored agent the daemon reopens, when only its turns can tell: initializing
  // with no turn and no person's prompt, like a new agent before its first turn. Null otherwise.
  reopened: AgentState | null;
};

// The fields read from Paseo's agent snapshot; the rest is ignored.
const snapshot = z.object({
  id: z.string(),
  status: z.string(),
  title: z.string().nullable().optional(),
  workspaceId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUserMessageAt: z.string().nullable().optional(),
  archivedAt: z.string().nullable().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  pendingPermissions: z.array(z.unknown()).optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  activeTurn: z.object({ turnId: z.string() }).nullable().optional(),
  backgroundWork: z.object({ count: z.number(), runningCount: z.number().optional() }).nullable().optional(),
});
type Snapshot = z.infer<typeof snapshot>;

// Paseo's own state bucket (deriveAgentStateBucket in @getpaseo/protocol) with Better Paseo's two
// corrections: a new agent that is still initializing is running, and an agent that settled with
// lastError has failed, also after its error was read or the daemon restarted, since the daemon
// keeps the error until the next turn but leaves the agent idle (a used-up Codex or Antigravity quota).
function stateOf(agent: Snapshot, restoring: boolean): AgentState {
  if ((agent.pendingPermissions?.length ?? 0) > 0 || agent.attentionReason === "permission") return "needs_input";
  if (agent.status === "error" || (agent.requiresAttention === true && agent.attentionReason === "error")) return "failed";
  if (agent.status === "running" || (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0) return "running";
  if (agent.status === "initializing" && !restoring) return "running";
  if (agent.lastError && (agent.status === "idle" || agent.status === "closed" || restoring)) return "failed";
  return "stopped";
}

const time = (value: string) => Date.parse(value) || 0;

// One snapshot as the watcher keeps it; null when it is not a snapshot.
export function factsOf(raw: unknown): AgentFacts | null {
  const parsed = snapshot.safeParse(raw);
  if (!parsed.success) return null;
  const agent = parsed.data;
  const watch = agent.labels?.[watchLabel];
  // The daemon reopens a stored agent, as after a restart, initializing with no turn. A person's
  // prompt shows it ran before; for an agent only other agents prompted, deriveJob asks its turns.
  const opening = agent.status === "initializing" && !agent.activeTurn;
  return {
    id: agent.id,
    parentId: agent.labels?.[parentLabel] ?? null,
    jobId: watch !== undefined && isJobId(watch) ? watch : null,
    title: agent.title ?? null,
    workspaceId: agent.workspaceId ?? null,
    createdAt: time(agent.createdAt),
    updatedAt: time(agent.updatedAt),
    archived: !!agent.archivedAt,
    activeTurnId: agent.activeTurn?.turnId ?? null,
    userPrompted: !!agent.lastUserMessageAt,
    state: stateOf(agent, opening && !!agent.lastUserMessageAt),
    reopened: opening && !agent.lastUserMessageAt ? stateOf(agent, true) : null,
  };
}

// How a Lead's last turn went, from the turn hooks; a snapshot does not say. started: no end seen,
// which happens when the turn ended while the plugin was off.
export const turnSchema = z.object({ turnId: z.string().nullable(), state: z.enum(["started", "completed", "failed", "canceled"]) });
export type Turn = z.infer<typeof turnSchema>;

export type Derived = { status: JobStatus; childAgentId: string | null };

// A job's roots are its agents with the watch label; its tree is the roots and every agent whose
// parent chain reaches one, nested watched jobs included. Archived agents stay in the tree.
export function treeOf(roots: AgentFacts[], agents: Iterable<AgentFacts>): AgentFacts[] {
  const children = new Map<string, AgentFacts[]>();
  for (const agent of agents) {
    if (agent.parentId) children.set(agent.parentId, [...(children.get(agent.parentId) ?? []), agent]);
  }
  const tree = new Map(roots.map((root) => [root.id, root]));
  for (const agent of tree.values()) {
    for (const child of children.get(agent.id) ?? []) if (!tree.has(child.id)) tree.set(child.id, child);
  }
  return [...tree.values()];
}

// The status of one job, the first rule that matches. `previous` is the last status reported.
// Archived agents count only through an archived root: a job archived after it ended reports
// nothing more. Null: nothing to report yet, such as a Lead that was never prompted.
export function deriveJob(roots: AgentFacts[], tree: AgentFacts[], turnOf: (agentId: string) => Turn | undefined, previous: JobStatus | null, now: number): Derived | null {
  const live = tree.filter((agent) => !agent.archived);
  const childOf = (agent: AgentFacts) => (roots.includes(agent) ? null : agent.id);
  // An agent the hooks saw end a turn is being reopened, not starting its first one.
  const state = (agent: AgentFacts) => {
    const turn = turnOf(agent.id);
    return agent.reopened && turn && turn.state !== "started" ? agent.reopened : agent.state;
  };
  const asking = live.find((agent) => state(agent) === "needs_input");
  if (asking) return { status: "NEEDS_INPUT", childAgentId: childOf(asking) };
  if (roots.some((root) => !root.archived && state(root) === "failed")) return { status: "ERROR", childAgentId: null };
  if (live.some((agent) => state(agent) === "running")) {
    const lastUpdate = Math.max(...live.map((agent) => agent.updatedAt));
    return { status: now - lastUpdate >= stalledMs ? "STALLED" : "RUNNING", childAgentId: null };
  }
  const failed = live.find((agent) => state(agent) === "failed");
  if (failed) return { status: "ERROR", childAgentId: childOf(failed) };
  if (roots.some((root) => root.archived)) return previous && settled.has(previous) ? null : { status: "CANCELLED", childAgentId: null };
  const turns = roots.map((root) => turnOf(root.id)?.state);
  if (turns.includes("failed")) return { status: "ERROR", childAgentId: null };
  if (turns.includes("canceled")) return { status: "CANCELLED", childAgentId: null };
  // A Lead has run once the turn hooks saw a turn of it, whoever prompted it, or the daemon recorded
  // a person's prompt before the watch began.
  return roots.every((root, index) => turns[index] !== undefined || root.userPrompted) ? { status: "FINISHED", childAgentId: null } : null;
}

// The body of one report, modeled on Grok Build's statusChange webhook for project chat runs:
// identifiers and the status only. The receiver reads anything more through Paseo's MCP tools.
export function statusBody(fields: {
  timestamp: string;
  id: string;
  runId: string | null;
  status: JobStatus;
  jobId: string;
  serverId: string | null;
  workspaceId: string | null;
  childAgentId: string | null;
}): string {
  const { timestamp, id, runId, status, jobId, serverId, workspaceId, childAgentId } = fields;
  return JSON.stringify({
    event: "statusChange",
    timestamp,
    id,
    ...(runId && { runId }),
    status,
    jobId,
    ...(serverId && { serverId }),
    ...(workspaceId && { workspaceId }),
    ...(childAgentId && { childAgentId }),
  });
}

// pending: written to disk, not sent yet. not_delivered: refused by the webhook, or not sent at all.
// unconfirmed: a timeout, network error or retried status left open whether the receiver took it.
export const deliverySchema = z.object({
  state: z.enum(["pending", "accepted", "not_delivered", "unconfirmed"]),
  at: z.string(),
  reason: z.string().optional(),
});
export type Delivery = z.infer<typeof deliverySchema>;

// One watched job as the app shows it: never a URL or a secret.
const jobView = z.object({
  jobId: z.string(),
  leadId: z.string(),
  title: z.string().nullable(),
  workspaceId: z.string().nullable(),
  status: z.enum(jobStatuses).nullable(),
  eventId: z.string().nullable(),
  delivery: deliverySchema.nullable(),
});
export type JobView = z.infer<typeof jobView>;

// The watched jobs, all of them or those of one workspace, again after each change.
export const watchSubscription = defineSubscription({
  name: "grokbot-bridge.watch",
  input: z.object({ workspaceId: z.string().optional() }),
  event: z.object({ jobs: z.array(jobView) }),
});

// Posts a job's last report again, with the same X-Webhook-ID and body.
export const resendRpc = defineRpc({
  name: "grokbot-bridge.resend",
  input: z.object({ jobId: z.string() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

// status: whether a signing secret exists. export: writes it, made first when there is none, to a
// file on the daemon host and names the file. replace: a new secret, then the same export.
export const statusSecretRpc = defineRpc({
  name: "grokbot-bridge.status-secret",
  input: z.object({ action: z.enum(["status", "export", "replace"]) }),
  output: z.object({ exists: z.boolean(), message: z.string().optional(), error: z.string().optional() }),
});

const clock = (iso: string) => iso.slice(11, 19);

// What the app says about a job's last report.
export function deliveryText(job: JobView): string {
  if (!job.status || !job.delivery) return "Nothing reported yet.";
  const { state, at, reason } = job.delivery;
  if (state === "pending") return `${job.status}: sending…`;
  if (state === "accepted") return `${job.status}: accepted at ${clock(at)} UTC.`;
  return `${job.status}: ${state === "unconfirmed" ? "unconfirmed" : "not delivered"} at ${clock(at)} UTC${reason ? `, ${reason}` : ""}.`;
}

export type BadgeTone = "muted" | "success" | "warning" | "danger" | "info";

const tones: Record<JobStatus, BadgeTone> = {
  NEEDS_INPUT: "warning",
  ERROR: "danger",
  STALLED: "warning",
  RUNNING: "info",
  CANCELLED: "muted",
  FINISHED: "success",
};
const rank: JobStatus[] = ["NEEDS_INPUT", "ERROR", "STALLED", "RUNNING", "CANCELLED", "FINISHED"];
export const failedSend = (job: JobView) => job.delivery?.state === "not_delivered" || job.delivery?.state === "unconfirmed";
// One job on the badge: its status, and "send failed" when its last report did not get through.
const badgeStatus = (job: JobView) => `${job.status ?? "watching"}${failedSend(job) ? " · send failed" : ""}`;

// The workspace badge names the job that most needs a look, a failed send first, then by status,
// counts the workspace's other jobs, and lists every job for screen readers.
export function badgeOf(jobs: JobView[]): { label: string; tone: BadgeTone; accessibilityLabel: string } | null {
  if (jobs.length === 0) return null;
  const order = (job: JobView) => (failedSend(job) ? -1 : job.status ? rank.indexOf(job.status) : rank.length);
  const job = [...jobs].sort((a, b) => order(a) - order(b))[0];
  const more = jobs.length > 1 ? ` +${jobs.length - 1}` : "";
  return {
    label: `Grok · ${job.jobId} · ${badgeStatus(job)}${more}`,
    tone: failedSend(job) ? "danger" : job.status ? tones[job.status] : "muted",
    accessibilityLabel: `Grok Bot jobs: ${jobs.map((each) => `${each.jobId} ${badgeStatus(each)}`).join(", ")}`,
  };
}

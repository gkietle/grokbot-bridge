import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { urlProblem } from "../shared/settings.ts";
import {
  type AgentFacts,
  type Delivery,
  deliverySchema,
  deriveJob,
  type JobStatus,
  jobStatuses,
  type JobView,
  factsOf,
  settled,
  settleMs,
  statusBody,
  treeOf,
  type Turn,
  turnSchema,
} from "../shared/watch.ts";
import { DeliveryError, postWebhook, reasonOf, SendError } from "./send.ts";

type Paseo = PluginHookContext["paseo"];

const prefix = "grokbot-bridge";
const settingsPath = "Settings > Plugins > Grok Bot bridge";
const tickMs = 15_000;
const pageSize = 200;
// Every agent that is not archived, background ones too: a Lead may start its children in the background.
const listing = { filter: { includeBackground: true }, sort: [{ key: "created_at" as const, direction: "asc" as const }] };

// Grok Build's delivery rules: three tries a few seconds apart, each waiting 3 s for an answer; a
// retry after a timeout, a network error or any status outside 2xx and 3xx but these; a redirect is
// neither followed nor retried.
const waits = [1_000, 3_000];
const timeoutMs = 3_000;
const final = new Set([400, 401, 403, 404, 405, 410]);
export const statusRetryable = (status: number) => status >= 400 && !final.has(status);

// The headers of one try. The signature covers the time of the try and the exact body:
// X-Paseo-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>.
export function statusHeaders(secret: string, eventId: string, body: string, now = Date.now()): Record<string, string> {
  const t = Math.floor(now / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return {
    "Content-Type": "application/json",
    "User-Agent": "grokbot-bridge-status/1",
    "X-Webhook-ID": eventId,
    "X-Webhook-Event": "statusChange",
    "X-Paseo-Signature": `t=${t},v1=${v1}`,
  };
}

const report = z.object({ eventId: z.string(), status: z.enum(jobStatuses), body: z.string(), delivery: deliverySchema });
type Report = z.infer<typeof report>;
// queue: reports written before their first try, in order; last: the report tried last.
const job = z.object({
  leadIds: z.array(z.string()),
  title: z.string().nullable(),
  workspaceId: z.string().nullable(),
  queue: z.array(report),
  last: report.nullable(),
});
type Job = z.infer<typeof job>;
// daemon: the daemon process the turn started under.
const turnRecord = turnSchema.extend({ daemon: z.number().optional() });
const stored = z.object({ v: z.literal(1), jobs: z.record(z.string(), job), turns: z.record(z.string(), turnRecord) });
type Stored = z.infer<typeof stored>;

export type WatchDeps = {
  file: string;
  readUrl(): Promise<string>;
  readSecret(): Promise<string | null>;
  // The daemon process the plugin runs under, its parent process by default.
  daemon?: number;
  now?: () => number;
};

// Reports the status of each watched job to the status webhook. Paseo's agent list is the source of
// truth: on every update and every tick one function derives each job's status from its agents, and
// a report goes out only when that status differs from the last one reported. Each report is written
// to disk before its first try, so a restart sends it again with the same X-Webhook-ID; a restart
// then derives every job again from the agents it finds.
export function createWatcher(deps: WatchDeps) {
  const now = deps.now ?? Date.now;
  const daemon = deps.daemon ?? process.ppid;
  let store: Stored = { v: 1, jobs: {}, turns: {} };
  let agents = new Map<string, AgentFacts>();
  // The list being read again, with the updates that arrive meanwhile: newer than the pages read.
  let reloading: Collected | null = null;
  let paseo: Paseo | null = null;
  // The whole list has been read at least once: a Lead missing from it is gone.
  let seeded = false;
  // When the last whole read of the list began. Paseo moves an agent's updatedAt on each timeline
  // event but sends an update only when the agent's state or usage changes.
  let listedAt = -Infinity;
  let refreshing = false;
  let stopped = false;
  let release = () => {};
  // A status the job shows but has not held long enough to report, with the run it belongs to.
  const candidates = new Map<string, { status: JobStatus; runId: string | null; since: number }>();
  const subscribers = new Set<{ workspaceId?: string; push(jobs: JobView[]): Promise<void> }>();

  // Disk writes and sends run one at a time, in order.
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(step: () => Promise<T>): Promise<T> => {
    const next = chain.then(step);
    chain = next.catch((error) => console.error(`${prefix}: job status: ${reasonOf(error)}`));
    return next;
  };

  const loaded = run(async () => {
    const disk = await load(deps.file);
    // A turn that started under a daemon process that is gone was cut off by its restart. One that
    // started under this daemon ended while the plugin was off; the snapshot says whether it failed.
    for (const turn of Object.values(disk.turns)) if (turn.state === "started" && turn.daemon !== daemon) turn.state = "canceled";
    // Turns seen while the file was read are newer than its own.
    store = { ...disk, turns: { ...disk.turns, ...store.turns } };
  });
  void run(deliverQueued);
  const timer = setInterval(evaluate, tickMs);
  timer.unref();

  // The first Paseo handle any hook, RPC or subscription gets starts the watch: plugin code has none
  // before that.
  function attach(api: Paseo | undefined): void {
    if (!api || paseo || stopped) return;
    paseo = api;
    start(api).catch((error) => {
      console.error(`${prefix}: job status: the agent list could not be read: ${reasonOf(error)}`);
      release();
      paseo = null;
    });
  }

  async function start(api: Paseo): Promise<void> {
    await loaded;
    const readAt = now();
    const first = await api.agents.list({ ...listing, page: { limit: pageSize }, subscribe: {} });
    let replay = true;
    const unobserve = first.subscription.subscribe({
      // A snapshot after the first comes after a reconnect: read the whole list again.
      snapshot: (snapshot) => {
        if (!replay) void reload(api, snapshot, now()).catch((error) => console.error(`${prefix}: job status: ${reasonOf(error)}`));
      },
      update: (message) => apply(message),
      error: (error) => console.error(`${prefix}: job status: the agent list subscription failed: ${reasonOf(error)}`),
    });
    replay = false;
    release = () => {
      unobserve();
      void first.subscription.release().catch(() => {});
    };
    if (stopped) release();
    await reload(api, first, readAt);
  }

  // Reads the whole list again, for the updatedAt changes Paseo sent no update for.
  function refresh(): void {
    const api = paseo;
    if (!api || refreshing) return;
    refreshing = true;
    const readAt = now();
    // Collect the updates from the moment the read is asked for: its page may be older than they are.
    const next = collect();
    api.agents
      .list({ ...listing, page: { limit: pageSize } })
      .then((page) => reload(api, page as Page, readAt, next))
      .catch((error) => {
        if (reloading === next) reloading = null;
        console.error(`${prefix}: job status: the agent list could not be read: ${reasonOf(error)}`);
      })
      .finally(() => (refreshing = false));
  }

  type Page = { entries: { agent: unknown }[]; pageInfo?: { nextCursor?: string | null } };
  type Collected = { agents: Map<string, AgentFacts>; removed: Set<string> };
  function collect(): Collected {
    const next = { agents: new Map<string, AgentFacts>(), removed: new Set<string>() };
    reloading = next;
    return next;
  }

  async function reload(api: Paseo, page: Page, readAt: number, next = collect()): Promise<void> {
    const keep = (entries: Page["entries"]) => {
      for (const { agent } of entries) {
        const facts = factsOf(agent);
        if (facts && !next.agents.has(facts.id) && !next.removed.has(facts.id)) next.agents.set(facts.id, facts);
      }
    };
    keep(page.entries);
    let cursor = page.pageInfo?.nextCursor;
    while (cursor && !stopped) {
      const more = (await api.agents.list({ ...listing, page: { limit: pageSize, cursor } })) as Page;
      keep(more.entries);
      cursor = more.pageInfo?.nextCursor;
    }
    if (reloading !== next) return;
    reloading = null;
    agents = next.agents;
    seeded = true;
    listedAt = readAt;
    evaluate();
  }

  function apply(message: unknown): void {
    const { type, payload } = (message ?? {}) as { type?: string; payload?: { kind?: string; agent?: unknown; agentId?: string } };
    if (type !== "agent_update" || !payload) return;
    if (payload.kind === "upsert") {
      const facts = factsOf(payload.agent);
      if (!facts) return;
      const known = agents.get(facts.id);
      if (known && known.updatedAt > facts.updatedAt) return;
      agents.set(facts.id, facts);
      reloading?.agents.set(facts.id, facts);
    } else if (payload.kind === "remove" && payload.agentId) {
      // Archived or deleted: gone from the list either way.
      agents.delete(payload.agentId);
      reloading?.agents.delete(payload.agentId);
      reloading?.removed.add(payload.agentId);
    }
    evaluate();
  }

  // A turn of any agent: written to disk at once for a Lead, with the next write for any other.
  function turn(agentId: string, value: Turn): void {
    store.turns[agentId] = { ...value, daemon };
    if (Object.values(store.jobs).some((job) => job.leadIds.includes(agentId))) void run(save);
    evaluate();
  }

  const latest = (job: Job): Report | null => job.queue.at(-1) ?? job.last;
  const runOf = (report: Report): string | null => (JSON.parse(report.body) as { runId?: string }).runId ?? null;

  // Called from the agent list, the turn hooks and the tick: an error is logged, never thrown into
  // the plugin process that also runs grokbot_send.
  function evaluate(): void {
    try {
      evaluateJobs();
    } catch (error) {
      console.error(`${prefix}: job status: ${reasonOf(error)}`);
    }
  }

  function evaluateJobs(): void {
    if (!paseo || !seeded || stopped) return;
    const at = now();
    const roots = new Map<string, AgentFacts[]>();
    for (const agent of agents.values()) if (agent.jobId) roots.set(agent.jobId, [...(roots.get(agent.jobId) ?? []), agent]);
    // A Lead gone from the list stands in as archived.
    for (const [jobId, job] of Object.entries(store.jobs)) {
      if (!roots.has(jobId)) roots.set(jobId, job.leadIds.map((id) => gone(id, job)));
    }
    let changed = false;
    for (const [jobId, leads] of roots) {
      leads.sort((a, b) => a.createdAt - b.createdAt);
      const lead = leads[0];
      const job = (store.jobs[jobId] ??= { leadIds: [], title: null, workspaceId: null, queue: [], last: null });
      const ids = leads.map((agent) => agent.id);
      if (ids.join() !== job.leadIds.join() || (!lead.archived && (lead.title !== job.title || lead.workspaceId !== job.workspaceId))) {
        job.leadIds = ids;
        if (!lead.archived) Object.assign(job, { title: lead.title, workspaceId: lead.workspaceId });
        changed = true;
      }
      const last = latest(job);
      const derived = deriveJob(leads, treeOf(leads, agents.values()), (id) => store.turns[id], last?.status ?? null, at);
      const turn = store.turns[lead.id];
      const runId = lead.activeTurnId ?? turn?.turnId ?? null;
      // Each run ends once: an end status repeats only for a Lead turn the hooks saw end after the
      // last report, such as a follow-up that started and ended between two looks at the list.
      const newRun = !!last && settled.has(last.status) && !!turn?.turnId && turn.state !== "started" && turn.turnId !== runOf(last);
      if (!derived || (derived.status === last?.status && !newRun)) {
        candidates.delete(jobId);
        continue;
      }
      const candidate = candidates.get(jobId);
      const since = candidate?.status === derived.status && candidate.runId === runId ? candidate.since : at;
      candidates.set(jobId, { status: derived.status, runId, since });
      if (settled.has(derived.status) && at - since < settleMs) continue;
      // STALLED only once a read of the whole list, begun after the job looked stalled, confirms it.
      if (derived.status === "STALLED" && listedAt < since) {
        refresh();
        continue;
      }
      candidates.delete(jobId);
      // An end status held for 30 s means every Lead stopped: a turn still marked started ended while
      // the plugin was off. Mark it ended, or a later daemon restart would count it as cut off. How it
      // ended stays with what the agent shows.
      if (settled.has(derived.status)) {
        for (const root of leads) if (store.turns[root.id]?.state === "started") store.turns[root.id].state = "completed";
      }
      const body = statusBody({
        timestamp: new Date(at).toISOString(),
        id: lead.id,
        runId,
        status: derived.status,
        jobId,
        serverId: serverIdOf(lead.id),
        workspaceId: job.workspaceId,
        childAgentId: derived.childAgentId,
      });
      job.queue.push({ eventId: randomUUID(), status: derived.status, body, delivery: { state: "pending", at: new Date(at).toISOString() } });
      changed = true;
    }
    if (!changed) return;
    notify();
    void run(deliverQueued);
  }

  function gone(id: string, job: Job): AgentFacts {
    return { id, parentId: null, jobId: null, title: job.title, workspaceId: job.workspaceId, createdAt: 0, updatedAt: 0, archived: true, activeTurnId: null, userPrompted: true, state: "stopped", reopened: null };
  }

  function serverIdOf(agentId: string): string | null {
    try {
      return paseo?.agents.ref(agentId).address.serverId ?? null;
    } catch {
      return null;
    }
  }

  async function deliverQueued(): Promise<void> {
    for (const [jobId, job] of Object.entries(store.jobs)) {
      while (job.queue.length > 0 && !stopped) {
        // Written before its first try, so a restart sends it again with the same id.
        await save();
        const next = job.queue[0];
        next.delivery = await send(jobId, next);
        job.queue.shift();
        job.last = next;
        await save();
        notify();
      }
    }
  }

  async function send(jobId: string, next: Report): Promise<Delivery> {
    let posted = false;
    try {
      const url = await deps.readUrl();
      if (!url) throw new SendError(`no status webhook URL is saved; set one in ${settingsPath}`);
      if (urlProblem(url)) throw new SendError(`the status webhook URL is not an https URL; fix it in ${settingsPath}`);
      const secret = await deps.readSecret();
      if (!secret) throw new SendError(`there is no signing secret yet; press Export in ${settingsPath}`);
      posted = true;
      const tries = await postWebhook({ url, headers: () => statusHeaders(secret, next.eventId, next.body, now()), timeoutMs }, next.body, undefined, waits, statusRetryable);
      console.log(`${prefix}: job ${jobId} ${next.status} ${next.eventId} accepted (${tries} ${tries === 1 ? "try" : "tries"})`);
      return { state: "accepted", at: new Date(now()).toISOString() };
    } catch (error) {
      const reason = reasonOf(error);
      const state = posted && !(error instanceof DeliveryError && error.refused) ? "unconfirmed" : "not_delivered";
      console.error(`${prefix}: job ${jobId} ${next.status} ${next.eventId} ${state === "unconfirmed" ? "unconfirmed" : "not delivered"}: ${reason}`);
      return { state, at: new Date(now()).toISOString(), reason };
    }
  }

  async function save(): Promise<void> {
    // After a restart a turn record is what tells an agent the daemon reopens from a new one, Leads
    // and their children alike. Kept for every agent still listed, and all of them until the list is read.
    const leads = new Set(Object.values(store.jobs).flatMap((job) => job.leadIds));
    const turns = Object.fromEntries(Object.entries(store.turns).filter(([id]) => !seeded || leads.has(id) || agents.has(id)));
    await mkdir(dirname(deps.file), { recursive: true, mode: 0o700 });
    const temporary = `${deps.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ ...store, turns })}\n`, { mode: 0o600 });
      await rename(temporary, deps.file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  function views(workspaceId?: string): JobView[] {
    return Object.entries(store.jobs)
      .filter(([, job]) => workspaceId === undefined || job.workspaceId === workspaceId)
      .map(([jobId, job]) => {
        const latest = job.queue.at(-1) ?? job.last;
        return {
          jobId,
          leadId: job.leadIds[0] ?? "",
          title: job.title,
          workspaceId: job.workspaceId,
          status: latest?.status ?? null,
          eventId: latest?.eventId ?? null,
          delivery: latest?.delivery ?? null,
        };
      });
  }

  function notify(): void {
    for (const subscriber of subscribers) void subscriber.push(views(subscriber.workspaceId)).catch(() => {});
  }

  return {
    attach,
    turn,
    // The jobs a subscriber sees now and after each change, until `signal` aborts.
    watch(workspaceId: string | undefined, push: (jobs: JobView[]) => Promise<void>, signal: AbortSignal): void {
      const subscriber = { workspaceId, push };
      subscribers.add(subscriber);
      signal.addEventListener("abort", () => subscribers.delete(subscriber), { once: true });
      void loaded.then(() => push(views(workspaceId))).catch(() => {});
    },
    // Posts the job's last report again, with its id and body: a receiver that has it drops it.
    async resend(jobId: string): Promise<{ ok: boolean; message: string }> {
      await loaded;
      const job = store.jobs[jobId];
      if (!job?.last) return { ok: false, message: "Nothing to resend: no report for this job was sent yet." };
      if (job.queue.length > 0) return { ok: false, message: "A report for this job is being sent; try again when it ends." };
      const last = job.last;
      const delivery = await run(async () => {
        last.delivery = await send(jobId, last);
        await save();
        notify();
        return last.delivery;
      });
      return delivery.state === "accepted"
        ? { ok: true, message: `Resent ${last.status} ${last.eventId}: accepted.` }
        : { ok: false, message: `Resent ${last.status} ${last.eventId}: ${delivery.state === "unconfirmed" ? "unconfirmed" : "not delivered"}, ${delivery.reason}.` };
    },
    // Re-derives every job now; the tick does the same every 15 s.
    evaluate,
    // Resolves once the reports already started are written and sent.
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      release();
      subscribers.clear();
      await chain;
    },
  };
}

// The stored jobs; a missing file is none, a damaged one is set aside and logged.
async function load(file: string): Promise<Stored> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { v: 1, jobs: {}, turns: {} };
    throw error;
  }
  try {
    return stored.parse(JSON.parse(text));
  } catch {
    const aside = `${file}.damaged-${Date.now()}`;
    await rename(file, aside);
    console.error(`${prefix}: job status: ${file} was damaged; it was moved to ${aside} and every job starts again unreported`);
    return { v: 1, jobs: {}, turns: {} };
  }
}

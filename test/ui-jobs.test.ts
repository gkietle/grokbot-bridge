import assert from "node:assert/strict";
import { test } from "node:test";
import { jobHint, jobsSummary, reportRow, type Resend, workspaceBadge, workspaceName } from "../client/jobs.ts";
import type { JobView } from "../shared/watch.ts";

const at = "2026-12-16T10:33:04.000Z";
const job = (jobId: string, fields: Partial<JobView> = {}): JobView => ({
  jobId,
  leadId: `lead-${jobId}`,
  title: `Lead of ${jobId}`,
  workspaceId: "wks_1",
  status: "RUNNING",
  eventId: `event-${jobId}`,
  delivery: { state: "accepted", at },
  ...fields,
});
const failed = (jobId: string, fields: Partial<JobView> = {}) =>
  job(jobId, { status: "FINISHED", delivery: { state: "unconfirmed", at, reason: "3 tries failed (HTTP 503; HTTP 503; HTTP 503)" }, ...fields });

test("a workspace without watched jobs shows no badge", () => {
  assert.equal(workspaceBadge([]), null);
});

test("the badge names the workspace's one job and its status", () => {
  assert.deepEqual(workspaceBadge([job("PER-1")]), { label: "Grok · PER-1 · RUNNING", tone: "info", accessibilityLabel: "Grok Bot jobs: PER-1 RUNNING" });
  assert.equal(workspaceBadge([job("PER-1", { status: null, eventId: null, delivery: null })])?.label, "Grok · PER-1 · watching");
});

test("with several jobs, the badge names the one that most needs a look and counts the rest", () => {
  const badge = workspaceBadge([job("PER-1", { status: "FINISHED" }), job("PER-2", { status: "NEEDS_INPUT" }), job("PER-3")]);
  assert.equal(badge?.label, "Grok · PER-2 · NEEDS_INPUT +2");
  assert.equal(badge?.tone, "warning");
  assert.equal(badge?.accessibilityLabel, "Grok Bot jobs: PER-1 FINISHED, PER-2 NEEDS_INPUT, PER-3 RUNNING");
});

test("a failed send outranks every status in the badge", () => {
  const badge = workspaceBadge([job("PER-1", { status: "NEEDS_INPUT" }), failed("PER-2")]);
  assert.equal(badge?.label, "Grok · PER-2 · FINISHED · send failed +1");
  assert.equal(badge?.tone, "danger");
});

test("the Watched jobs header counts the jobs and names those whose last send failed", () => {
  assert.equal(jobsSummary([], true).error, null);
  assert.match(jobsSummary([], true).hint, /^None yet\./);
  const summary = jobsSummary([job("PER-1"), failed("PER-2"), job("PER-3", { delivery: { state: "not_delivered", at, reason: "HTTP 404" } })], true);
  assert.match(summary.hint, /^3 watched\./);
  assert.equal(summary.error, "Last send failed: PER-2, PER-3.");
  // A send that is still on its way has not failed.
  assert.equal(jobsSummary([job("PER-1", { delivery: { state: "pending", at } })], true).error, null);
});

test("the header says where Open is: on the jobs, or in the sidebar's Grok jobs", () => {
  assert.match(jobsSummary([job("PER-1")], true).hint, /Open goes to the job's Lead\./);
  assert.match(jobsSummary([job("PER-1")], false).hint, /Grok jobs, in the sidebar, lists them with Open/);
});

test("a job's hint gives its status and workspace as the sidebar names it", () => {
  const name = workspaceName({ projectDisplayName: "checkout-api", title: null, name: "main" });
  assert.equal(jobHint(job("PER-1"), name), "RUNNING · checkout-api › main");
  assert.equal(workspaceName({ projectDisplayName: "checkout-api", title: "Login fix", name: "main" }), "checkout-api › Login fix");
  // The app does not know the workspace, such as after it was archived: its id.
  assert.equal(jobHint(job("PER-1"), null), "RUNNING · workspace wks_1");
  assert.equal(jobHint(job("PER-1", { workspaceId: null, status: null }), null), "Not started · no workspace");
});

test("a delivered report is a hint, a failed send an error", () => {
  assert.deepEqual(reportRow(job("PER-1"), undefined), { actionLabel: "Resend", disabled: false, hint: "RUNNING: accepted at 10:33:04 UTC.", error: null });
  assert.deepEqual(reportRow(failed("PER-1"), undefined), {
    actionLabel: "Resend",
    disabled: false,
    error: "FINISHED: unconfirmed at 10:33:04 UTC, 3 tries failed (HTTP 503; HTTP 503; HTTP 503).",
  });
});

test("Resend is off with nothing to resend, while a report is sent, and while a Resend runs", () => {
  assert.equal(reportRow(job("PER-1", { status: null, eventId: null, delivery: null }), undefined).disabled, true);
  assert.equal(reportRow(job("PER-1", { delivery: { state: "pending", at } }), undefined).disabled, true);
  const sending: Resend = { eventId: "event-PER-1", before: at, state: "sending" };
  assert.deepEqual(reportRow(failed("PER-1"), sending), { actionLabel: "Resending…", disabled: true, error: reportRow(failed("PER-1"), undefined).error });
});

test("after a Resend, the row says it was resent and how it went", () => {
  const later = "2026-12-16T10:41:02.000Z";
  const pressed = { eventId: "event-PER-1", before: at };
  const accepted = job("PER-1", { status: "FINISHED", delivery: { state: "accepted", at: later } });
  assert.deepEqual(reportRow(accepted, { ...pressed, state: "done", ok: true, message: "Resent FINISHED event-PER-1: accepted." }), {
    actionLabel: "Resend",
    disabled: false,
    hint: "Resent. FINISHED: accepted at 10:41:02 UTC.",
    error: null,
  });
  const stillFailing = failed("PER-1", { delivery: { state: "unconfirmed", at: later, reason: "3 tries failed (HTTP 503; HTTP 503; HTTP 503)" } });
  assert.equal(
    reportRow(stillFailing, { ...pressed, state: "done", ok: false, message: "Resent FINISHED event-PER-1: unconfirmed, 3 tries failed." }).error,
    "Resent. FINISHED: unconfirmed at 10:41:02 UTC, 3 tries failed (HTTP 503; HTTP 503; HTTP 503).",
  );
});

test("a Resend that sent nothing shows why", () => {
  const refused: Resend = { eventId: "event-PER-1", before: at, state: "done", ok: false, message: "Not resent: the daemon did not answer." };
  assert.equal(reportRow(failed("PER-1"), refused).error, "Not resent: the daemon did not answer.");
});

test("a new report replaces what the row said about a Resend of the one before", () => {
  const resent: Resend = { eventId: "event-old", before: at, state: "done", ok: false, message: "Not resent: the daemon did not answer." };
  assert.deepEqual(reportRow(job("PER-1"), resent), reportRow(job("PER-1"), undefined));
  assert.equal(reportRow(job("PER-1"), { eventId: "event-old", before: at, state: "sending" }).actionLabel, "Resend");
});

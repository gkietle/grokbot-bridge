import { protocolVersion } from "../shared/routine.ts";

// Which events the bridge posts and which it holds, copied from the event table of the playbook that
// sends them (playbooks/supervisor.md in the team skill). The bridge cannot read that file at run
// time, so this copy and its test (test/hold.test.ts) are the only link: change them together.
export const tableSource = "the event table in playbooks/supervisor.md of the team skill";

// Posted whatever the state: decision, reply, applied. A report is posted in four states and held in
// two; a ping is held. A type or state this table does not name is posted.
// docs/hold-table.json has this table as data. test/hold-table.test.ts reads the sets below from this
// file's text, so renaming or reformatting one fails it. It does not catch a new `if` in holdOf for a
// type or state that no row lists.
const posted = new Set(["decision", "reply", "applied"]);
const postedReportStates = new Set(["done", "failed", "blocked", "pr_ready"]);
const heldReportStates = new Set(["opened", "handover"]);
const knownStates = new Set([...postedReportStates, ...heldReportStates]);
const heldTypes = new Set(["ping"]);

// A message id the supervisor wrote, such as s20261208-13.
const supervisorId = /(?<![\w-])s\d{8}-\d+(?![\w-])/;

// Whether any string value in the parsed event names a supervisor message id. The match runs on the
// decoded strings, so an id after an escape such as \n or \u0020 is found.
function namesSupervisorId(value: unknown): boolean {
  if (typeof value === "string") return supervisorId.test(value);
  if (Array.isArray(value)) return value.some(namesSupervisorId);
  if (typeof value === "object" && value !== null) return Object.values(value).some(namesSupervisorId);
  return false;
}

export type Held = { eventId: string; type: string; state?: string };

// The event to hold, or null to post. Never throws on bad input: anything that is not a version 1
// event the table names is posted.
export function holdOf(text: string): Held | null {
  let event: unknown;
  try {
    event = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null || Array.isArray(event)) return null;
  const { v, id, type, state } = event as Record<string, unknown>;
  if (v !== protocolVersion || typeof type !== "string" || posted.has(type)) return null;
  const eventId = typeof id === "string" ? id : "";
  if (heldTypes.has(type)) {
    // A ping that names a message of the supervisor may be the answer to it: post it.
    if (namesSupervisorId(event)) return null;
    // The state of a ping is the agent's text: name it only when it is one the table knows.
    return { eventId, type, ...(typeof state === "string" && knownStates.has(state) ? { state } : {}) };
  }
  if (type === "report" && typeof state === "string") {
    if (heldReportStates.has(state)) return { eventId, type, state };
    if (postedReportStates.has(state)) return null;
  }
  return null;
}

// What the agent is told, naming the state when there is one.
export function heldText({ type, state }: Held): string {
  return `Held locally, not posted (type=${type}${state === undefined ? "" : `, state=${state}`})`;
}

// One log line, with the event's id as JSON text cut to 80 characters so a long or odd id cannot
// break the line. Never the webhook key, the URL or the event's text.
export function heldLine(prefix: string, id: string, agentId: string, held: Held): string {
  const eventId = JSON.stringify(held.eventId.slice(0, 80));
  return `${prefix}: ${id} from ${agentId} held, not posted (event=${eventId} type=${held.type}${held.state === undefined ? "" : ` state=${held.state}`})`;
}

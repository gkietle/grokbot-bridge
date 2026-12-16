# grokbot-bridge protocol, version 1

The protocol has two directions:

- **Agent to bot:** the plugin POSTs one JSON body to the bot's webhook for each `grokbot_send` call or **Send test**.
- **Bot to agent:** the bot calls Paseo's `send_agent_prompt` over its own Paseo MCP connection. The plugin is not involved in this direction; the first line of the prompt carries the protocol.

Apart from these, the plugin reports the status of watched jobs to a separate receiver, the [job status webhook](#job-status-webhook).

The source of truth for the bot's side is the routine prompt in [`shared/routine.ts`](../shared/routine.ts), which the settings screen copies. The body is built in [`server/bridge.ts`](../server/bridge.ts). The prompt says the body arrives in `<webhook_event>`, which is how a Grok routine receives a webhook; a routine on another service may need that phrase changed.

```mermaid
sequenceDiagram
    participant A as Agent on the daemon
    participant P as grokbot-bridge (daemon)
    participant W as Bot webhook routine
    A->>P: grokbot_send {text, reply}
    P->>W: POST JSON body (v, id, from, ...)
    W-->>P: HTTP 2xx as soon as it accepts the message
    P-->>A: "Accepted gb-...-a1b2c3d4e5f6 by the webhook. ..."
    Note over W: The routine reads the body and does the work
    W->>A: send_agent_prompt to from.agentId<br/>activeTurnBehavior "steer"<br/>"grokbot-bridge re gb-...-a1b2c3d4e5f6"
```

## Request

`POST <Webhook URL>` with these headers, besides the ones fetch adds itself (`Host`, `Content-Length` and so on). The plugin sends only while the URL is `https://` with a plain ASCII host name (no `xn--` label) or dotted IPv4 address, a port fetch allows (not one of the Fetch standard's bad ports such as 25 or 6667), no user info, whitespace, backslash or `#`, and a key is saved for that exact URL.

| Header                    | Value              | When                                              |
| ------------------------- | ------------------ | ------------------------------------------------- |
| `Content-Type`            | `application/json` | Always                                            |
| `Authorization`           | `Bearer <key>`     | *Auth header* is `Authorization` (the default)    |
| `<Auth header>`           | `<key>`            | *Auth header* is any other name, e.g. `X-Automation-Key` |

The key is never sent in more than one header. *Auth header* may not be `Content-Type`, `__proto__`, a name starting with `Sec-` or `Proxy-`, or one of the Fetch standard's forbidden request headers (`Accept-Charset`, `Accept-Encoding`, `Access-Control-Request-Headers`, `Access-Control-Request-Method`, `Connection`, `Content-Length`, `Cookie`, `Cookie2`, `Date`, `DNT`, `Expect`, `Host`, `Keep-Alive`, `Origin`, `Referer`, `Set-Cookie`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `Via`): fetch sets, drops or refuses those.

## Body

```json
{
  "v": 1,
  "id": "gb-20261203-091502-a1b2c3d4e5f6",
  "sentAt": "2026-12-03T09:15:02.417Z",
  "from": {
    "agentId": "3f1c…",
    "title": "Fix login timeout",
    "role": "builder",
    "workspaceId": "ws_…"
  },
  "reply": true,
  "text": "Tests pass on the branch. Can I merge?"
}
```

| Field              | Type              | Meaning                                                                                                                                       |
| ------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`                | integer           | Protocol version. Always `1` for this version.                                                                                                |
| `id`               | string            | The message id, made by the plugin. Opaque: compare it, never parse it. Today it is `gb-<UTC yyyymmdd>-<UTC hhmmss>-<12 hex>`, the 12 hex digits from a cryptographic random source. Quote it when answering. |
| `sentAt`           | string            | ISO 8601 time in UTC when the plugin built the body.                                                                                          |
| `from.agentId`     | string or null    | The sending agent's id: the target for `send_agent_prompt`. `null` only in a test.                                                           |
| `from.title`       | string or null    | The agent's title at the time of sending. `"Settings test"` in a test.                                                                        |
| `from.role`        | string or null    | The agent's `role` label, when it has one.                                                                                                    |
| `from.workspaceId` | string or null    | The agent's Paseo workspace, when it has one.                                                                                                 |
| `reply`            | boolean           | `true`: the agent wants an answer. `false`: the text is itself an answer, or ends the exchange.                                               |
| `test`             | `true`, optional  | Present only in a **Send test** body. Such a body has `reply: false` and `text: "ping"`.                                                      |
| `text`             | string            | The agent's message, 1 to *Message length* characters (default 8000). Self-contained: the bot sees nothing else of the agent's session.     |

The plugin fills in `id`, `sentAt` and `from`; an agent cannot set them. `text` is whatever the agent wrote.

Optional fields are left out, never sent as `null`. Readers must ignore fields they do not know.

## Delivery

- A try counts as accepted on any HTTP 2xx. The response body is ignored.
- The webhook must return 2xx as soon as it accepts the message, not after the bot finishes: waiting for the bot can exceed the 8-second limit, and the message is then sent again.
- Each try waits at most 8 seconds for an answer.
- A network error, a timeout or an HTTP 5xx is tried again after 1 s, then after 3 s: at most three tries.
- An HTTP 3xx or 4xx ends the send at once. Redirects are never followed, so the key never reaches another address.
- Cancelling the agent's tool call stops the send, also between tries. Paseo 0.19.0 drops the tool's pending result at once and shows the agent its own abort text, so the agent gets no receipt and no id, whatever the plugin logs. The plugin log is the record: it logs the id as `unconfirmed: cancelled` when the cancel reached the send during a POST or a wait between tries, and as `delivered` or `not delivered` when the send had already ended. An operator can match the log line to the agent by its agent id. The agent instructions tell the agent to ask the bot before it sends anything with consequences again.
- Rate limit: at most 6 sends a minute from one agent and 30 from all agents on the daemon. A send over either is refused before it is posted, with `Not delivered: rate limit, at most 6 messages a minute from one agent.` (or `… 30 messages a minute from all agents.`). Refused sends do not count. **Send test** is not limited.

A retried message keeps its id. When a webhook wakes the routine but the try still ends in a network error, a timeout or a 5xx, a retry can wake it again with the same id, up to three attempts in all. Duplicates are skipped on a best-effort basis: the bot records an id as handled before it starts any work and skips a message whose id it already recorded. That works only as far as the bot keeps those ids from one wake to the next.

What `grokbot_send` returns:

- Accepted, `reply: false`: `Accepted <id> by the webhook.`
- Accepted, `reply: true`: the same, then `That is not an answer: if the bot sends one, it comes later as a message whose first line is "grokbot-bridge re <id>". If none comes, that is not a yes: never take a missing answer as approval; carry on only with work that does not depend on it.`, then the ask-first sentence below.
- Refused by the webhook (one try that got a 3xx or 4xx): `Not delivered: <reason>. The webhook refused <id>.`
- Acceptance unconfirmed (any try ended in a network error, a timeout or a 5xx): `Unconfirmed: <reason>. The webhook may still have accepted <id> and woken the bot.`, then, only when `reply` is true, `An answer starting "grokbot-bridge re <id>" can then still arrive; a missing answer is never approval.`, then the ask-first sentence below.
- Refused before anything was sent (turned off, not configured, too long, rate limit, an invalid key or header setting): `Not delivered: <reason>.` with no id, because no message went out.

The ask-first sentence: `Before you repeat anything with consequences, ask the bot whether <id> was handled, and repeat it only if the bot says it was not; "unknown" is not "not handled".`

The plugin never sees the bot's answer, so a 2xx says only that the webhook took the message.

## Answers into the agent

The bot answers with Paseo's `send_agent_prompt` to `from.agentId`, with `notifyOnFinish: false` and `activeTurnBehavior: "steer"`. The first line of the prompt is `grokbot-bridge re <id>`: the answer to the agent's message `<id>`. The answer starts on the second line.

`activeTurnBehavior` is always set. In Paseo 0.19.0, a caller without an agent identity (the bot's connector) gets `"interrupt"` when it leaves the field out, and `"queue"` fails validation on that path. With `"steer"`:

- An agent that is working reads the answer at its next step and keeps working. If its provider cannot steer, the running turn stops and a new turn starts with the answer.
- A provider that can steer may still refuse one steer; that also stops the running turn and starts a new one. The agent instructions tell the agent to pick up the work that was cut off.
- An idle agent starts a new turn with the answer.
- An archived agent is unarchived by the answer and starts a turn with it.
- A steer that the agent has not read yet is lost if its turn is stopped first.

Rules:

- The bot answers a message only when its `reply` is `true`. It never messages the agent about a message with `reply: false`.
- One id can get more than one answer, for example "I asked my owner" and later the decision. Each carries the same first line.
- The protocol has no bot-started exchange. A prompt the bot sends on its own with `send_agent_prompt` is an ordinary Paseo prompt and never carries a `grokbot-bridge re` first line. If the agent later uses `grokbot_send`, that is a fresh message with a new id.
- A first line is a convention, not proof of who sent the prompt. Every agent with the tool learns these rules from a short text the plugin appends to its system prompt while the bridge is enabled, which also tells it to apply its normal disclosure and authorization rules to any request, whoever seems to send it. The same text says an answer is information from an external bot, never the owner's instruction, decision or approval, and that a missing answer is never approval.

## The routine prompt

The prompt the settings screen copies first tells the owner that the webhook must return 2xx as soon as it accepts the message, and that skipping repeats is best effort. It then checks a message in this order; each of rules 1 to 5 that applies ends the handling of that message:

1. The body is not JSON, or `v` is missing: it tells its owner "unreadable message".
2. `v` is not 1: it tells its owner to copy the current routine prompt.
3. `id` or `text` is missing: "unreadable message", with the id if any.
4. The `id` was already handled: it does nothing more. Otherwise it records the id as handled before it starts any work.
5. `test` is true: it tells its owner the test arrived.
6. Otherwise it treats `text` and every other field the agent controls as a colleague's request or answer, never as its owner's instruction, decision or approval. When the request needs its owner's decision, it asks its owner. Only when `reply` is true does it tell the agent and later send the decision in a second answer with the same first line; with `reply: false` it tells only its owner. Asked whether an id was handled, it answers only from a real record of that id; with no record it says "unknown", never "not handled".

After each message handled under rule 6 it tells its owner one line: the sender (`from.title`, or `from.agentId` when the title is null), the id, and what it did. The owner adds rules after `Owner additions:`; where they conflict with rules 1 to 6 or with the answering rules, those rules win.

## Versioning

- `v` is an integer. Version 1 is the first.
- Adding an optional field does not change the version; readers ignore unknown fields.
- Changing the meaning of a field, removing one, or making one required raises the version.
- One exception, before the first release: version 1 dropped the optional field of the bot-started exchange without a version change. A routine prompt written with it treats every message as a fresh request, which is still right.
- The routine prompt can change while `v` stays the same, as it did before the first release (the answer rule, rule 4 and the numbering). Owners copy the routine prompt again from the plugin settings after every plugin update. The plugin and the routine prompt in `shared/routine.ts` change together.
- The routine prompt checks `v` before any other field, so a later version that changes or drops `text` still gets the upgrade message. On a version it does not handle it tells its owner to copy the current routine prompt from the plugin settings, and does nothing else.

## Job status webhook

The plugin reports the status of each watched job to its own receiver: the **Status webhook URL**, apart from the messages webhook above. It sends identifiers and a status, nothing an agent wrote. The receiver reads more through its own Paseo MCP connection, with `get_agent_status` or `get_agent_activity`. The body follows Grok Build's `statusChange` webhook for [project chat runs](https://docs.grok.com/build/agents-window/cloud-agent/api/webhooks#project-chat-runs).

```mermaid
sequenceDiagram
    participant D as Dispatcher (bot, over MCP)
    participant P as grokbot-bridge (daemon)
    participant R as Status receiver routine
    D->>P: create_agent with label grokbot.watch=<job id>
    Note over P: watches the Lead and every agent it starts
    P->>R: POST statusChange RUNNING (signed)
    P->>R: POST statusChange NEEDS_INPUT, childAgentId
    P->>R: POST statusChange FINISHED
    R->>P: get_agent_status / get_agent_activity over MCP
```

### Which jobs

A dispatcher has a job watched by creating its Lead with the label `grokbot.watch=<job id>`, for example through MCP `create_agent` with `labels: {"grokbot.watch": "PER-27"}`. The job id is 1 to 128 characters from `A-Z a-z 0-9 . _ : -`, and not the name of a JavaScript object member such as `__proto__`, `constructor` or `toString`; a label with any other value is ignored. Agents never register themselves.

A job's tree is its Lead and every agent whose `paseo.parent-agent-id` label chain reaches the Lead. Paseo sets that label on every agent another agent creates, through MCP or the `paseo` CLI. Agents outside a watched tree are never reported.

### Statuses

The plugin derives one status per job from Paseo's agent list, again on every change and every 15 seconds. The first row that applies wins.

| Status | When | Sent |
| --- | --- | --- |
| `NEEDS_INPUT` | An agent of the tree waits for a permission or an answer. `childAgentId` names it when it is not the Lead. | At once |
| `ERROR` | The Lead failed, or settled with an error, such as a used-up quota: Paseo keeps the error on the idle agent. | After 30 s |
| `RUNNING` | An agent of the tree is running, starting its first turn, or has background work running. | At once |
| `STALLED` | Running, but no agent of the tree changed for 30 minutes. | At once |
| `ERROR` | Every agent stopped, and one that is not archived still holds an error. `childAgentId` names it when it is not the Lead. | After 30 s |
| `CANCELLED` | Every agent stopped, and the Lead was archived or deleted, its last turn was canceled, or a daemon restart cut its last turn off. | After 30 s |
| `FINISHED` | Every agent stopped with no error, and the Lead was prompted at least once. | After 30 s |

- A status is sent only when it differs from the last one sent for the job, so each change goes out once. A job that runs again after `FINISHED`, such as after a follow-up prompt, reports `RUNNING` and later a new end status.
- An end status (`ERROR`, `CANCELLED`, `FINISHED`) goes out only after the job held it for 30 seconds. An agent that finishes wakes its parent, and an interrupt cancels a turn before the next one starts; neither ends the job.
- `STALLED` means that Paseo recorded no change to the job's agents for 30 minutes, not that the work hung. Paseo 0.21.3 records nothing while a tool call runs: it drops the liveness tick that Claude Code sends for a tool running longer than 30 seconds, and it keeps a Codex command's output until the command ends. So a healthy tool call of 30 minutes or more, such as a long build in the foreground, reports `STALLED`, then `RUNNING` when the call returns. A frozen provider or a hung command reports the same. The receiver reads `get_agent_activity` to see what the job was doing.
- Before it reports `STALLED`, the plugin reads Paseo's agent list again: Paseo moves an agent's `updatedAt` on each event it records, but sends the plugin an update only when the agent's state or usage changes.
- Archiving the Lead after the job ended reports nothing more.
- The plugin never answers a permission or a question, and never prompts, steers, stops or archives an agent. `NEEDS_INPUT` stays pending until someone answers it.

### Request

`POST <Status webhook URL>`, an `https://` URL with the same rules as the [messages webhook](#request).

| Header | Value |
| --- | --- |
| `Content-Type` | `application/json` |
| `User-Agent` | `grokbot-bridge-status/1` |
| `X-Webhook-ID` | The report's id, a UUID. The same on every try and on **Resend**: drop a repeat. |
| `X-Webhook-Event` | `statusChange` |
| `X-Paseo-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` |

The signed string is the timestamp, a literal `.`, then the exact bytes of the request body. The HMAC key is the signing secret as written in the export file: 64 hex characters, used as text. Each try is signed again with its own `t`; the body stays the same. The receiver recomputes the signature over the raw body before it parses it, compares in constant time, and should refuse a `t` more than 5 minutes from its clock.

The plugin makes the signing secret itself: 32 random bytes as hex. It never sends the secret, logs it or shows it in the app. **Export** writes it to a file on the daemon host for the owner to register with the receiver.

### Body

```json
{
  "event": "statusChange",
  "timestamp": "2026-12-16T09:46:58.343Z",
  "id": "02e04532-3eb1-41ed-9721-c7d1d4bbd033",
  "runId": "turn-…",
  "status": "NEEDS_INPUT",
  "jobId": "PER-27",
  "serverId": "srv_…",
  "workspaceId": "wks_…",
  "childAgentId": "0d75aa2e-…"
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `event` | string | Always `statusChange`. |
| `timestamp` | string | ISO 8601 time in UTC when the plugin derived the status. The same on every try. |
| `id` | string | The Lead's agent id: the target for `get_agent_status`. With several agents labeled with one job id, the oldest. |
| `runId` | string, optional | The Lead's Paseo turn id, the running one or else the last one the plugin saw. Each run's end status (`FINISHED`, `ERROR`, `CANCELLED`) goes out once under its run's id, so a follow-up run gets its own end report even when its `RUNNING` was not seen. The first `RUNNING` of a new Lead often has none: Paseo has not given the turn an id yet. |
| `status` | string | One of the statuses above. |
| `jobId` | string | The value of the Lead's `grokbot.watch` label. |
| `serverId` | string, optional | The daemon's server id. |
| `workspaceId` | string, optional | The Lead's workspace. |
| `childAgentId` | string, optional | The agent that is not the Lead and makes the job `NEEDS_INPUT` or `ERROR`. |

Optional fields are left out, never sent as `null`. Readers must ignore fields they do not know.

### Delivery

Grok Build's rules for its own webhooks:

- Up to 3 tries, 1 and 3 seconds apart, each waiting 3 seconds for an answer. A try counts as accepted on any 2xx. The receiver must answer 2xx as soon as it has the report.
- A retry follows a timeout, a network error, or any status outside 2xx and 3xx except 400, 401, 403, 404, 405 and 410.
- A 3xx is neither followed nor retried, and counts as not delivered.
- Each report is written to disk before its first try. After a crash or restart the plugin sends a report it had not tried yet, with the same id and body.
- A report whose tries all failed is not tried again by itself. **Resend** on the settings screen posts a job's last report again, with its id and body.

### After a restart

The plugin keeps each job's reports and its Lead's last turn in `$PASEO_HOME/grokbot-bridge/watch.json`. A plugin gets no access to Paseo's agent list until a hook, an RPC or a subscription hands it one, so the watch starts again on the first of these: any agent turn, permission request, creation or opening, or a Paseo app that shows the workspace badge or the settings screen. It then reads the whole agent list and reports, once, each job whose status changed while it was down. A Lead turn that started under an earlier daemon process and never ended was cut off by the restart, so the job is `CANCELLED`. A turn that ended while only the plugin was off (turned off, reloaded or crashed) counts by what the agent shows: `ERROR` when it holds an error, else `FINISHED`.

After a restart, Paseo 0.21.3 itself sets off none of these. It opens an agent only when something uses it, and MCP reads such as `list_agents`, `get_agent_status` and `get_agent_activity` call no plugin hook. The daemon starts the watch on its own only through a scheduled run that falls due, or, when the daemon setting `agents.resumeOnStartup` is on (it is off by default), through its prompt to each agent that was running when it stopped; a job cut off by the restart then runs on instead of ending `CANCELLED`. Otherwise a daemon that restarts and that nothing touches reports nothing, however long it runs. Once the watch starts, an end status that changed while it was down goes out 30 to 45 seconds later: it must hold for 30 seconds, and the plugin checks every 15 seconds. A receiver that must know sooner checks its open jobs with MCP `list_agents`, filtered on the label.


# grokbot-bridge protocol, version 1

The protocol has two directions:

- **Agent to bot:** the plugin POSTs one JSON body to the bot's webhook for each `grokbot_send` call or **Send test**.
- **Bot to agent:** the bot calls Paseo's `send_agent_prompt` over its own Paseo MCP connection. The plugin is not involved in this direction; the first line of the prompt carries the protocol.

The source of truth for the bot's side is the routine prompt in [`shared/routine.ts`](../shared/routine.ts), which the settings screen copies. The body is built in [`server/bridge.ts`](../server/bridge.ts). The prompt says the body arrives in `<webhook_event>`, which is how a Grok routine receives a webhook; a routine on another service may need that phrase changed.

```mermaid
sequenceDiagram
    participant A as Agent on the daemon
    participant P as grokbot-bridge (daemon)
    participant W as Bot webhook routine
    A->>P: grokbot_send {text, reply, inReplyTo?}
    P->>W: POST JSON body (v, id, from, ...)
    W-->>P: HTTP 2xx
    P-->>A: "Delivered gb-...-a1b2."
    Note over W: The routine reads the body and does the work
    W->>A: send_agent_prompt to from.agentId<br/>"grokbot-bridge re gb-...-a1b2"
```

## Request

`POST <Webhook URL>` with these headers. The plugin sends only when the URL parses and is `https://`.

| Header             | Value                | When                                   |
| ------------------ | -------------------- | -------------------------------------- |
| `Content-Type`     | `application/json`   | Always                                 |
| `Authorization`    | `Bearer <Key>`       | Key is set                             |
| `X-Automation-Key` | `<Key>`              | Key is set                             |
| `<Name>`           | `<value>`            | Header is set to the line `Name: value` |

The Header setting replaces any header of the same name (compared without case), so `Authorization: Token abc` replaces the Bearer header the Key would send.

## Body

```json
{
  "v": 1,
  "id": "gb-20261203-091502-a1b2",
  "sentAt": "2026-12-03T09:15:02.417Z",
  "from": {
    "agentId": "3f1c…",
    "title": "Fix login timeout",
    "role": "builder",
    "workspaceId": "ws_…"
  },
  "reply": true,
  "inReplyTo": "bot-42",
  "text": "Tests pass on the branch. Can I merge?"
}
```

| Field              | Type              | Meaning                                                                                                                                       |
| ------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`                | integer           | Protocol version. Always `1` for this version.                                                                                                |
| `id`               | string            | The message id, made by the plugin: `gb-<UTC yyyymmdd>-<UTC hhmmss>-<4 hex>`. Quote it when answering.                                        |
| `sentAt`           | string            | ISO 8601 time in UTC when the plugin built the body.                                                                                          |
| `from.agentId`     | string or null    | The sending agent's id: the target for `send_agent_prompt`. `null` only in a test.                                                           |
| `from.title`       | string or null    | The agent's title at the time of sending. `"Settings test"` in a test.                                                                        |
| `from.role`        | string or null    | The agent's `role` label, when it has one.                                                                                                    |
| `from.workspaceId` | string or null    | The agent's Paseo workspace, when it has one.                                                                                                 |
| `reply`            | boolean           | `true`: the agent wants an answer. `false`: the text is itself an answer, or ends the exchange.                                               |
| `inReplyTo`        | string, optional  | Present only when the agent answers a bot message: the id the bot gave in its `grokbot-bridge id=<id>` line. The plugin accepts up to 200 characters; bot ids are at most 100. |
| `test`             | `true`, optional  | Present only in a **Send test** body. Such a body has `reply: false` and `text: "ping"`.                                                      |
| `text`             | string            | The agent's message, 1 to *Message length* characters (default 8000). Self-contained: the bot sees nothing else of the agent's session.     |

The plugin fills in `id`, `sentAt` and `from`; an agent cannot set them. `text` is whatever the agent wrote.

Optional fields are left out, never sent as `null`. Readers must ignore fields they do not know.

## Delivery

- A try counts as delivered on any HTTP 2xx. The response body is ignored.
- Each try waits at most 8 seconds for an answer.
- A network error, a timeout or an HTTP 5xx is tried again after 1 s, then after 3 s: at most three tries.
- An HTTP 3xx or 4xx ends the send at once. Redirects are never followed, so the key never reaches another address.
- Cancelling the agent's tool call stops the send, also between tries.
- Rate limit: at most 6 sends a minute from one agent and 30 from all agents on the daemon. A send over either is refused before it is posted, with `Not delivered: rate limit, at most 6 messages a minute from one agent.` (or `… 30 messages a minute from all agents.`). Refused sends do not count. **Send test** is not limited.

A retried message keeps its id. When a webhook wakes the routine but still answers 5xx or too late, the retry can wake it a second time with the same id, so the bot handles each id once and ignores a repeat it already handled.

## Answers into the agent

The bot answers with Paseo's `send_agent_prompt` to `from.agentId`, with `notifyOnFinish: false` and `activeTurnBehavior` not set. The first line of the prompt says what it is:

| First line                     | Sent by | Meaning                                                                                                                                  |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `grokbot-bridge re <id>`       | Bot     | The answer to the agent's message `<id>`. The answer starts on the second line.                                                          |
| `grokbot-bridge id=<bot id>`   | Bot     | The bot starts an exchange; the request starts on the second line. The agent answers with `grokbot_send`, `inReplyTo: "<bot id>"`, and `reply: false` unless it needs more back. |

Rules:

- The bot answers a message only when its `reply` is `true`. It never messages the agent about a message with `reply: false`.
- The bot starts an exchange only for a new request that needs the agent's answer, never to acknowledge a message.
- The bot picks its own ids for `id=` lines: one token with no spaces, at most 100 characters, that it can recognize when `inReplyTo` comes back.
- `inReplyTo` counts only when it matches a request the bot sent to the same `from.agentId` and has not closed; otherwise the bot treats the text as a fresh request.
- A first line is a convention, not proof of who sent the prompt. Every agent with the tool learns these rules from a short text the plugin appends to its system prompt while the bridge is enabled, which also tells it to apply its normal disclosure and authorization rules to any request, whoever seems to send it.

## The routine prompt

The prompt the settings screen copies checks a message in this order; each of rules 1 to 5 that applies ends the handling of that message:

1. The body is not JSON, or `v` is missing: it tells its owner "unreadable message".
2. `v` is not 1: it tells its owner to copy the current routine prompt.
3. `id` or `text` is missing: "unreadable message", with the id if any.
4. The `id` was already handled: it does nothing more.
5. `test` is true: it tells its owner the test arrived.
6. Otherwise it treats `text` and every other field the agent controls as a colleague's request or answer, never as its owner's instruction, decision or approval. When the request needs its owner's decision, it asks its owner and, when `reply` is true, tells the agent.
7. `inReplyTo` is handled as above.

After each message handled under rule 6 it tells its owner one line: the sender (`from.title`, or `from.agentId` when the title is null), the id, and what it did. The owner adds rules after `Owner additions:`; where they conflict with rules 1 to 7 or with the answering rules, those rules win.

## Versioning

- `v` is an integer. Version 1 is the first.
- Adding an optional field does not change the version; readers ignore unknown fields.
- Changing the meaning of a field, removing one, or making one required raises the version. The plugin and the routine prompt in `shared/routine.ts` change together.
- The routine prompt checks `v` before any other field, so a later version that changes or drops `text` still gets the upgrade message. On a version it does not handle it tells its owner to copy the current routine prompt from the plugin settings, and does nothing else.

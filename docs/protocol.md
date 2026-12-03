# grokbot-bridge protocol, version 1

The protocol has two directions:

- **Agent to bot:** the plugin POSTs one JSON body to the bot's webhook for each `grokbot_send` call or **Send test**.
- **Bot to agent:** the bot calls Paseo's `send_agent_prompt` over its own Paseo MCP connection. The plugin is not involved in this direction; the first line of the prompt carries the protocol.

The source of truth for the bot's side is the routine prompt in [`shared/routine.ts`](../shared/routine.ts), which the settings screen copies. The body is built in [`server/bridge.ts`](../server/bridge.ts).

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

`POST <Webhook URL>` with these headers:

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
| `inReplyTo`        | string, optional  | Present only when the agent answers a bot message: the id the bot gave in its `grokbot-bridge id=<id>` line. At most 200 characters.          |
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

A retried message keeps its id. When a webhook wakes the routine but still answers 5xx or too late, the retry can wake it a second time with the same id.

## Answers into the agent

The bot answers with Paseo's `send_agent_prompt` to `from.agentId`, with `notifyOnFinish: false`. The first line of the prompt says what it is:

| First line                     | Sent by | Meaning                                                                                                                                  |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `grokbot-bridge re <id>`       | Bot     | The answer to the agent's message `<id>`. The answer starts on the second line.                                                          |
| `grokbot-bridge id=<bot id>`   | Bot     | The bot starts an exchange. The agent answers with `grokbot_send`, `inReplyTo: "<bot id>"`, and `reply: false` unless it needs more back. |

Rules:

- The bot messages the agent only when `reply` is `true`, or when it starts an exchange itself.
- The bot picks its own ids for `id=` lines; any string up to 200 characters that it can recognize when `inReplyTo` comes back.
- Every agent learns these rules from a short text the plugin appends to its system prompt while the bridge is enabled.

## Versioning

- `v` is an integer. Version 1 is the first.
- Adding an optional field does not change the version; readers ignore unknown fields.
- Changing the meaning of a field, removing one, or making one required raises the version. The plugin and the routine prompt in `shared/routine.ts` change together.
- The routine prompt checks `v`. On a version it does not handle it tells its owner to copy the current routine prompt from the plugin settings, and does nothing else.

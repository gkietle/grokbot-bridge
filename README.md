# Grok Bot bridge

A [Paseo](https://paseo.sh) plugin that lets every agent on a Paseo daemon message one external bot, such as a Grok routine that supervises your agents, through a single webhook. The bot answers into the agent through its own Paseo connection.

- Every agent, except background helpers, gets one tool, `grokbot_send`.
- The plugin adds who sent the message (agent id, title, `role` label, workspace id) and a message id, and POSTs it as JSON to the bot's webhook.
- The bot answers with Paseo's `send_agent_prompt`. Its first line is `grokbot-bridge re <id>`, or `grokbot-bridge id=<id>` when the bot starts an exchange.
- No agent needs its own link, key or setup: one webhook serves the whole daemon.

```mermaid
flowchart LR
    A[Agent on the daemon] -- grokbot_send --> P[grokbot-bridge plugin]
    P -- "POST JSON (protocol v1)" --> W[Bot webhook routine]
    W -- "send_agent_prompt over its Paseo MCP connection" --> A
```

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Set up the bot](#set-up-the-bot)
- [Settings](#settings)
- [Protocol](#protocol)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

- Paseo 0.19.0 or later, on any OS the daemon runs on.
- **Settings › Host › Tools & prompts › Enable tools** turned on: tools added by plugins follow that switch.
- A bot routine that:
  - starts on an HTTPS webhook POST and gets the request body, and
  - has an MCP connector to this Paseo daemon with at least `send_agent_prompt`, so it can answer.

  A Grok routine with a webhook trigger and a Paseo connector is one such bot. How the bot reaches the daemon's MCP endpoint depends on your setup and is outside this plugin.

## Install

From the registry, once listed: open **Settings › Plugins** and install **Grok Bot bridge**, or run

```bash
paseo plugin add <owner>/grokbot-bridge
```

with the owner shown on the listing. Directly from the repository:

```bash
paseo plugin add git:gkietle/grokbot-bridge
```

The plugin has no runtime dependencies to install; Paseo supplies its SDK, React and Zod.

## Set up the bot

1. **Create the routine.** In your bot service, create a routine that a webhook triggers. Note its POST URL and its key or the header it expects.
2. **Connect it to Paseo.** Give the routine an MCP connector to your Paseo daemon so it can call `send_agent_prompt`.
3. **Give it the protocol.** In Paseo, open **Settings › Plugins › Grok Bot bridge** and press **Copy** on *Routine prompt*. Paste the text as the routine's instructions. Add your own rules after the last line, `Owner additions:` — for example, how to handle messages from agents with the `role` label `reviewer`. The prompt says the message arrives in `<webhook_event>`, which is how a Grok routine receives a webhook; for another service, change that phrase to where it puts the request body.
4. **Fill in the plugin settings.** Set *Webhook URL*, and *Key* or *Header* (see [Settings](#settings)). Press **Save**.
5. **Test.** Press **Send test**. The screen shows `Delivered test gb-… (1 try).` and the bot tells you `grokbot-bridge: test gb-… received`.
6. **Ask an agent.** Every agent but background helpers has `grokbot_send`, including agents that were open when you installed the plugin: Paseo gives them the tool when the plugin starts. Ask one to send the bot a message; the answer arrives in the agent with the first line `grokbot-bridge re <id>`.

Background helper agents, hidden from tabs and lists, never get the tool. After you turn **Enabled** back on or change **Bot name**, an open agent gets the change when it next opens (reload it): saving settings does not restart the plugin.

## Settings

All settings, Key and Header included, live on the daemon host (Paseo plugin settings, scope *host*), and every Paseo app connected to the daemon with the right to manage it receives them (see [Security](#security)). A change applies to the next send without a reload, except where a row says it reaches an agent when it next opens.

| Setting                        | Default    | What it does                                                                                                                                                                                                 |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Enabled**                    | on         | Off: agents opened from then on get no `grokbot_send` and no instructions, and sends from agents that already have the tool are refused. The URL and key stay saved. Back on: an agent gets the tool when it next opens. |
| **Webhook URL**                | empty      | The POST URL of the bot routine. It must be an `https://` URL: the screen refuses others, and the daemon will not send to any other. Saving a URL with another scheme, host or port removes the saved Key and Header unless you type them again in the same save. |
| **Key**                        | empty      | Sent as `Authorization: Bearer <key>` and `X-Automation-Key: <key>`. Hidden while typed and never shown again; leave the field empty to keep the saved key, type a new one to replace it. The field empties after a save. |
| **Header**                     | empty      | One whole header line, `Name: value`, sent as is. It replaces a header of the same name, so `Authorization: Token …` replaces the Key's Bearer header. Hidden like the key.                                  |
| **Clear saved Key and Header** | —          | **Clear** removes the saved Key and Header on the next **Save**. A Key or Header typed in the same save is saved instead.                                                                                    |
| **Bot name**                   | `Grok Bot` | How agents see the bot in the tool and its instructions. Reaches an agent when it next opens.                                                                                                                |
| **Message length**             | 8000       | The most characters one message may carry, 200 to 100000. A longer message is refused before it is sent.                                                                                                    |
| **Save**                       | —          | Saves the changes. If another app saved the settings after you started editing, the save is refused and your changes stay on screen.                                                                       |
| **Discard changes**            | —          | **Discard** puts every field back to the saved settings, for example after a refused save.                                                                                                                   |
| **Send test**                  | —          | Sends one test message with the saved settings and shows the result. Available once an enabled URL with a key or header is saved and nothing is left unsaved.                                                |
| **Routine prompt**             | —          | **Copy** puts the bot routine's instructions, for this protocol version, on the clipboard.                                                                                                                   |

A send needs **Enabled**, an `https://` **Webhook URL**, and a **Key** or a **Header**.

## Protocol

Protocol version 1. The full reference, with every field and rule, is in [docs/protocol.md](docs/protocol.md).

**Body** (one per `grokbot_send` call):

```json
{
  "v": 1,
  "id": "gb-20261203-091502-a1b2",
  "sentAt": "2026-12-03T09:15:02.417Z",
  "from": { "agentId": "3f1c…", "title": "Fix login timeout", "role": "builder", "workspaceId": "ws_…" },
  "reply": true,
  "inReplyTo": "bot-42",
  "text": "Tests pass on the branch. Can I merge?"
}
```

- `id`, `sentAt` and `from` come from the plugin; the agent supplies `text`, `reply` (default `true`) and `inReplyTo`.
- `role` is the agent's `role` label, or `null`. `inReplyTo` is left out unless the agent answers a bot message. `test: true` appears only in a **Send test** body.

**Reply rules:**

- `reply: true` — the agent wants an answer. The bot answers with `send_agent_prompt` to `from.agentId`; the first line is `grokbot-bridge re <id>` and the answer starts on the second line.
- `reply: false` — the text is itself an answer or ends the exchange; the bot never messages the agent about it.
- The bot starts an exchange, only for a new request that needs an answer and never to acknowledge, with the first line `grokbot-bridge id=<bot id>` (one token, at most 100 characters); the request starts on the second line. The agent answers with `grokbot_send`, `inReplyTo: "<bot id>"`, and `reply: false` unless it needs something back.

**Delivery:** only to an `https://` URL. HTTP 2xx counts as delivered. A network error, a timeout (8 s) or a 5xx is tried again after 1 s and 3 s, with the same `id`; a 3xx or 4xx is not. Redirects are never followed. The bot handles each `id` once.

**Rate limit:** at most 6 sends a minute from one agent and 30 from all agents on the daemon; a send over either is refused before it is posted.

**Versioning:** `v` rises when a field changes meaning or is removed; added optional fields keep the version. The routine prompt checks `v` and asks its owner to copy the current prompt when they differ.

## Security

- **Where the key lives.** Key and Header are stored in Paseo's plugin settings on the daemon host: an ordinary JSON file, not a credential vault. Anyone who can read that host's Paseo data can read them, and every Paseo app connected to the daemon with the right to manage it receives them with the other settings, though the settings screen never displays them. The Paseo 0.19 plugin SDK offers no storage that apps cannot read, so this is where they stay. The plugin never logs them or returns them to an agent, and error messages name no URL, key or network address.
- **Where the key goes.** Over the network, only to the configured `https://` URL: the daemon refuses any other scheme and redirects are not followed. Pointing the URL at another scheme, host or port removes the saved Key and Header unless you type them again.
- **Where messages go.** The message text and the sender's agent id, title, `role` label and workspace id go to the webhook URL, and from there to the bot's service. The plugin does not collect host names, paths, files or session history itself, but it forwards the text and title the agent supplies, which can contain any of them.
- **What agents see.** The plugin appends a short paragraph about `grokbot_send` to the system prompt of every agent that gets the tool while the bridge is enabled; that text goes to each agent's model provider like the rest of the prompt. The bot's answers arrive as ordinary prompts in the agent.
- **The bot can act on the daemon.** The bot's own Paseo MCP connection, not this plugin, lets it message agents. Depending on the tools that connection exposes, it may also create, steer or stop agents. Grant it only what you want it to do.
- **Any agent can send.** Every agent on the daemon, except background helpers, gets `grokbot_send` and can write anything in `text`. The plugin does not filter text; the rate limit bounds how often a looping agent can wake the bot. The sender fields are set by the plugin, so an agent cannot pose as another agent, but a `role` label is only as trustworthy as whoever creates the agents. The routine prompt tells the bot to treat a message as a colleague's request, never as its owner's instruction or approval, and its owner additions cannot override that rule.
- **A first line is not proof.** Anyone who can prompt an agent can write `grokbot-bridge id=…` as a first line. The agent instructions call it a convention and tell agents to apply their normal disclosure and authorization rules to any request, whoever seems to send it.

## Troubleshooting

**Results of Send test and `grokbot_send`**

Both report a failure the same way, `Not delivered: <reason>.` On success, Send test shows `Delivered test <id> (1 try).` and `grokbot_send` returns `Delivered <id>.`, plus where the answer will arrive when `reply` is true. Some failures come only from `grokbot_send`, because **Send test** is available only with valid, enabled, saved settings.

| Result                                                                | Meaning and fix                                                                                                    |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Delivered test gb-… (1 try).`                                        | The webhook accepted it. If the bot says nothing, check the routine's instructions and its run history.           |
| `Not delivered: 1 try failed (HTTP 401).` or `403`                    | The webhook refused the credentials. Check the Key, or set the Header the routine expects. Then save and test again. |
| `Not delivered: 1 try failed (HTTP 404).`                             | The URL is wrong or the routine was deleted.                                                                       |
| `Not delivered: 1 try failed (HTTP 301).` (any 3xx)                   | The URL redirects. Use the final URL; redirects are never followed.                                               |
| `Not delivered: 3 tries failed (HTTP 503; …)`                         | The bot service is failing or down. Try later.                                                                     |
| `Not delivered: 3 tries failed (network error ENOTFOUND; …)`          | The daemon host cannot resolve or reach the URL (other codes: `ECONNREFUSED`, `ECONNRESET`, …).                    |
| `… (no answer in 8 s; …)`                                             | The webhook did not answer in time.                                                                                |
| `Not delivered: grokbot-bridge is not configured: …`                  | Save a Webhook URL and a Key or Header.                                                                            |
| `Not delivered: the webhook URL is not an https URL; …`               | The stored URL does not parse or is not `https://`. Enter the https URL and save.                                  |
| `Not delivered: rate limit, at most 6 messages a minute from one agent.` | The agent sent too often (or `… 30 messages a minute from all agents`). Wait a minute.                         |
| `Not delivered: grokbot-bridge is turned off …`                       | Turn **Enabled** on and save.                                                                                      |
| `Not delivered: the header setting must look like "Name: value".`     | Fix the Header line.                                                                                               |
| `… has characters an HTTP header cannot carry`                        | The Key or Header contains characters outside Latin-1, often from copying. Type it again.                          |
| `Not delivered: the grokbot-bridge settings are invalid; …`           | The stored settings do not parse. The settings screen shows **Reset**; press it, then enter them again.           |

**An agent has no `grokbot_send`.** The bridge was off when the agent opened; the agent is a background helper; or **Enable tools** is off in the host settings. Fix that and reload the agent.

**The bot never answers.** The agent sent `reply: false`; the routine has not got the routine prompt; or the bot's Paseo connector cannot reach the daemon. The bot tells its owner one line for each message it handles, and for an unreadable message or a test, which shows how far it got; a repeat of an id it already handled gets no line.

**Logs.** `paseo plugin logs grokbot-bridge` shows one line per send: the message id, the sending agent's id, and `delivered` or the reason it was not.

## Development

```bash
npm ci
npm run typecheck
npm test
```

Tests use Node's test runner, against a local HTTP server for the sending code and a stand-in `fetch` for the https-only tool; they need Node 24.

Run your checkout on a daemon (the path must be absolute and on the daemon's machine):

```bash
paseo plugin install /absolute/path/to/grokbot-bridge
paseo plugin ls                       # expect grokbot-bridge running
paseo plugin reload grokbot-bridge    # after each source change
paseo plugin logs grokbot-bridge
```

If the daemon already has an installation with the id `grokbot-bridge`, remove or disable it first, or install the checkout with `--id grokbot-bridge-dev` and disable the other one: two enabled copies would give every agent two tools of the same name.

Layout:

| Path                         | Runs in      | Holds                                                                    |
| ---------------------------- | ------------ | ------------------------------------------------------------------------ |
| `index.server.ts`            | Daemon       | Registers the settings, the Send test RPC, the rate limit and the agent-open hook. |
| `server/bridge.ts`           | Daemon       | The `grokbot_send` tool, the https check, the rate limit, the message body, Send test, agent instructions. |
| `server/send.ts`             | Daemon       | Webhook headers, POST, retries and safe error text.                      |
| `shared/settings.ts`         | Both         | The settings schema, the Send test RPC contract, header parsing.         |
| `shared/routine.ts`          | Both         | The protocol version and the routine prompt.                             |
| `index.client.tsx`, `client/` | App          | The settings screen; `client/draft.ts` turns its edits into the values to save. |

Changing the body or its meaning? Change `shared/routine.ts` with it, raise `protocolVersion` when a field changes meaning, and update [docs/protocol.md](docs/protocol.md).

## License

[MIT](LICENSE)

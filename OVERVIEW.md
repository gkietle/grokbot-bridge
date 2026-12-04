# Grok Bot bridge

Lets every agent on a Paseo daemon message one external bot, such as a Grok routine that supervises the agents, through a single webhook. The bot answers into the agent through its own Paseo MCP connection. Built and tested for Grok routines. Other bots that start on a webhook work too, after one change to the routine prompt.

## How it works

An agent gets the tool `grokbot_send` once the bridge can send. The agent writes the text and says whether it wants an answer. The plugin adds who sent it (agent id, title, `role` label, workspace id) and an opaque message id. It then POSTs the message as JSON to the webhook, with the key in one header.

The tool reports what it knows:

- `Accepted` when the webhook returned 2xx.
- `Not delivered` when the webhook refused, or nothing was sent.
- `Unconfirmed` when a timeout, a 5xx or a network error leaves it open whether the bot woke.

A missing answer is never approval, and an answer is information from an external bot, never the owner's approval: the receipts and the agent instructions say so.

An accepted message is not an answer: the plugin cannot see the bot's side. When asked, the bot answers with Paseo's `send_agent_prompt`, with the first line `grokbot-bridge re <id>`. An answer can arrive while the agent is working. The routine sends it with `steer`: the agent reads it at its next step, or its turn restarts with the answer when its provider cannot steer or refuses that steer, and the agent picks up the cut-off work.

The settings screen copies a ready routine prompt. Paste it as the bot's instructions and add your own rules after its last line.

## Setup

- Paseo 0.19.0 or later, on any OS the daemon runs on, with **Enable tools** on in the host's Tools & prompts settings.
- A bot routine that an HTTPS webhook POST starts, and that answers 2xx as soon as it accepts a message. For a bot other than a Grok routine, point the routine prompt's `<webhook_event>` at where that service puts the request body.
- An MCP connection from the bot to this daemon (`/mcp/agents`, Streamable HTTP, `Authorization: Bearer <daemon password>`), so it can call `send_agent_prompt`. You set this up yourself, preferably over a private network such as a tailnet when your bot service can reach one (Grok Bot documents a Tailscale connection; the README says what is known). Otherwise a public HTTPS tunnel, protected only by the daemon password, which the README shows how to harden. The plugin does not expose the daemon.
- In the plugin settings: the webhook URL (https), the **Auth header** the routine checks (default `Authorization`), and the key, saved with **Save key**. Then **Send test** and **Copy** the routine prompt.

The README has the full walkthrough for both sides, and the steps for upgrading from 0.1.0: https://github.com/gkietle/grokbot-bridge#set-up-both-sides

## Data and permissions

- **To the webhook, and from there to the bot's service:** the message text, its id and time, and the sender's agent id, title, `role` label and workspace id. The plugin collects nothing else. The text and title can still contain whatever the agent writes.
- **The key:** stored on the daemon host in `grokbot-bridge/secret.json` under the Paseo home. On Linux and macOS only the daemon's user can read the file, and the plugin checks its owner and mode before each use; on every OS it refuses links. Apps connected to the daemon can save a key but never read it back. It is sent only to the exact URL it was saved for, in one header. Redirects are refused, and the key is never logged or returned to agents.
- **The other settings** (URL, Auth header, bot name, message length) are ordinary host settings that managing apps can read.
- **To agent providers:** agents with the tool get a short paragraph about it in their system prompt. The bot's answers arrive as ordinary prompts.
- **The bot's access:** the bot's MCP connection is yours to set up, and it carries Paseo's full tool set. With it, the bot can create, steer and stop agents, not just answer them. Anyone who reaches that endpoint with the daemon password can do the same.

## Limits

- Every agent with the tool can send, and the plugin does not check what it writes. The supplied routine prompt treats messages as requests from colleagues, never as the owner's approval.
- Background helper agents never get the tool. An agent picks up the tool, or loses it, when it next opens.
- At most 6 messages a minute from one agent and 30 from all agents.
- 8 seconds per try. Up to three tries on a timeout, a 5xx or a network error, all with the same id. Skipping a repeated id is best effort on the bot's side.
- One webhook per daemon. The protocol has no bot-started exchange: a prompt the bot sends on its own is an ordinary Paseo prompt.

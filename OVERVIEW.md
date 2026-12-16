# Grok Bot bridge

Lets every agent on a Paseo daemon message one external bot, such as a Grok routine that supervises the agents, through a single webhook. The bot answers into the agent through its own Paseo MCP connection. The plugin also reports the status of the jobs a bot hands to Paseo to a second, signed webhook. Built and tested for Grok routines. Other bots that start on a webhook work too, after one change to the routine prompt.

## How it works

An agent gets the tool `grokbot_send` once the bridge can send. The agent writes the text and says whether it wants an answer. The plugin adds who sent it (agent id, title, `role` label, workspace id) and an opaque message id. It then POSTs the message as JSON to the webhook, with the key in one header.

The tool reports what it knows:

- `Accepted` when the webhook returned 2xx.
- `Not delivered` when the webhook refused, or nothing was sent.
- `Unconfirmed` when a timeout, a 5xx or a network error leaves it open whether the bot woke.

A missing answer is never approval, and an answer is information from an external bot, never the owner's approval: the receipts and the agent instructions say so.

An accepted message is not an answer: the plugin cannot see the bot's side. When asked, the bot answers with Paseo's `send_agent_prompt`, with the first line `grokbot-bridge re <id>`. An answer can arrive while the agent is working. The routine sends it with `steer`: the agent reads it at its next step, or its turn restarts with the answer when its provider cannot steer or refuses that steer, and the agent picks up the cut-off work.

The settings screen copies a ready routine prompt. Paste it as the bot's instructions and add your own rules after its last line.

**Job status reports.** A bot that creates a Lead agent with the label `grokbot.watch=<job id>` gets a report each time that job's status changes: `RUNNING`, `NEEDS_INPUT`, `STALLED`, `ERROR`, `CANCELLED` or `FINISHED`. A job is the Lead and every agent it starts. `FINISHED` comes only when all of them stopped with no error. An agent that waits for a permission makes the job `NEEDS_INPUT`, and the plugin never answers it. The plugin reads Paseo's agent list, so it also catches up after a restart, once an app, an agent or a scheduled run touches the daemon. Each report goes once, signed with HMAC-SHA256 in `X-Paseo-Signature`, to the status webhook. In the app, a badge under each watched workspace shows the job and its status, and **Grok jobs** in the sidebar lists the watched jobs with **Open** for each Lead and a **Resend** button.

## Setup

- Paseo 0.19.0 or later, on any OS the daemon runs on, with **Enable tools** on in the host's Tools & prompts settings.
- A bot routine that an HTTPS webhook POST starts, and that answers 2xx as soon as it accepts a message. For a bot other than a Grok routine, point the routine prompt's `<webhook_event>` at where that service puts the request body.
- An MCP connection from the bot to this daemon (`/mcp/agents`, Streamable HTTP, `Authorization: Bearer <daemon password>`), so it can call `send_agent_prompt`. You set this up yourself, preferably over a private network such as a tailnet when your bot service can reach one (Grok Bot documents a Tailscale connection; the README says what is known). Otherwise a public HTTPS tunnel, protected only by the daemon password, which the README shows how to harden. The plugin does not expose the daemon.
- In the plugin settings: the webhook URL (https), the **Auth header** the routine checks (default `Authorization`), and the key, saved with **Save key**. Then **Send test** and **Copy** the routine prompt.

- For job status reports: a second webhook routine that verifies `X-Paseo-Signature`, its URL as **Status webhook URL**, and the signing secret that **Export** writes to a file on the daemon host, registered with that routine.

The README has the full walkthrough for both sides, and the steps for upgrading from 0.1.0: https://github.com/gkietle/grokbot-bridge#set-up-both-sides

## Data and permissions

- **To the webhook, and from there to the bot's service:** the message text, its id and time, and the sender's agent id, title, `role` label and workspace id. The plugin collects nothing else. The text and title can still contain whatever the agent writes.
- **To the status webhook:** for jobs a dispatcher labeled only, the job id, the Lead's agent id, its turn id, workspace id, the daemon's server id, the status, and the id of a child that needs input or failed. No titles, text, permission details or error messages.
- **The key:** stored on the daemon host in `grokbot-bridge/secret.json` under the Paseo home. On Linux and macOS only the daemon's user can read the file, and the plugin checks its owner and mode before each use; on every OS it refuses links. Apps connected to the daemon can save a key but never read it back. It is sent only to the exact URL it was saved for, in one header. Redirects are refused, and the key is never logged or returned to agents.
- **The status signing secret:** made by the plugin and stored on the daemon host in `grokbot-bridge/status-secret.json` under the Paseo home, with the same checks as the key. **Export** writes it to a second file beside it for the owner to register with the receiver. It is never sent, logged or shown in the app.
- **The other settings** (URL, Auth header, bot name, message length, status webhook URL) are ordinary host settings that managing apps can read.
- **To agent providers:** agents with the tool get a short paragraph about it in their system prompt. The bot's answers arrive as ordinary prompts.
- **The bot's access:** the bot's MCP connection is yours to set up, and it carries Paseo's full tool set. With it, the bot can create, steer and stop agents, not just answer them. Anyone who reaches that endpoint with the daemon password can do the same.

## Limits

- Every agent with the tool can send, and the plugin does not check what it writes. The supplied routine prompt treats messages as requests from colleagues, never as the owner's approval.
- Background helper agents never get the tool. An agent picks up the tool, or loses it, when it next opens.
- At most 6 messages a minute from one agent and 30 from all agents.
- 8 seconds per try. Up to three tries on a timeout, a 5xx or a network error, all with the same id. Skipping a repeated id is best effort on the bot's side.
- One webhook per daemon. The protocol has no bot-started exchange: a prompt the bot sends on its own is an ordinary Paseo prompt.
- One status webhook per daemon. An end status is sent after the job held it for 30 seconds, and `STALLED` after 30 minutes without a change, which a healthy tool call that long and silent also causes. A report is tried 3 times, 3 seconds each; one that failed waits for **Resend**.
- After the plugin starts, the job watch begins at the first agent hook, or when a Paseo app shows the badge or the settings screen: plugin code has no access to Paseo's agent list before that.

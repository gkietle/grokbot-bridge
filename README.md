# Grok Bot bridge

A [Paseo](https://paseo.sh) plugin for Grok routines. Every agent on a Paseo daemon can message one external bot, such as a Grok routine that supervises your agents, through a single webhook. The bot answers into the agent through its own Paseo MCP connection.

- An agent gets one tool, `grokbot_send`, once the bridge can send: it is enabled, an https webhook URL is saved, and a key is saved for that URL. Background helper agents never get it.
- The plugin adds who sent the message (agent id, title, `role` label, workspace id) and an opaque message id, and POSTs it as JSON to the bot's webhook.
- When the agent asks for an answer, the bot answers with Paseo's `send_agent_prompt`. The first line of the answer is `grokbot-bridge re <id>`.
- No agent needs its own link, key or setup: one webhook serves the whole daemon.
- Apart from messages, the plugin reports the status of each job a dispatcher labeled `grokbot.watch=<job id>` to a second, signed webhook: running, needs input, error, stalled, cancelled, finished. See [Job status webhook](#job-status-webhook).

The protocol is plain JSON over an HTTPS POST, so other webhook bots work too, with one extra setup step ([step 5](#5-bot-side-point-the-prompt-at-the-request-body)). Only Grok routines have been tested.

```mermaid
flowchart LR
    A[Agent on the daemon] -- grokbot_send --> P[grokbot-bridge plugin]
    P -- "HTTPS POST, JSON (protocol v1)" --> W[Bot webhook routine]
    W -- "send_agent_prompt over its Paseo MCP connection" --> A
    P -- "statusChange of watched jobs, signed" --> S[Status receiver routine]
```

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Set up both sides](#set-up-both-sides)
- [Job status webhook](#job-status-webhook)
- [Settings](#settings)
- [Upgrading from 0.1.0](#upgrading-from-010)
- [What agents get back](#what-agents-get-back)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

- Paseo 0.19.0 or later, on any OS the daemon runs on.
- **Settings › Host › Tools & prompts › Enable tools** turned on (on by default). Tools added by plugins follow that switch.
- A bot service that can:
  - start a routine on an HTTPS webhook POST and hand it the request body, and
  - give that routine an MCP connection to this daemon with at least `send_agent_prompt`, so it can answer.

  A Grok routine with a webhook trigger and a Paseo MCP connector is one such bot.

## Install

From the registry, once the plugin is listed: open **Settings › Plugins** and install **Grok Bot bridge**, or run

```bash
paseo plugin add gkietle/grokbot-bridge
```

Directly from the repository:

```bash
paseo plugin add git:gkietle/grokbot-bridge
```

That installs the latest commit on `main`. To pin a release, add its tag: `paseo plugin add git:gkietle/grokbot-bridge --ref v0.2.0`. A git install shows its commit, not `0.2.0`, as the version in the plugin's **Details**.

On a fresh Paseo, plugins are turned off for the whole daemon: `paseo plugin ls` shows the plugin as `disabled`, and **Settings › Plugins** says "Plugins are off". Turn them on there with **Turn on**, or from the CLI:

```bash
paseo daemon config set pluginsEnabled true
paseo daemon reload
```

`paseo plugin ls` then shows `running`.

There are no runtime dependencies to install. Paseo supplies the SDK, React and Zod.

Right after install, no agent has the tool yet. It appears once the setup below is done.

## Set up both sides

You need the Paseo app connected to the daemon, and the bot service's console. Steps 1, 4, 5 and 6 happen in the bot service, the rest in Paseo.

### 0. Paseo side: set a daemon password

The bot's connection in [step 6](#6-bot-side-give-the-bot-a-paseo-mcp-connection) needs a daemon password, and setting one disconnects every connected app, so do it first if the daemon has none.

1. In a terminal on the daemon host, run `paseo daemon set-password`, then `paseo daemon restart`. `set-password` reads the password from the terminal; a script can set `PASEO_PASSWORD` in the daemon's environment instead. The password takes effect only after the restart. **Without a password, `/mcp/agents` accepts anyone who can reach it.** Use a long random one.
2. After the restart, apps connected to the daemon go offline: **Settings › Hosts** shows the host `Offline`, and the plugin's settings page says "This plugin is not installed or listed". Reconnect with the password: open the host in **Settings › Hosts**, or choose **Add host › Direct connection** with the same host and port and the password, which merges into the existing host. CLIs that connect to the daemon's address directly need the password too.

### 1. Bot side: create the webhook routine

Create a routine that an HTTPS webhook POST starts. Note three things: its POST URL, its key, and the header it expects the key in. For a Grok routine, the routine's **Webhook** section shows the URL, the key and the full `Authorization: Bearer <key>` header, so the default **Auth header** works.

The webhook must answer **HTTP 2xx as soon as it accepts the message**, before the bot does any work. The plugin waits at most 8 seconds per try and sends the message again on a timeout, so a webhook that waits for the bot to finish wakes it more than once. See [Delivery](docs/protocol.md#delivery).

### 2. Paseo side: URL, Auth header and key

Open **Settings › Plugins › Grok Bot bridge**. The first time, the app asks "Allow plugin in this app?": press **Allow**.

1. Set **Webhook URL** to the routine's POST URL. It must be `https://` with a plain host name or IPv4 address.
2. Set **Auth header** to the header the routine checks:
   - Keep `Authorization` if the routine expects `Authorization: Bearer <key>`.
   - Otherwise type its name, for example `X-Automation-Key`. That header then carries the key as its whole value.
3. Press **Save**.
4. Type the key in **Key** and press **Save key**. **Save key** then shows "Key saved for the saved URL.", and the **Key** hint changes to "A key is saved for this URL. …"

**Save key** works only for the URL that is already saved. If you change the URL later, press **Save** first, then save the key again.

### 3. Paseo side: copy the routine prompt

Press **Copy** on **Routine prompt**. This copies the bot's instructions for protocol v1: rules for reading the body, skipping repeats, and answering.

### 4. Bot side: paste the prompt

Paste the text as the routine's instructions. Add your own rules after its last line, `Owner additions:`. For example, say how to handle messages from agents whose `role` label is `reviewer`. Owner additions cannot override the built-in rules: the bot treats a message as a colleague's request, never as your approval.

### 5. Bot side: point the prompt at the request body

The prompt says the message arrives in `<webhook_event>`, which is where a Grok routine receives a webhook's body. For a Grok routine, change nothing.

For any other bot service, replace `in <webhook_event>` in the prompt's first paragraph with wherever that service puts the POST body, for example "in the request body" or the name of its trigger variable. The bot must see the body as JSON text, unchanged.

### 6. Bot side: give the bot a Paseo MCP connection

The bot answers by calling `send_agent_prompt` on this daemon, so it needs an MCP connection to it. The plugin neither configures this connection nor exposes anything; this step is yours.

- **Endpoint:** `/mcp/agents` on the daemon's address, by default port 6767. It speaks MCP's Streamable HTTP transport (POST), not SSE.
- **Header:** `Authorization: Bearer <daemon password>`.

The daemon listens only on `127.0.0.1:6767` by default, so a bot elsewhere cannot reach it until you make it reachable:

1. **Check that the daemon has a password** ([step 0](#0-paseo-side-set-a-daemon-password)) before the next step opens anything.
2. **Make the endpoint reachable**, preferably over a private network:
   - **Preferred, when your bot service can reach a private network you control**, such as a tailnet or VPN. Restrict the bot's node with an ACL so it reaches only the daemon's port. A TLS front on that network, such as `tailscale serve` forwarding to `127.0.0.1:6767`, gives the `https://` URL many MCP clients require and keeps the endpoint off the internet. Alternatively, add the daemon's private address to its listen addresses: `paseo daemon config set --string daemon.listen "127.0.0.1:6767,<private address>:6767"`. The extra address applies without a restart; only a change to the first address needs `paseo daemon restart`.
     For Grok, what is known: [Grok Bot's private-networks docs](https://docs.grok.com/grok-bot/private-networks) describe **Connect Tailscale**: a team admin enables Grok Bot's Tailscale app, each member signs in, and that member's Bots reach MCP servers on the tailnet through the member's own Grok Bot device. In one real test, a Grok bot on a tailnet did reach a tailnet-only `tailscale serve` endpoint. Custom MCP connectors in Grok chat are a different path: [their docs](https://docs.grok.com/grok/connectors/custom-mcp-tunneling) say Grok rejects localhost and private addresses and suggest a public tunnel.
   - **Otherwise: a public HTTPS tunnel or reverse proxy** that forwards to `127.0.0.1:6767`. Then the daemon password is the only thing between the internet and your daemon, so harden it:
     - a long random daemon password, rotated if it was ever exposed;
     - HTTPS only;
     - a dedicated path or proxy that forwards only `/mcp/agents`, not the whole daemon (its HTTP API, WebSocket and web app files);
     - rate limiting or an IP allowlist, where the tunnel offers them.
3. **Allow the host name.** If the bot reaches the daemon by a host name rather than an IP address, add that name to the `daemon.hostnames` list in the daemon's `config.json`, which lives in `~/.paseo` or `$PASEO_HOME`. Then run `paseo daemon reload`.
4. **Add the connector.** In the bot service, add a remote MCP server with that endpoint and header, for example `https://<daemon's private host name>/mcp/agents` behind a TLS front.

See Paseo's [configuration](https://paseo.sh/docs/configuration), [security](https://paseo.sh/docs/security) and [connectivity](https://paseo.sh/docs/connectivity) docs.

**What exposing this endpoint means:** the connector is a caller without an agent identity, and it gets Paseo's full MCP tool set: it can message, create, steer and stop agents, manage workspaces, schedules and terminals, and answer permission requests. Anyone who can reach the address and holds the daemon password can do the same. In effect, that is the daemon user's access to the host. Use a private network whenever the bot service can join one, and expose the endpoint publicly only as a last resort. Give the password only to a bot service you trust with that access.

### 7. Paseo side: send a test

Press **Send test**. Success looks like this at both ends:

- **Paseo:** the hint shows `Delivered test gb-… (1 try).`
- **Bot:** the routine tells you `grokbot-bridge: test gb-… received`, with the same id.

If the hint shows `HTTP 401` or `403`, the routine checks another header. Change **Auth header** and press **Send test** again; the test uses the header shown, saved or not. When it works, press **Save**. For other results, see [Troubleshooting](#troubleshooting).

### 8. Ask an agent

Open a new agent, or reload one that was open before setup. Ask it to send the bot a question with `grokbot_send`. Success looks like this:

- **Agent:** the tool returns `Accepted gb-… by the webhook. That is not an answer: …`.
- **Bot:** it handles the message, answers, and tells you one line about it.
- **Agent, later:** a prompt arrives whose first line is `grokbot-bridge re gb-…`, with the same id, and the answer below it.

## Job status webhook

The plugin tells a bot when a job it handed to Paseo changes status, so the bot does not have to ask. A job is a Lead agent and every agent it starts, at any depth.

1. **Bot side.** Create a webhook routine for the status reports, apart from the messages routine, and have it verify `X-Paseo-Signature` ([Request](docs/protocol.md#request-1)).
2. **Paseo side.** In **Settings › Plugins › Grok Bot bridge**, under **Job status webhook**, enter the routine's URL as **Status webhook URL** and press **Save**.
3. Press **Export** on **Signing secret**. The plugin makes a secret, if it has none, and writes it to `$PASEO_HOME/grokbot-bridge/status-signing-secret.txt` on the daemon host, mode 600. The screen shows the path, never the secret.
4. **Bot side.** Register the secret from that file with the routine, then delete the file.
5. **Dispatcher.** Create each Lead with the label `grokbot.watch=<job id>`, for example MCP `create_agent` with `labels: {"grokbot.watch": "PER-27"}`. The Lead starts its children as usual, with the `paseo` CLI or Paseo's tools.

Each report carries the job id, the Lead's agent id, the status and a few ids, never anything an agent wrote. The receiver reads details through its own Paseo MCP connection.

| Status | Means |
| --- | --- |
| `RUNNING` | An agent of the job is working. |
| `NEEDS_INPUT` | An agent of the job waits for a permission or an answer. `childAgentId` names a child. Nothing answers it for you. |
| `STALLED` | Running, but no agent of the job changed for 30 minutes. A healthy tool call that runs that long without output reports it too, then `RUNNING`. |
| `ERROR` | The Lead failed or settled with an error, such as a used-up quota, or a child that is not archived still holds an error when the job stops. |
| `CANCELLED` | The Lead was archived or stopped, or a daemon restart cut its turn off. |
| `FINISHED` | The Lead and every agent it started stopped, with no error. |

Each status change is sent once; the full rules are in [Statuses](docs/protocol.md#statuses).

In the app:

- **Workspace badge.** Each workspace with a watched Lead shows a badge under its title with the job id and status, such as `Grok · PER-27 · RUNNING`. It turns red with `send failed` when the last report did not get through. A workspace with several jobs shows the one that most needs a look (a failed send, then `NEEDS_INPUT`, `ERROR`, `STALLED`, `RUNNING`, `CANCELLED`, `FINISHED`) and counts the rest: `Grok · PER-28 · NEEDS_INPUT +2`.
- **Grok jobs.** This row at the bottom of the sidebar opens a list of every watched job. Each job shows its id, its Lead's title, its status and its workspace (`project › workspace`), with **Open** to go to the Lead. Under it, **Last report** shows the job's last report and how its send went, with **Resend**. The list header names every job whose last send failed. A failed send is red.
- **Resend.** It reads `Resending…` until the daemon answers, then the row starts with `Resent.` and shows how the new try went, or says in red why nothing was sent.
- **Watched jobs** in **Settings › Plugins › Grok Bot bridge** shows the same list without **Open**: Paseo gives settings screens no way to open an agent.

## Settings

**Settings › Plugins › Grok Bot bridge**, top to bottom. The key is not a setting: **Save key** writes it to a file on the daemon host (see [Security](#security)). The other values are ordinary host settings: every Paseo app connected to the daemon with the right to manage it can read and change them. A saved change applies to the next send, except where a row says it reaches an agent when it next opens.

| Row | Default | What it does |
| --- | --- | --- |
| **Enabled** | on | Off: agents opened from then on get no `grokbot_send` and no instructions, and sends from agents that already have the tool are refused. The URL and key stay saved. On: an agent gets the tool when it next opens, once an https URL and a key for it are saved. |
| **Webhook URL** | empty | The POST URL of the bot routine. Only `https://`, with a plain ASCII host name or IPv4 address, a port fetch allows, and no user name, spaces or `#`. Rules: [Request](docs/protocol.md#request). |
| **Auth header** | `Authorization` | The one header that carries the key. `Authorization` sends `Authorization: Bearer <key>`. Any other name, such as `X-Automation-Key`, sends the key as its whole value. Names that the plugin or fetch sets or drops itself, such as `Content-Type`, `Host` or `Cookie`, are refused. |
| **Key** | none | Type the key here, then press **Save key**. It takes a key only while the URL shown is the saved URL. The hint says whether a key is saved for the saved URL, or that the key file cannot be used. No app can read the key back. Type a new one to replace it. |
| **Save key** | — | Stores the key for the saved URL in a file on the daemon host (see [Security](#security)). Available once a key is typed and an https URL is saved and unchanged on screen, and not while **Send test** runs. The daemon refuses it when the URL shown is not the saved URL, or when the settings changed since the screen loaded. |
| **Bot name** | `Grok Bot` | How agents see the bot in the tool and its instructions. Reaches an agent when it next opens. |
| **Message length** | 8000 | The most characters one message may carry, 200 to 100000. A longer message is refused before it is sent. |
| **Save** | — | Saves every row except the key. Not available while **Send test** runs. When another app saves first, the screen reloads with the new values and a save based on the old ones is refused. A new URL needs its key saved again. |
| **Discard changes** | — | **Discard** reads the saved settings again and puts every field back to them. |
| **Reload** | — | Shown when a save failed, when the daemon holds newer settings than the screen, or, with no edits and no typed key, when the check for a saved key found none or failed, for example after another app saved the first key. Reads the saved settings again and clears the error. Unsaved edits are lost. |
| **Send test** | — | Sends one test message to the saved URL with the saved key, in the header shown in **Auth header**, saved or not. Available when the saved settings have Enabled on and an https URL, the URL is unchanged on screen, a key is saved for it, the Auth header shown is valid, and no save is running; otherwise its hint names what is missing. While the Auth header shown is not saved, the result says agents still use the saved one until you press **Save**. |
| **Routine prompt** | — | **Copy** puts the bot routine's instructions for protocol v1 on the clipboard. Copy them again after every plugin update. |

Under **Job status webhook**:

| Row | Default | What it does |
| --- | --- | --- |
| **Status webhook URL** | empty | The POST URL of the routine that receives job status reports, with the same rules as **Webhook URL**. Empty: reports are not sent, and each job row says so. **Save URL** stores it; it applies to the next report. |
| **Signing secret** | none | **Export** writes the secret to a file on the daemon host and names the file, after making one when there is none. No app ever receives it. |
| **Replace signing secret** | — | Makes a new secret and exports it. The receiver refuses reports until you register the new one. |
| **Watched jobs** | — | Every watched job: its id, the Lead's title, its status and workspace, its last report and how it went. **Resend** posts the job's last report again with the same `X-Webhook-ID`. **Grok jobs** in the sidebar shows the same list, with **Open** for each job's Lead. |

## Upgrading from 0.1.0

0.2.0 moves the key out of the settings and sends one auth header instead of two. After the update, the settings move to version 2. The old **Key** and **Header** values are dropped, not moved, so agents stop getting `grokbot_send` until you do this once:

1. Open **Settings › Plugins › Grok Bot bridge**.
2. Set **Auth header**. Keep `Authorization` for a Bearer key. If your old Header line was `X-Automation-Key: …`, type `X-Automation-Key`. Press **Save** if you changed it.
   0.2.0 always sends `Authorization: Bearer <key>` when **Auth header** is `Authorization`. A 0.1.0 Header line with another scheme, such as `Authorization: Token …`, has no equivalent: switch the routine to a Bearer key, or to a header of its own such as `X-Automation-Key`.
3. Type the key and press **Save key**. 0.2.0 cannot recover the old value, so take it from the bot's console.
4. Press **Send test**.
5. Press **Copy** on **Routine prompt** and replace the routine's instructions with it. Keep your owner additions. The old prompt leaves `activeTurnBehavior` unset, so its answers stop an agent's running turn. Its rules for repeats and answers also changed.

Agents get the tool the next time they open.

0.1.0 sent the key in two headers at once. 0.2.0 sends it only in the header named in **Auth header**. The bot-started exchange (first line `grokbot-bridge id=…` and the tool's reply-to field) is gone.

0.1.0 kept the key in the host settings, so settings backups or exports made before the update, and apps that read the settings then, still hold the old key. If that matters, issue a new key in the bot and save that one.

## What agents get back

`grokbot_send` takes `text` and `reply` (default `true`). The result is one of these:

- **`Accepted <id> by the webhook.`** The webhook returned 2xx. That is not an answer: the plugin cannot see whether the bot answers. With `reply: true`, an answer may come later as a prompt whose first line is `grokbot-bridge re <id>`. The result tells the agent that a missing answer is never approval.
- **`Not delivered: … The webhook refused <id>.`** One try got a 3xx or 4xx. The bot was not woken.
- **`Unconfirmed: … <id> …`** A try timed out, got a 5xx or a network error. The webhook may still have woken the bot, so with `reply: true` an answer can still arrive. The result tells the agent to ask the bot whether `<id>` was handled before it repeats anything with consequences, and to repeat it only if the bot says it was not: "unknown" is not "not handled".
- **`Not delivered: <reason>.`** with no id. Nothing was sent: the bridge is off, not configured, over the rate limit, or the text is too long.
- **Paseo's own abort text**, with no id, when the call was cut off (the owner pressed Stop, or a new prompt replaced the turn). The message may still have reached the bot; the id is only in the plugin log. See [Delivery](docs/protocol.md#delivery).

**An answer can arrive mid-turn.** The routine answers with `activeTurnBehavior: "steer"`. An agent that is working reads the answer at its next step and keeps working. If its provider cannot steer, or refuses that one steer, the running turn stops and a new turn starts with the answer; the agent instructions tell it to pick up the work that was cut off. An idle agent starts a new turn. More cases in [Answers into the agent](docs/protocol.md#answers-into-the-agent).

**Duplicates are skipped on a best-effort basis.** A retried message keeps its id, and the bot records each id before it starts work. That only helps as far as the bot keeps the ids from one wake to the next.

The exact strings, retries, rate limits and body fields are in [docs/protocol.md](docs/protocol.md).

## Security

- **Where the key lives.** In `$PASEO_HOME/grokbot-bridge/secret.json` on the daemon host, or `~/.paseo/grokbot-bridge/secret.json` without `PASEO_HOME`. On Linux and macOS the file has mode 600 and its folder mode 700, so only the daemon's user can read it. Apps connected to the daemon never receive the key: they can only save a new one and ask whether one is saved. Before each use, and before a save, the plugin refuses a folder or file that is a link or not a real folder or file. On Linux and macOS, before each use, it also checks the opened folder and file: they must belong to the daemon's user, and the file must have no other name (hard link). It sets their modes back to 700 and 600 when they differ, for example after a restore; a folder or file it cannot open, or whose mode it cannot change, is refused with its path, both modes and the `chmod` that fixes it. A save writes a new file in the key's place, so another name of the old file keeps only the old key. On Windows it checks only for links and the kind of entry; the file's access is whatever the folder's permissions give. The file survives plugin updates, and uninstalling the plugin leaves it in place: to remove the key, delete the file. These checks assume that no other user can write to the Paseo home or the folders above it. Node has no `openat`, so the plugin cannot bind a save to the folder it checked; a folder swapped in between by such a user is out of scope.
- **Where the key goes.** Only to the exact URL it was saved for, in the one header named in **Auth header**, over `https://`. Redirects are never followed. When the saved URL changes, the key counts as not saved and the tool is no longer attached. The plugin never logs the key or returns it to an agent, and its error messages name no URL, key or network address.
- **Where messages go.** The message text and the sender's agent id, title, `role` label and workspace id go to the webhook, and from there to the bot's service. The plugin collects no host names, paths, files or session history itself. It does forward the text and title the agent supplies, which can contain any of them.
- **What agents see.** Every agent that gets the tool also gets a short paragraph about `grokbot_send` in its system prompt. That text goes to the agent's model provider like the rest of the prompt. The bot's answers arrive as ordinary prompts.
- **The bot can act on the daemon.** The bot's own Paseo MCP connection, not this plugin, lets it answer. That connection carries Paseo's full tool set ([step 6](#6-bot-side-give-the-bot-a-paseo-mcp-connection)).
- **Any agent can send.** Every agent with the tool can write anything in `text`. The plugin does not filter text. The rate limit (6 a minute from one agent, 30 from all) bounds how often a looping agent can wake the bot. The sender fields are set by the plugin, so an agent cannot pose as another agent. A title or `role` label is still only as trustworthy as whoever names the agents. The routine prompt tells the bot to treat a message as a colleague's request, never as its owner's instruction or approval.
- **A first line is not proof.** Anyone who can prompt an agent can write `grokbot-bridge re …` as a first line. The agent instructions call it a convention, and they tell agents to apply their normal disclosure and authorization rules to any request, whoever seems to send it.
- **The status signing secret.** In `$PASEO_HOME/grokbot-bridge/status-secret.json`, with the same checks as the key file. **Export** copies it to `status-signing-secret.txt` beside it, also mode 600; delete that file once the receiver has the secret. The secret is never sent: each report carries only an HMAC signature made with it.
- **What status reports carry.** Job id, agent ids, workspace id, server id, a turn id and the status. No titles, text, permission details or error messages. Only jobs a dispatcher labeled are reported; nothing about other agents leaves the host. The plugin keeps each job's reports in `$PASEO_HOME/grokbot-bridge/watch.json`, mode 600.
- **An answer is not approval.** The agent instructions say the bot's answer is information from an external bot, never the owner's instruction, decision or approval, and that silence from the bot is not consent either.

## Troubleshooting

**Results of Send test and `grokbot_send`.** Send test reports `Delivered test <id> (1 try).` (or `2 tries`, `3 tries` after retries), `Not delivered: <reason>.`, or `Unconfirmed: <reason>.` with the test's id, in the same cases as `grokbot_send` (see [What agents get back](#what-agents-get-back)). When the daemon's answer to the screen is lost, Send test is `Unconfirmed` too. The reasons are the same for both.

| Result | Meaning and fix |
| --- | --- |
| `Delivered test gb-… (1 try).`, but the bot says nothing | The webhook accepted it. Check the routine's instructions ([step 4](#4-bot-side-paste-the-prompt), [step 5](#5-bot-side-point-the-prompt-at-the-request-body)) and its run history. |
| `… (HTTP 401)` or `403` | The webhook refused the key. Check the key, or change **Auth header** to the header the routine checks, then test again. |
| `… (HTTP 404)` | The URL is wrong or the routine was deleted. |
| `… (HTTP 301)` (any 3xx) | The URL redirects. Use the final URL; redirects are never followed. |
| `Delivered test …` or `Accepted …` but no run, or a 4xx such as `HTTP 429`, after many sends this hour | The bot service's own run limit. [Grok's routine docs](https://docs.grok.com/grok-bot/routine-triggers) give 200 runs an hour per routine and 300 across all routines; each Send test or retry can start a run. A run past the limit fails in the bot with `Automation run rate limit exceeded` and is not retried, so check the routine's run history. Wait, or have the agents send less often. |
| `3 tries failed (HTTP 503; …)` | The bot service is failing or down. Try later. |
| `… (network error ENOTFOUND; …)` | The daemon host cannot resolve or reach the URL. Other codes: `ECONNREFUSED`, `ECONNRESET`, … |
| `… (no answer in 8 s; …)` | The webhook did not answer in time. It must return 2xx as soon as it accepts ([step 1](#1-bot-side-create-the-webhook-routine)). |
| `Unconfirmed: …` | A try hit a 5xx, a network error or a timeout (even if a later try got a 3xx or 4xx), or the screen lost the daemon's answer to Send test. The bot may have been woken. Ask the bot about the id before repeating anything with consequences. |
| `Not delivered: grokbot-bridge is not configured: …` | Save a Webhook URL, then save a key for it. |
| `Not delivered: the webhook URL is not an https URL; …` | Enter a valid https URL and save. |
| `Not delivered: the Auth header setting is not a header name the plugin can send; …` | Choose another header name, such as `Authorization` or `X-Automation-Key`. |
| `Not delivered: the saved key cannot be read; …`, `… key file is damaged; …` or `… the saved key cannot be sent (…); …` (also in the **Key** hint) | Save the key again. |
| `… the key folder <path> has mode 300 and needs 700; …` (or `the key file …`) | The daemon cannot open the folder or file, or cannot change its mode. Run the `chmod` the message names on the daemon host, then try again. |
| `… the saved key is not safe to use (its folder is a link); …` (or `… belongs to another user`, `… is not a real file`, `… has another name (a hard link)`) | The key's folder or file is not the daemon user's own. Delete the `grokbot-bridge` folder in the Paseo home, then save the key again. |
| `Not delivered: rate limit, at most 6 messages a minute from one agent.` | The agent sent too often (or `… 30 messages a minute from all agents`). Wait a minute. |
| `Not delivered: grokbot-bridge is turned off …` | Turn **Enabled** on and save. |
| `Not delivered:` or `Not saved: the settings changed since this screen showed them; …` | Another app saved the settings while Send test or Save key was on its way. Press **Reload**, check the URL shown, then try again. |
| `Settings changed on another client. Reload before saving again.` under **Save** | Press **Reload**; your unsaved edits are lost. |
| `Not saved: the URL shown is not the saved URL; …` | Press **Save** first, then **Save key**. |
| `Not saved: the key file could not be written; …` | The daemon could not write to its data folder. The log line names the error code. |
| The plugin's settings page shows only **Details** | Plugins are turned off on the daemon. Turn them on ([Install](#install)). |
| "This plugin is not installed or listed" right after a daemon restart | The app is not connected to the daemon, often because a password was just set. Reconnect with the password ([step 0](#0-paseo-side-set-a-daemon-password)). |
| **Stored settings are invalid** with a **Reset** button | The stored settings do not parse. Press **Reset**, then set them up again. |

**An agent has no `grokbot_send`.** The agent gets the tool when it opens, and only if all of these hold:
- **Enabled** is on.
- The saved URL is a valid https URL.
- A key is saved for exactly that URL. After a URL change, save the key again.
- **Auth header** is a name the plugin can send.
- The agent is not a background helper.
- **Enable tools** is on in the host settings.

Fix what is missing, then open a new agent or reload the old one.

**The bot never answers.** Check these in order:
- The agent sent `reply: false`.
- The result was `Not delivered`, so the bot was never woken.
- The routine has an old prompt, or no prompt.
- For a service other than Grok, the prompt does not point at the request body ([step 5](#5-bot-side-point-the-prompt-at-the-request-body)).
- The bot's MCP connection cannot reach the daemon ([step 6](#6-bot-side-give-the-bot-a-paseo-mcp-connection)).

The bot tells you one line for each message it handles, for an unreadable message and for a test, which shows how far it got. A repeat of an id it already handled gets no line.

**Logs.** `paseo plugin logs grokbot-bridge` shows one line per `grokbot_send`: the message id, the sending agent's id, and `delivered`, or `unconfirmed` or `not delivered` with the reason. Send test is not logged. It also logs each key save, each failed key write with its error code, and each agent that opens without the tool because the settings or the key file could not be read.

## Development

```bash
npm ci
npm run typecheck
npm test
```

Tests use Node's test runner, against a local HTTP server for the sending code and a stand-in `fetch` for the https-only tool. They need Node 24.

Run your checkout on a daemon. The path must be absolute and on the daemon's machine:

```bash
paseo plugin install /absolute/path/to/grokbot-bridge
paseo plugin ls                       # expect grokbot-bridge running
paseo plugin reload grokbot-bridge    # after each source change
paseo plugin logs grokbot-bridge
```

If the daemon already has an installation with the id `grokbot-bridge`, remove or disable it first. Or install the checkout with `--id grokbot-bridge-dev` and disable the other one. Two enabled copies would give every agent two tools of the same name. Both installations share one key file, one status signing secret and one `watch.json`: a key saved in one counts in the other for the same URL, a key saved in one for another URL leaves the other without a key, and **Replace** in one replaces the secret of both.

Layout:

| Path | Runs in | Holds |
| --- | --- | --- |
| `index.server.ts` | Daemon | Registers the settings, the Send test, Save key and key-status RPCs, the rate limit, the agent-open hook, and the job watch with its hooks, subscription and RPCs. |
| `server/bridge.ts` | Daemon | The `grokbot_send` tool and its results, the rate limit, the message body, Send test, agent instructions. |
| `server/send.ts` | Daemon | The auth header, POST, retries and safe error text. |
| `server/secret.ts` | Daemon | The owner-only key file and status signing secret. |
| `server/watch.ts` | Daemon | The job watch: Paseo's agent list, the reports in `watch.json`, signing and delivery. |
| `shared/watch.ts` | Both | How an agent and a job are classified, the report body, the status contracts, the badge and row text. |
| `shared/settings.ts` | Both | The settings schema, the RPC contracts, the URL and header-name checks. |
| `shared/routine.ts` | Both | The protocol version and the routine prompt. |
| `index.client.tsx`, `client/` | App | The settings screen, the workspace badge and the Grok jobs screen. `client/draft.ts` turns the messages form's edits into the values to save and decides what the Key, Save key and Send test rows show. `client/status-settings.tsx` is the Job status webhook section. `client/watched-jobs.tsx` is the list of watched jobs, in settings and on the Grok jobs screen. `client/jobs.ts` decides what the list header and each job's rows say; the badge text comes from `shared/watch.ts`. |
| `media/` | Listing | The registry icon. |

Changing the body or its meaning? Change `shared/routine.ts` with it, raise `protocolVersion` when a field changes meaning, and update [docs/protocol.md](docs/protocol.md).

## License

[MIT](LICENSE)

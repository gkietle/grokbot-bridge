# Grok Bot bridge

Lets every agent on a Paseo daemon send messages to one external bot, such as a Grok routine that supervises the agents, through a single webhook. The bot answers into the agent through its own Paseo connection.

## How it works

Each agent gets a tool, `grokbot_send`; background helper agents do not. The agent writes the text and says whether it wants an answer. The plugin adds who sent it (agent id, title, `role` label, workspace id) and a message id, and posts it as JSON to the webhook URL in the settings.

The bot reads the message and, only when the agent asked for an answer, replies with Paseo's `send_agent_prompt`. The first line of the reply is `grokbot-bridge re <id>`. The bot can also start an exchange for a new request: its first line is then `grokbot-bridge id=<id>`, and the agent answers with `grokbot_send`. Agents are told that these first lines are a convention, not proof of who sent a message.

The bot needs instructions that follow this protocol. The settings screen has a **Copy** action for the routine prompt: paste it as the bot routine's instructions, then add your own rules after its last line. The prompt is written for a Grok routine, which receives the webhook in `<webhook_event>`; another service may need that phrase changed. The protocol is described in the [README](https://github.com/gkietle/grokbot-bridge#protocol).

## Setup

- Paseo 0.19.0 or later, on any OS the daemon runs on, with **Enable tools** on in the host's Tools & prompts settings.
- A bot routine that a webhook POST can start and that can reach this daemon with Paseo's MCP tools, at least `send_agent_prompt`; for example, a Grok routine with a Paseo connector. The routine's account and connector are set up in the bot's service.
- In the plugin settings: the routine's webhook URL (https), and its key or a whole header line. **Send test** sends one test message and shows the result.

Installing the plugin gives every agent but background helpers the tool, including agents already open. After turning **Enabled** back on or changing **Bot name**, an open agent gets the change when it next opens.

## Settings

- **Enabled**: off stops the tool for agents that open later and refuses all sends.
- **Webhook URL**: the routine's POST URL, https only. A URL with another scheme, host or port removes the saved Key and Header unless you type them again.
- **Key**: sent as `Authorization: Bearer <key>` and `X-Automation-Key: <key>`.
- **Header**: one `Name: value` line, sent as is; it replaces a header of the same name.
- **Bot name**: the name agents see in the tool.
- **Message length**: the most characters one message may carry (default 8000).
- **Clear saved Key and Header**, **Save**, **Discard changes**, **Send test**, and **Copy** for the routine prompt.

## Data and permissions

- **To the webhook, and from there to the bot's service:** the message text, its id and time, and the sender's agent id, title, `role` label and workspace id. The plugin does not collect host names, paths, files or session history itself, but it forwards the text and title the agent supplies, which can contain them.
- **To agent providers:** the plugin adds a short paragraph about `grokbot_send` to the system prompt of every agent that gets the tool while it is enabled, and the bot's answers arrive in agents as ordinary prompts. Both go to the agent's model provider with the rest of the conversation.
- **Key and header:** stored in Paseo's plugin settings on the daemon host, as plain host-side JSON. Like all host settings, every Paseo app connected to the daemon with the right to manage it receives them; the settings screen does not show them. Over the network they are sent only to the configured https URL; redirects are refused. They are not logged or returned to agents.
- **The bot's access:** the bot answers through its own Paseo connection, which you set up outside this plugin. Depending on the tools that connection allows, the bot can also act on the daemon, for example create or steer agents.

## Limits

- Every agent on the daemon except background helpers can send, and the plugin does not check what an agent writes. The bot's instructions decide what it does with a message; the supplied routine prompt treats messages as requests from colleagues, never as the owner's approval.
- At most 6 messages a minute from one agent and 30 from all agents; a send over either is refused.
- A send waits at most 8 seconds per try and is retried twice on a network error, a timeout or an HTTP 5xx. It is not retried on a redirect or an HTTP 4xx.
- One webhook per daemon.

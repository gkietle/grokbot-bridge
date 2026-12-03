# Grok Bot bridge

Lets every agent on a Paseo daemon send messages to an external bot, such as a Grok Bot routine that supervises the agents, through one webhook. The bot answers into the agent through its own Paseo connection.

## How it works

Each agent gets a tool, `grokbot_send`. The agent writes the text. The plugin adds who sent it (agent id, title, `role` label, workspace id) and a message id, and posts the result as JSON to the webhook URL in the settings. The bot reads the message and, when the agent asked for an answer, replies with Paseo's `send_agent_prompt`. The first line of the reply is `grokbot-bridge re <id>`. The bot can also start an exchange: its first line is then `grokbot-bridge id=<id>`.

The bot needs instructions that follow this protocol. The settings screen has a **Copy** action for the routine prompt. Paste it as the bot routine's instructions, then add your own rules after its last line.

## Setup

- A bot routine that a webhook can trigger, and that can reach this daemon with Paseo's MCP tools, for example a Grok routine with a Paseo connector.
- In Settings › Plugins › Grok Bot bridge: the webhook URL (https), and a key or a whole header line. Press **Send test** to check the webhook.
- Paseo 0.19.0 or later.

## Settings

- Enabled: turns the tool off for agents that open later, and refuses sends.
- Webhook URL.
- Key: sent as `Authorization: Bearer <key>` and `X-Automation-Key: <key>`.
- Header: one `Name: value` line, sent as is. It replaces a header of the same name.
- Bot name: the name agents see in the tool.
- Message length: the most characters one message may carry (default 8000).

## Data and limits

- Sent to the webhook: the message text, the message id and time, and the sender's agent id, title, `role` label and workspace id. No host name, path, file or session history is sent.
- The key and header are stored in Paseo's plugin settings on the daemon host and are sent only to the configured URL. Redirects are refused.
- A failed send is retried twice on a network error, a timeout or an HTTP 5xx. It is not retried on another 4xx.
- The plugin does not check what an agent writes. The bot's instructions decide what it does with a message.

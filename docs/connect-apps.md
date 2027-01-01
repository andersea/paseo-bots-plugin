# Contribute a Connect app

First check [Composio](https://docs.composio.dev/docs/consumer-agents). Its Tool Router already supports connected toolkits such as Notion, scoped to the linked user and project. Legacy Notion cards resolve to Composio and keep their original task and read-only instructions.

## Register the app

Use one stable ID for the [registry entry](../shared/connect.ts), [icon](../shared/connect-icons.ts), [localized descriptions](../client/strings.ts) and [server provider](../index.server.ts). Keep credentials and execution policy on the host.

Verified Bot sessions, including delegated chats, schedules and event tasks, use `bot_action` with `op` set to `bot_connect`. For discovery, pass `action: discover`, the app ID and the user’s original task in `args`. Use only listed tools and their input schemas. To inspect the operation, call `bot_query` with `{"op":"help","args":{"op":"bot_connect"}}`. Ordinary workspace chats cannot invoke this operation.

## Implement a provider when the protocol differs

Follow the [provider contract](../server/connect-provider.ts) and [connection lifecycle](../server/connect.ts). Disconnect invalidates the saved revision and aborts active calls.

- Check prerequisites in `inspect`. Choose `authorize` with `commit`, `readSession` for a CLI login or `connectVault` for vault selection. Honor cancellation, clean up credentials with `dispose` when needed and keep tokens, device codes and raw diagnostics on the host.
- Expose only supported operations in `tools`. For fixed reads, match `allowsTool` to `read`. Reject unknown tools and validate identity and arguments before execution. The [Feishu adapter](../server/connect-lark.ts) uses a fixed executable and argument arrays.
- Use the [shared MCP client](../server/connect-mcp.ts) for pagination, schema validation and cleanup. Composio checks connected toolkits and requests [one-time approval](agent-guide.md) for each write through MCP elicitation. Never retry a pending write.
- Use [proxyFetch](../server/http-proxy.ts) for HTTP and pass inherited proxies and exclusions to child processes. Limit service origins, scopes, timeouts and redirects in the adapter.

## Host setup

Open **Settings → Plugins → Paseo Bots → Connect apps**. For Composio, approve the host’s browser sign-in link. The CLI binds the credential to this host. Use **Manage apps** to connect individual services in the dashboard. For mailbox accounts, see [Email](email.md).

### Connect Obsidian

1. Enable **Settings → General → Command line interface** in [Obsidian desktop](https://obsidian.md/help/cli). Complete registration if prompted. As the daemon user, run `obsidian help` and `obsidian vaults verbose`. The adapter checks the trusted PATH and bundled macOS CLI. The first command may launch Obsidian.
2. Give vaults unique names. Choose **Connect** in settings or the chat card. A single vault connects directly. For multiple vaults, choose which to share and select **Connect selected**. The CLI uses desktop permissions without an API key.
3. Reconnect old vaults. Use **Details** to add or disconnect vaults. Changing the selection invalidates pending reviews. Confirm the vault, path and content of **each write** in the original Bot chat.

The adapter checks each vault’s name, base path and ID. It calls CLI `eval` with a fixed program and encoded JSON. Bots cannot supply code. Local processes able to inspect command arguments can see that data. Search matches case-insensitive Markdown substrings in up to 20 results per vault. Large vaults can time out.

Updates check the SHA-256 version and compare exact text inside `Vault.process`. Creation checks the path before `Vault.create`. External editors and sync clients can race either write. Desktop operations may outlive the CLI. Inspect the note after a timeout or lost response before retrying.

Test both foreground and background chats with two isolated demo vaults containing the same path. Check vault names in results and read by vault and path. Try create, append, replace, cancellation and duplicate creation. Edit between draft and confirmation to trigger a conflict, then reread and prepare a fresh draft. Verify that disconnecting or reconnecting invalidates pending approvals.

### Connect Feishu Docs from a terminal

Install [lark-cli](https://github.com/larksuite/cli) 1.0.101 or compatible 1.x on the daemon’s PATH, or set `PASEO_CONNECT_LARK_CLI` to its absolute path. Use the daemon’s OS account and match any custom `LARKSUITE_CLI_CONFIG_DIR` and `LARKSUITE_CLI_DATA_DIR`.

If unconfigured, run `lark-cli config init --new --brand feishu`. Check `lark-cli auth status` for the active app or user. To sign in as a user for document reads and search, run

```sh
lark-cli auth login --scope "docx:document:readonly wiki:node:read search:docs:read"
lark-cli auth status
```

Select **Connect** or **Check again** and verify the identity in **Details**. Paseo checks `lark-cli auth status --json`. Feishu checks each command. **Disconnect** leaves the CLI login intact. For policy refusals, show the terminal or card error to your administrator to check app permissions. If permitted but still blocked, send the error and request ID to Feishu support.

### Connect Apple apps

On the daemon Mac with Node.js 20 or later, select **Connect**. The [Apple adapter](../server/connect-apple.ts) runs bundled [mcp-icloud](https://github.com/MrGo2/icloud-mcp) 2.1.4 locally over standard input and output. It stores no Apple credentials.

Only approved reads for Calendar, Mail, Contacts, Reminders, Notes, Messages and Safari are available. Results may reach the Bot’s model provider. Approve macOS prompts per app under **System Settings → Privacy & Security → Automation**. Messages also requires `imsg` and Full Disk Access. **Disconnect** removes the Paseo connection and leaves macOS permissions intact.

## Verify and submit the PR

```sh
npm run typecheck
npm test
```

For targeted checks, use `node --experimental-strip-types --test tests/connect*.test.mjs tests/agent-scope.test.mjs` with controlled CLI and MCP fixtures.

In [isolated Paseo Web](../AGENTS.md#testing-and-screenshots), verify initial, pending, connected, cancelled and disconnected states. In foreground and background Bot chats, ask “Summarize the project plan in Example Docs and include the source link.” Authorize via the card and choose **Continue query** or **Continue request**. Verify access from a second Bot, rejection in an ordinary workspace and loss of access in an old chat after disconnect.

Submit the registry entry, localized assets, provider changes, a repeatable read-only test and its example prompt. Document permissions and any accounts or host versions left unverified.

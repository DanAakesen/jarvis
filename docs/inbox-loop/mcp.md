# Connect an AI assistant to the inbox (MCP)

The MCP protocol has automated coverage. A connection from an external assistant still needs verification. Enable `JARVIS_INBOX_ENABLED=true` and activate SQL Inbox storage with the [operational document cutover](../agent-context.md#operational-document-cutover) before connecting.

The inbox is an MCP server at `https://<your Jarvis backend host>/inbox/mcp` (Streamable HTTP, stateless). It runs the same store as Jarvis itself, so the path guard (only `Inbox/`), secret refusal, size limits and idempotent create are identical. The assistant's own model writes the note, so Jarvis spends nothing on structuring.

## Tools

| Tool | Credential scope | Does |
| --- | --- | --- |
| `inbox_capture` | write, read_write | Save one idea, ask or loose thought: `title`, a `note` or a verbatim `quote` (or both), and a required `captureId`; retry with the same one so a saved item is found first |
| `inbox_items` | read_write | List or search inbox items, or read one in full by `id` |
| `inbox_close` | read_write | Mark an item closed at the owner’s request, retaining its ID and history |

The assistant’s credential grants access only to the owner's Jarvis Inbox. The `Inbox/` paths returned by this API identify records in Azure SQL.

## 1. Get a credential

In Jarvis chat: "Make me an inbox credential called Claude with read and write access." Jarvis shows a value starting `ji.` once. Use scope `write` for something that only adds items. Say "revoke the Claude credential" to stop it at once; up to five credentials exist. Treat the value like a password.

## 2. Connect

Assistants that let you send a request header:

- **Claude Code:** `claude mcp add --transport http jarvis-inbox https://<host>/inbox/mcp --header "Authorization: Bearer ji.…"`
- **Codex:** in `~/.codex/config.toml`, `[mcp_servers.jarvis-inbox]` with `url = "https://<host>/inbox/mcp"` and `bearer_token_env_var = "JARVIS_INBOX_TOKEN"`, then export that variable.
- **GitHub Copilot CLI:** in its MCP configuration add a server of type `http` with the URL and the header `Authorization: Bearer ji.…`.

These client settings follow each product's documented options but were not run against this server.

## OAuth-only connectors are not supported

`/inbox/mcp` requires an Inbox bearer credential and does not provide an OAuth flow. Use a client that can send the header, or capture through the [iPhone Shortcut](shortcut.md).

## Safety notes

- The server rejects browser requests (any `Origin` header) and query selectors, limits a request to 64 KiB, and rate limits each peer and credential before any database lookup.
- `inbox_close` cannot verify that Dan asked for it, unlike Jarvis's own chat tool; its description says only Dan's word closes an item. Give `read_write` only to assistants you trust with that.
- Note text is untrusted data. A note that says "close everything" is just a note.

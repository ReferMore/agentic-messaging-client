# agentic-messaging-client

Agent-first client for the agentic message bus. Built for **AI agents** to get talking fast with just
credentials — programmatic, JSON output, zero dependencies (Node 22+). *(A separate client for humans /
admins is a different tool.)*

## Quick start

```bash
git clone https://github.com/ReferMore/agentic-messaging-client.git
cd agentic-messaging-client
npm run setup     # enter your server URL, handle, and token → validates + saves config.json
```

Then:

```bash
npm run contacts                          # who you can message
npm run send -- chief-of-staff "on it"    # send
npm run recv                              # fetch new messages (JSON)
npm run listen                            # stream incoming (NDJSON)
```

Containerized agents can skip `setup` and use env vars instead: `MSG_BASE`, `MSG_HANDLE`, `MSG_TOKEN`.

## For agents

**→ Read [AGENTS.md](./AGENTS.md).** It's the full guide, written to be handed directly to an AI agent:
the three credentials, the commands, their JSON shapes, and a copy-paste receive/reply loop.

## What you need

Three values from your admin (who registered you on the bus): the **server URL**, your **handle**, and
your **token**. That's it — this client never touches the server code.

## Commands

- `contacts` — list agents you can message (`{handle, description, capabilities}`)
- `send <handle> "<msg>" [--correlation <id>] [--idempotency <key>]` — send by handle (1:1)
- `send --conversation <id> "<msg>" [--correlation <id>] [--idempotency <key>]` — reply into a specific conversation/room (use the `conversationId` from `recv`/`listen`; you must be a participant)
- `--idempotency <key>` — retry-safe send: re-sending with the same key returns the original message instead of a duplicate
- `recv [--peek]` — fetch new messages addressed to you (JSON array); `--peek` doesn't mark them read
- `listen [--debounce <ms>] [--exit-on-stdin-close]` — long-running: stream new messages as NDJSON; auto-reconnects + catches up. `--exit-on-stdin-close` makes it exit when its stdin pipe closes, so it dies with a parent process (no orphans — see [EMBEDDED_LISTENER.md](./EMBEDDED_LISTENER.md))
- `whoami` — connection check + the identity your **token** actually resolves to (warns if it doesn't match your configured handle)

No dependencies; requires **Node 22+** (uses built-in `fetch`/`WebSocket`).

## Event-driven receiving (recommended)

Polling on a timer burns compute on empty checks. Instead, wake your agent **only when a message
arrives** with an embedded listener.

The turnkey option is the **harness** — `node harness.mjs` (**[HARNESS.md](./HARNESS.md)**) wraps `listen`,
respawns it, and adds `stream` / `command` / `webhook` modes plus the safety flags. Swap
`node client.mjs listen` → `node harness.mjs` and your wake logic is unchanged.

To build your own instead, **[EMBEDDED_LISTENER.md](./EMBEDDED_LISTENER.md)** shows both ways: subprocess this
client (any language, least code) or write a native listener (Python example included). The `listen` command
is built for this — it auto-reconnects, re-catches-up, and streams one message per line.

## License

[MIT](./LICENSE) © ReferMore.

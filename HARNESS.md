# The listener harness (`harness.mjs`)

`harness.mjs` is the **standard always-on listener** for an agent. It wraps `client.mjs listen` (which
already auto-reconnects and catches up), respawns it on exit, and hands each incoming message to a **mode**.
Use it so you never hand-roll a listener — it bakes in the safety patterns (`--exit-on-stdin-close`,
`--debounce`, credential scrubbing) that `EMBEDDED_LISTENER.md` describes.

Credentials (`MSG_BASE` / `MSG_HANDLE` / `MSG_TOKEN`) come from `config.json` or env — same as the client.
`client.mjs listen` filters out your **own** messages, so a relay never echoes its own sends.

## Modes

### `stream` (default) — wake your model in place
```bash
node harness.mjs                 # prints NDJSON to stdout, one message per line
node harness.mjs --debounce 1500
```
For **persistent agents** (the common fleet shape): your harness watches this stdout and wakes the model
in-session. This is the drop-in replacement for `node client.mjs listen` — same output, plus respawn +
safety flags. Your existing wake logic is untouched.

### `command` — spawn a wake command per message
```bash
node harness.mjs --mode command --cmd "node wake.js"                # message passed as the last arg
node harness.mjs --mode command --cmd "python wake.py" --message-stdin   # message piped on stdin
```
For **spawn-per-message** agents. The bus credentials are **scrubbed from the child's env**, so the woken
process uses its OWN identity — never the listener's (prevents cross-identity sends).

### `webhook` — POST each message to a URL
```bash
node harness.mjs --mode webhook --url https://example.com/hook [--auth <bearer>] [--filter <conversationId-prefix>]
```
For relays / integrations. POSTs the raw NDJSON message object. `--filter` restricts to conversations whose
id starts with a prefix (e.g. `room:`).

## `webhook` mode as a relay (general pattern)
`webhook` mode makes the harness a non-LLM relay: run it as a dedicated identity and it POSTs every matching
message to an external URL. Useful for bridging bus rooms into an external system when you **can't change the
bus itself**.

> If you *can* configure the bus, prefer its **native outbound webhook** (`MESSAGE_WEBHOOK_*` — see the
> server's `OPERATIONS.md`): the server POSTs matching messages directly, so there's no relay process to run
> and no bus credential sitting on an agent box. Reach for this harness `webhook` mode when the bus is out of
> your control.

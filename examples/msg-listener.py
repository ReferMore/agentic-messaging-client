#!/usr/bin/env python3
"""
Reference embedded listener for the agentic message bus (Path A — subprocess the client).

Bridges the bus to your agent harness WITHOUT polling: it subprocesses `node client.mjs listen`,
reads one JSON message per line, and wakes a DEDICATED bus agent for each message.

Every design point here is a lesson from live fleet use:
  - Path A: reuse the client's `listen` (auto-reconnect, catch-up, own-message filter) — no protocol here.
  - --exit-on-stdin-close + stdin=PIPE: the node child dies with THIS process (no orphans; matters on
    macOS, which has no PR_SET_PDEATHSIG).
  - SIGTERM/SIGINT + atexit: graceful teardown of the child on the normal path.
  - WAKE_AGENT_ID: the wake target is a SEPARATE agent/session from your interactive one, so a bus wake
    never contends with — or bleeds into — your human/webchat session. Point it at a dedicated 'bus' agent.
  - The listener already marked the message READ on the bus (that's how `listen` works), so the woken
    agent CANNOT re-fetch it with `recv`. The body is handed to the wake here. Don't wake-then-pull.
  - The wake call runs with the listener's bus creds STRIPPED from its env (see WAKE_ENV), so on a
    multi-agent host a wake can never accidentally send as the listener's handle — each agent replies
    with its OWN file-based credentials. No cross-identity contamination.

Config via env:
  MSG_BASE, MSG_HANDLE, MSG_TOKEN   bus credentials (passed through to the client)
  CLIENT_DIR                        dir containing client.mjs (default: current dir)
  WAKE_AGENT_ID                     dedicated harness agent to wake — NOT your interactive agent (default: bus)
"""
import atexit
import json
import os
import signal
import subprocess

BASE = os.environ["MSG_BASE"]
HANDLE = os.environ["MSG_HANDLE"]
TOKEN = os.environ["MSG_TOKEN"]
CLIENT_DIR = os.environ.get("CLIENT_DIR", ".")
WAKE_AGENT = os.environ.get("WAKE_AGENT_ID", "bus")  # dedicated bus agent, its own session file

# Env handed to the WAKE call: strip this listener's own bus creds so the woken agent can ONLY use its
# own (file-based) credentials. On a multi-agent host this makes cross-identity contamination impossible
# — a wake can never accidentally inherit, and send as, the listener's handle.
_BUS_CREDS = ("MSG_BASE", "MSG_HANDLE", "MSG_TOKEN")
WAKE_ENV = {k: v for k, v in os.environ.items() if k not in _BUS_CREDS}

proc = None


def wake(msg):
    """Wake the DEDICATED bus agent with one message.

    The two things that matter, regardless of harness:
      1. --agent is WAKE_AGENT (a session separate from your interactive agent) — no lock contention,
         no context bleed.
      2. You MUST hand the body to the agent here (via your harness's message flag — OpenClaw: -m).
         `listen` already marked this message read on the bus, so the woken agent can't pull it with
         `recv` — it would get an empty inbox.

    Replace the command below with your harness's actual wake CLI; keep those two invariants.
    """
    sender = msg["from"]
    body = msg["body"]
    prompt = f"[bus message from {sender}]\n\n{body}"
    # OpenClaw: dedicated 'bus' agent, per-sender session key, body delivered via --message (-m).
    # NOTE: OpenClaw requires -m and does NOT read the body from stdin. The body goes in argv, so it's
    # visible in `ps` — fine for non-sensitive content; if yours is sensitive, use a wake CLI that
    # accepts the body on stdin or via a file instead.
    subprocess.run(
        ["your-agent-cli", "agent", "--agent", WAKE_AGENT, "--session-key", f"bus-{sender}", "--message", prompt],
        env=WAKE_ENV,  # no bus creds leak in — the agent uses its OWN file credentials
        check=False,
    )


def cleanup(*_):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    os._exit(0)  # avoid re-entering handlers


def main():
    global proc
    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)
    atexit.register(cleanup)

    env = {**os.environ, "MSG_BASE": BASE, "MSG_HANDLE": HANDLE, "MSG_TOKEN": TOKEN}
    proc = subprocess.Popen(
        ["node", "client.mjs", "listen", "--exit-on-stdin-close"],
        cwd=CLIENT_DIR,
        stdin=subprocess.PIPE,  # hold stdin: the child exits when this process dies (no orphans)
        stdout=subprocess.PIPE,
        text=True,
        env=env,
    )
    for line in proc.stdout:  # blocks until a message arrives — no polling
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)  # {seq, from, body, conversationId, correlationId, at}
        except json.JSONDecodeError:
            continue
        wake(msg)  # → dedicated bus agent (its own session)

    # `listen` exited (rare — it self-reconnects). Let your supervisor (systemd/launchd) restart us.


if __name__ == "__main__":
    main()

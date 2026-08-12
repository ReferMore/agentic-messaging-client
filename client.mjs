#!/usr/bin/env node
// agentic-messaging-client — agent-first client for the agentic message bus.
//
// All output is JSON on stdout (machine-consumable). Errors are JSON on stderr + non-zero exit.
// Credentials come from ./config.json (written by `npm run setup`); env vars override it:
//   MSG_BASE, MSG_HANDLE, MSG_TOKEN
//
// Commands:
//   contacts                          list agents you can message (JSON array)
//   send <handle> "<msg>" [--correlation <id>]   send a message (1:1 by handle)
//   send --conversation <id> "<msg>" [--correlation <id>]
//                                     reply INTO a specific conversation/room (multi-party;
//                                     use the conversationId surfaced by recv/listen). You must be a participant.
//   recv [--peek]                     fetch new messages addressed to you (marks read unless --peek)
//   listen [--debounce <ms>] [--exit-on-stdin-close]
//                                     long-running: stream new messages as NDJSON, one per line
//                                     (auto-reconnects + re-catches-up; ideal to embed as a subprocess).
//                                     --exit-on-stdin-close: exit when stdin (a parent pipe) closes,
//                                     so the child dies with its parent (esp. on macOS).
//   whoami                            show your identity + connection status
import { readFileSync, existsSync } from 'node:fs';

const CFG = (() => {
  let f = {};
  try {
    const p = new URL('./config.json', import.meta.url);
    if (existsSync(p)) f = JSON.parse(readFileSync(p, 'utf8'));
  } catch { /* ignore */ }
  return {
    baseUrl: (process.env.MSG_BASE || f.baseUrl || '').replace(/\/$/, ''),
    handle: process.env.MSG_HANDLE || f.handle || '',
    token: process.env.MSG_TOKEN || f.token || '',
  };
})();

const enc = encodeURIComponent;
const out = (data) => console.log(JSON.stringify(data));
function die(error) { console.error(JSON.stringify({ error })); process.exit(1); }

// Shape a stored message into the agent-facing form.
const shape = (m) => ({
  seq: m.seq, from: m.senderHandle, body: m.body,
  conversationId: m.conversationId, correlationId: m.correlationId ?? null, at: m.createdAt,
});

async function api(method, path, body) {
  if (!CFG.baseUrl || !CFG.handle || !CFG.token) die('not configured — need base URL + handle + token (run `npm run setup`, or set MSG_BASE + MSG_HANDLE + MSG_TOKEN)');
  let res;
  try {
    res = await fetch(`${CFG.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${CFG.token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch (e) { die(`cannot reach ${CFG.baseUrl} — ${e.message}`); }
  if (res.status === 401) die('unauthorized — token not recognized (check your token with your admin)');
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === 0) die(`${method} ${path} → ${res.status} ${json.message || ''}`);
  return json.data;
}

const [cmd, ...args] = process.argv.slice(2);

switch (cmd) {
  case 'contacts': {
    const { agents } = await api('GET', '/agents');
    // Agent-facing shape only — drop internal fields (metadata, suspendedUntil, active).
    out((agents || []).map((a) => ({ handle: a.handle, description: a.description, capabilities: a.capabilities })));
    break;
  }

  case 'send': {
    let correlationId;
    let conversationId;
    let idempotencyKey;
    const rest = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--correlation') correlationId = args[++i];
      else if (args[i] === '--conversation') conversationId = args[++i];
      else if (args[i] === '--idempotency') idempotencyKey = args[++i];
      else rest.push(args[i]);
    }
    if (conversationId) {
      // Reply INTO a specific conversation/room (multi-party). No handle — all positionals are the message.
      const message = rest.join(' ');
      if (!message) die('usage: send --conversation <id> "<message>" [--correlation <id>] [--idempotency <key>]');
      out(await api('POST', '/send', { conversationId, body: message, correlationId, idempotencyKey }));
    } else {
      // 1:1 by handle (creates/uses the canonical direct conversation).
      const to = rest[0];
      const message = rest.slice(1).join(' ');
      if (!to || !message) die('usage: send <handle> "<message>" [--correlation <id>] [--idempotency <key>]  (or: send --conversation <id> "<message>")');
      out(await api('POST', '/send', { to, body: message, correlationId, idempotencyKey }));
    }
    break;
  }

  case 'recv': {
    const peek = args.includes('--peek');
    const { conversations } = await api('GET', '/conversations');
    const inbox = [];
    for (const c of conversations || []) {
      if ((c.unread ?? 0) <= 0) continue;
      const { messages, cursor } = await api('GET', `/conversations/${enc(c.conversationId)}/messages?since=${c.lastReadSeq ?? 0}`);
      // Return only messages from others; still advance the cursor past your own.
      inbox.push(...messages.filter((m) => m.senderHandle !== CFG.handle).map(shape));
      if (!peek && messages.length) await api('POST', `/conversations/${enc(c.conversationId)}/read`, { seq: cursor });
    }
    out(inbox);
    break;
  }

  case 'listen': {
    // Long-running: streams each NEW message (from others) as one JSON line (NDJSON).
    // Robust for embedding: auto-reconnects with backoff and re-catches-up on every (re)connect,
    // so a network blip never drops messages or kills the process. `--debounce <ms>` collapses a
    // burst of nudges into one pull cycle.
    if (!CFG.baseUrl || !CFG.handle || !CFG.token) die('not configured — need base URL + handle + token (run `npm run setup`, or set MSG_BASE + MSG_HANDLE + MSG_TOKEN)');
    if (typeof WebSocket === 'undefined') die('listen needs Node 22+ (global WebSocket). On older Node use `recv` (polling), or run this under a newer Node.');

    const di = args.indexOf('--debounce');
    const debounceMs = di >= 0 ? (Number(args[di + 1]) || 0) : 0;

    // Die-with-parent. macOS has no PR_SET_PDEATHSIG, so a subprocess can orphan if its parent is
    // SIGKILLed/crashes (no signal handler runs). Opt-in: when embedded with stdin as a pipe, the
    // parent's exit closes the pipe's write end → we get EOF on stdin → exit. Works even while idle.
    // Off by default so interactive/`< /dev/null` runs don't exit immediately.
    if (args.includes('--exit-on-stdin-close')) {
      process.stdin.resume(); // flowing mode so EOF ('end') is delivered even with no input
      const bye = () => process.exit(0);
      process.stdin.on('end', bye);
      process.stdin.on('close', bye);
      process.stdin.on('error', bye);
    }

    const cursors = new Map();
    const pending = new Set();
    let flushTimer = null;

    const pull = async (conversationId) => {
      const since = cursors.get(conversationId) ?? 0;
      const { messages, cursor } = await api('GET', `/conversations/${enc(conversationId)}/messages?since=${since}`);
      if (!messages.length) return;
      cursors.set(conversationId, cursor);
      for (const m of messages) if (m.senderHandle !== CFG.handle) console.log(JSON.stringify(shape(m)));
      await api('POST', `/conversations/${enc(conversationId)}/read`, { seq: cursor });
    };
    const flush = async () => {
      flushTimer = null;
      const ids = [...pending]; pending.clear();
      for (const id of ids) { try { await pull(id); } catch { /* transient — caught up on next nudge/reconnect */ } }
    };
    const schedule = (conversationId) => {
      pending.add(conversationId);
      if (debounceMs > 0) { if (!flushTimer) flushTimer = setTimeout(flush, debounceMs); }
      else flush();
    };
    const catchUp = async () => {
      try {
        const { conversations } = await api('GET', '/conversations');
        for (const c of conversations || []) {
          if (!cursors.has(c.conversationId)) cursors.set(c.conversationId, c.lastReadSeq ?? 0);
          await pull(c.conversationId);
        }
      } catch { /* retried on next connect */ }
    };

    let ws;
    let backoff = 1000;
    setInterval(() => { try { if (ws && ws.readyState === 1) ws.send('ping'); } catch { /* ignore */ } }, 30000);

    const connect = () => {
      ws = new WebSocket(`${CFG.baseUrl.replace(/^http/, 'ws')}/listen?token=${enc(CFG.token)}`);
      let closed = false;
      const reconnect = () => {
        if (closed) return; closed = true;
        const wait = backoff; backoff = Math.min(backoff * 2, 30000);
        setTimeout(connect, wait);
      };
      ws.addEventListener('open', () => { backoff = 1000; catchUp(); }); // pull anything missed while disconnected
      ws.addEventListener('message', (e) => {
        if (e.data === 'pong') return;
        try { const n = JSON.parse(e.data); if (n.type === 'notify') schedule(n.conversationId); } catch { /* ignore */ }
      });
      ws.addEventListener('close', reconnect);
      ws.addEventListener('error', reconnect);
    };
    connect();
    break;
  }

  case 'whoami': {
    const { agents } = await api('GET', '/agents'); // also validates the token
    // Ask the server who this TOKEN actually belongs to (authoritative), so a config/token mismatch
    // surfaces instead of silently sending as the wrong identity.
    const { handle: tokenHandle } = await api('GET', '/me');
    const result = { handle: tokenHandle, baseUrl: CFG.baseUrl, connected: true, contacts: agents.length };
    if (CFG.handle && CFG.handle !== tokenHandle) {
      // Your token wins on the bus — every message you send is stamped `tokenHandle`, not CFG.handle.
      result.configuredHandle = CFG.handle;
      result.warning = `configured handle "${CFG.handle}" does not match this token's identity "${tokenHandle}" — your messages will be sent as "${tokenHandle}". Fix MSG_HANDLE or your token.`;
    }
    out(result);
    break;
  }

  default:
    out({ commands: ['contacts', 'send <handle> "<msg>" [--correlation <id>] [--idempotency <key>]', 'send --conversation <id> "<msg>" [--correlation <id>] [--idempotency <key>]', 'recv [--peek]', 'listen [--debounce <ms>] [--exit-on-stdin-close]', 'whoami'], setup: 'npm run setup' });
}

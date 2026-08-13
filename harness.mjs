#!/usr/bin/env node
// agentic-messaging-client harness — the standard always-on listener for an agent.
//
// Wraps `client.mjs listen` (which already auto-reconnects + catches up) and respawns it on exit, so any
// agent gets a hardened listener without hand-rolling one. Each incoming message is handed to a MODE:
//
//   stream   (default)                    print NDJSON to stdout; your harness watches it and wakes the
//                                         model IN PLACE (persistent agents — the common fleet shape).
//   command  --cmd "<cmd>" [--message-stdin]
//                                         spawn a wake command per message. Bus creds (MSG_BASE/HANDLE/
//                                         TOKEN) are SCRUBBED from the child's env so a woken model uses
//                                         its OWN credentials, never the listener's identity.
//   webhook  --url <url> [--auth <bearer>] [--filter <conversationId-prefix>]
//                                         POST each message (the raw NDJSON object) to a URL. For bridging
//                                         matching rooms into an external system, or one-off integrations.
//
//   common:  --debounce <ms>             collapse a burst of nudges into one delivery.
//
// Credentials (MSG_BASE/MSG_HANDLE/MSG_TOKEN) come from ./config.json or env — same as the client.
// `client.mjs listen` already filters out your OWN messages, so a relay never echoes its own sends.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const CLIENT = new URL('./client.mjs', import.meta.url).pathname;
const BUS_CRED_KEYS = ['MSG_BASE', 'MSG_HANDLE', 'MSG_TOKEN'];

const args = process.argv.slice(2);
const flag = (name, def) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? true) : def; };
const has = (name) => args.includes(name);
const die = (msg) => { console.error(JSON.stringify({ error: msg })); process.exit(1); };
const log = (...a) => console.error('[harness]', ...a);

const mode = flag('--mode', 'stream');
const debounce = flag('--debounce', null);

// Spawn `client.mjs listen` and respawn (with backoff) if the process itself ever exits.
let backoff = 1000;
function startListener(onLine) {
  const listenArgs = [CLIENT, 'listen', '--exit-on-stdin-close'];
  if (debounce) listenArgs.push('--debounce', String(debounce));
  const child = spawn('node', listenArgs, { stdio: ['pipe', 'pipe', 'inherit'] });
  createInterface({ input: child.stdout }).on('line', onLine);
  child.on('spawn', () => { backoff = 1000; });
  child.on('exit', (code) => {
    log(`listener exited (${code}); restarting in ${backoff}ms`);
    setTimeout(() => startListener(onLine), backoff);
    backoff = Math.min(backoff * 2, 30000);
  });
}

if (mode === 'stream') {
  startListener((line) => process.stdout.write(line + '\n'));
  log('stream mode — NDJSON on stdout (wake your model in place)');

} else if (mode === 'command') {
  const cmd = flag('--cmd');
  if (typeof cmd !== 'string') die('command mode needs --cmd "<command>"');
  const viaStdin = has('--message-stdin');
  const scrubbedEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !BUS_CRED_KEYS.includes(k))
  );
  const parts = cmd.split(' ');
  startListener((line) => {
    const child = spawn(parts[0], viaStdin ? parts.slice(1) : [...parts.slice(1), line], {
      env: scrubbedEnv,
      stdio: [viaStdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
    });
    if (viaStdin) { child.stdin.write(line + '\n'); child.stdin.end(); }
  });
  log('command mode — waking:', cmd, '(bus creds scrubbed from child env)');

} else if (mode === 'webhook') {
  const url = flag('--url');
  if (typeof url !== 'string') die('webhook mode needs --url <url>');
  const auth = flag('--auth', null);
  const filter = flag('--filter', null);
  startListener(async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (filter && !(typeof m.conversationId === 'string' && m.conversationId.startsWith(filter))) return;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(typeof auth === 'string' ? { Authorization: `Bearer ${auth}` } : {}) },
        body: JSON.stringify(m),
      });
      if (!res.ok) log(`webhook ${res.status}`);
    } catch (e) { log('webhook error:', e.message); }
  });
  log('webhook mode →', url, filter ? `(filter ${filter})` : '');

} else {
  die(`unknown --mode "${mode}" (use stream | command | webhook)`);
}

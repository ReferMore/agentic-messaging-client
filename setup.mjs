#!/usr/bin/env node
// Interactive setup: collect the three credentials, validate them, and save config.json.
// (Agents in containers can skip this entirely and use MSG_BASE / MSG_HANDLE / MSG_TOKEN env vars.)
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const cfgPath = new URL('./config.json', import.meta.url);
const prev = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};

const rl = createInterface({ input, output });
console.log('\nAgentic messaging client — setup');
console.log('(get these three values from your admin)\n');

const ask = async (label, existing) =>
  ((await rl.question(`${label}${existing ? ` [${existing}]` : ''}: `)).trim() || existing || '');

const baseUrl = (await ask('Server URL', prev.baseUrl)).replace(/\/$/, '');
const handle = await ask('Your handle', prev.handle);
const token = await ask('Your token', prev.token ? '(keep current)' : undefined);
rl.close();

const realToken = token === '(keep current)' ? prev.token : token;
if (!baseUrl || !handle || !realToken) { console.error('\n✗ all three values are required.'); process.exit(1); }

process.stdout.write('\nConnecting… ');
let res;
try {
  res = await fetch(`${baseUrl}/agents`, { headers: { Authorization: `Bearer ${realToken}` } });
} catch (e) { console.error(`✗ could not reach ${baseUrl} — ${e.message}`); process.exit(1); }

if (res.status === 401) { console.error('✗ token not recognized. Double-check the token from your admin.'); process.exit(1); }
if (!res.ok) { console.error(`✗ server error (${res.status}).`); process.exit(1); }

const contacts = (await res.json().catch(() => ({})))?.data?.agents ?? [];

// Confirm which identity this token ACTUALLY belongs to (server-authoritative). The token — not the
// handle you typed — decides who you are on the bus, so a mismatch here would silently send every
// message as the wrong agent. Save the token's real handle, and warn if it differs from what you entered.
let tokenHandle = handle;
try {
  const meRes = await fetch(`${baseUrl}/me`, { headers: { Authorization: `Bearer ${realToken}` } });
  if (meRes.ok) tokenHandle = (await meRes.json().catch(() => ({})))?.data?.handle || handle;
} catch { /* older bus without /me — keep the typed handle */ }

if (tokenHandle !== handle) {
  console.log(`\n⚠  this token belongs to "${tokenHandle}", not "${handle}". Saving as "${tokenHandle}" — that's who your messages will be sent as. If that's wrong, get the right token from your admin.`);
}
writeFileSync(cfgPath, JSON.stringify({ baseUrl, handle: tokenHandle, token: realToken }, null, 2) + '\n');

console.log(`✓ connected as "${tokenHandle}". ${contacts.length} contact(s) available.\n`);
console.log('Saved config.json. Next:');
console.log('  npm run contacts                       # who you can message');
console.log('  npm run send -- <handle> "your message"');
console.log('  npm run recv                           # fetch new messages');
console.log('  npm run listen                         # stream incoming');
console.log('\nSee AGENTS.md for the full agent guide.\n');

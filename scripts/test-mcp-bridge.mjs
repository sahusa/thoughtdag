#!/usr/bin/env node
// The local MCP bridge, dev server side (mcp-local/bridge-plugin.ts), on a
// real Vite dev server with tabs played by plain WebSocket clients.
//
// The rules being checked:
//   - the server says where it is and with which token in one private file,
//     and takes it away when it stops
//   - nothing gets through without that token, nor with a foreign Host
//   - a command goes to ONE tab, the one most recently in front, and that
//     tab's answer (or refusal) is what the caller gets
//   - no tab, a silent tab, a tab that left: a clear error, never a hang
//
// Run: node scripts/test-mcp-bridge.mjs   (Node 22.18+: loads the .ts plugin directly)
import { mkdtempSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'vite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { mcpBridge, BRIDGE_PATH, EV_HELLO, EV_ACTIVE, EV_COMMAND, EV_RESULT } = await import(pathToFileURL(join(ROOT, 'mcp-local/bridge-plugin.ts')).href);

const home = mkdtempSync(join(tmpdir(), 'tdag-mcp-bridge-'));
const site = mkdtempSync(join(tmpdir(), 'tdag-mcp-site-'));
const discovery = join(home, 'mcp-bridge.json');
const server = await createServer({
  configFile: false, root: site, logLevel: 'silent', appType: 'custom',
  plugins: [mcpBridge({ home, timeoutMs: 400 })],
  server: { host: '127.0.0.1', port: 0 },
});
await server.listen();

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const info = () => JSON.parse(readFileSync(discovery, 'utf8'));
async function call(op, args = {}, token = info().token) {
  const r = await fetch(`${info().url}${BRIDGE_PATH}/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ op, args }),
  });
  return { status: r.status, body: await r.json() };
}

/** A pretend tab: Vite's HMR socket, answering commands with `answer`. */
async function openTab(answer, { visible = true } = {}) {
  const { port } = new URL(info().url);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${server.config.webSocketToken}`, 'vite-hmr');
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('tab could not connect')); });
  const tab = { ws, got: [] };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type !== 'custom' || msg.event !== EV_COMMAND) return;
    tab.got.push(msg.data);
    const reply = answer?.(msg.data);
    if (reply) ws.send(JSON.stringify({ type: 'custom', event: EV_RESULT, data: { id: msg.data.id, ...reply } }));
  };
  tab.say = (event, data = {}) => ws.send(JSON.stringify({ type: 'custom', event, data }));
  tab.say(EV_HELLO, { visible });
  await sleep(50);
  tab.close = async () => { ws.close(); await sleep(100); };
  return tab;
}

console.log('mcp bridge');

await test('the discovery file names the url and a token, privately', async () => {
  assert(existsSync(discovery), 'mcp-bridge.json not written');
  const d = info();
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(d.url), `url ${d.url}`);
  assert(/^[0-9a-f]{64}$/.test(d.token), 'token not 32 random bytes');
  if (process.platform !== 'win32') assert((statSync(discovery).mode & 0o077) === 0, 'file readable by others');
});

await test('no token, a wrong token: refused before anything runs', async () => {
  assert((await call('get_map', {}, '')).status === 401, 'no token passed');
  assert((await call('get_map', {}, 'f'.repeat(64))).status === 401, 'wrong token passed');
  const status = await fetch(`${info().url}${BRIDGE_PATH}/status`);
  assert(status.status === 401, 'status without token passed');
});

await test('a foreign Host is refused (DNS rebinding)', async () => {
  const { port } = new URL(info().url);
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: `${BRIDGE_PATH}/status`, headers: { Host: 'evil.example', Authorization: `Bearer ${info().token}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert(status === 403, `got ${status}`);
});

await test('no tab open: a clear 503', async () => {
  const r = await call('get_map');
  assert(r.status === 503 && /no ThoughtDAG tab/.test(r.body.error), `got ${r.status} ${r.body.error}`);
});

await test('bad requests: no op, not JSON', async () => {
  const r = await call('');
  assert(r.status === 400, `empty op got ${r.status}`);
  const raw = await fetch(`${info().url}${BRIDGE_PATH}/command`, { method: 'POST', headers: { Authorization: `Bearer ${info().token}` }, body: '{nope' });
  assert(raw.status === 400, `bad JSON got ${raw.status}`);
});

await test('a command reaches the tab and its answer comes back', async () => {
  const tab = await openTab((cmd) => ({ ok: true, result: { echo: cmd.op, args: cmd.args } }));
  const r = await call('add_nodes', { nodes: [{ title: 'A' }] });
  assert(r.status === 200 && r.body.ok, `got ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.body.result.echo === 'add_nodes' && r.body.result.args.nodes[0].title === 'A', 'answer not relayed');
  const st = await (await fetch(`${info().url}${BRIDGE_PATH}/status`, { headers: { Authorization: `Bearer ${info().token}` } })).json();
  assert(st.tabs === 1, `status counts ${st.tabs} tabs`);
  await tab.close();
});

await test('a refusal from the tab is relayed as an error', async () => {
  const tab = await openTab(() => ({ ok: false, error: 'node "x" is not on this map' }));
  const r = await call('edit_node', { id: 'x', title: 'y' });
  assert(r.status === 422 && r.body.error === 'node "x" is not on this map', `got ${r.status} ${r.body.error}`);
  await tab.close();
});

await test('two tabs: only the one most recently in front answers', async () => {
  const a = await openTab(() => ({ ok: true, result: 'a' }));
  const b = await openTab(() => ({ ok: true, result: 'b' }), { visible: false });
  assert((await call('get_map')).body.result === 'a', 'hidden tab b got it over visible a');
  b.say(EV_ACTIVE); await sleep(50);
  assert((await call('get_map')).body.result === 'b', 'b came to front but a answered');
  assert(a.got.length === 1 && b.got.length === 1, `deliveries a=${a.got.length} b=${b.got.length}`);
  await b.close();
  assert((await call('get_map')).body.result === 'a', 'after b left, a did not take over');
  await a.close();
});

await test('a silent tab: 504 after the timeout, not a hang', async () => {
  const tab = await openTab(() => null);
  const t0 = Date.now();
  const r = await call('get_map');
  assert(r.status === 504 && Date.now() - t0 < 3000, `got ${r.status} after ${Date.now() - t0} ms`);
  await tab.close();
});

await test('the tab that left: back to 503', async () => {
  assert((await call('get_map')).status === 503, 'a closed tab was still picked');
});

await server.close();
await test('stopping the dev server removes the discovery file', async () => {
  assert(!existsSync(discovery), 'mcp-bridge.json left behind');
});

rmSync(home, { recursive: true, force: true });
rmSync(site, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);

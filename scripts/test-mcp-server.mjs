#!/usr/bin/env node
// The map MCP server (mcp-local/server.mjs) over stdio, with a pretend
// bridge standing in for the dev server.
//
// The rules being checked:
//   - it speaks MCP: initialize (with drawing instructions), tools/list with
//     a schema per tool, tools/call; unknown methods and tools are errors
//   - each tool reaches the bridge as its command, with the token from the
//     discovery file
//   - writes name the map this session last saw, so a canvas switch in the
//     browser cannot make it draw on the wrong map
//   - ThoughtDAG not running, or refusing: an isError result saying what to
//     do, never a crash
//
// Run: node scripts/test-mcp-server.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'tdag-mcp-server-'));
const TOKEN = 'a'.repeat(64);

// pretend bridge: records each command, answers from `reply`
const seen = [];
let reply = () => ({ status: 200, body: { ok: true, result: {} } });
const fake = createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const cmd = { path: req.url, auth: req.headers.authorization, ...JSON.parse(data || '{}') };
    seen.push(cmd);
    const r = reply(cmd);
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const bridgeUrl = `http://127.0.0.1:${fake.address().port}`;
const discovery = join(home, 'mcp-bridge.json');
const up = () => writeFileSync(discovery, JSON.stringify({ url: bridgeUrl, token: TOKEN }));
const down = () => rmSync(discovery, { force: true });

const proc = spawn(process.execPath, [join(ROOT, 'mcp-local/server.mjs')], {
  env: { ...process.env, THOUGHTDAG_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'],
});
const waiting = new Map();
createInterface({ input: proc.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  waiting.get(msg.id)?.(msg);
  waiting.delete(msg.id);
});
let nextId = 0;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = ++nextId;
  const timer = setTimeout(() => reject(new Error(`${method}: no answer`)), 5000);
  waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const tool = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

console.log('mcp server');

await test('initialize: names itself and carries the drawing instructions', async () => {
  proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); // ignored, no answer
  const r = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).result;
  assert(r.serverInfo.name === 'thoughtdag-map' && r.capabilities.tools, 'serverInfo/capabilities');
  assert(r.protocolVersion === '2025-06-18', 'protocol version not echoed');
  assert(/get_map/.test(r.instructions) && /One concept per node/.test(r.instructions), 'instructions missing');
});

await test('tools/list: the ten map tools, each with an object schema', async () => {
  const { tools } = (await rpc('tools/list', {})).result;
  const names = tools.map((t) => t.name).sort().join(',');
  assert(names === 'add_nodes,create_map,delete_node,edit_node,focus_node,frame_branch,get_map,link_nodes,list_maps,open_map,read_attachment,unlink_nodes', names);
  for (const t of tools) assert(t.description && t.inputSchema?.type === 'object', `${t.name} schema`);
});

await test('ThoughtDAG not running: an isError result saying how to start it', async () => {
  down();
  const r = await tool('get_map');
  assert(r.isError && /npm run dev/.test(r.content[0].text), JSON.stringify(r));
});

await test('the discovery file pointing at nothing (dev server killed): same message', async () => {
  writeFileSync(discovery, JSON.stringify({ url: 'http://127.0.0.1:9', token: TOKEN }));
  const r = await tool('get_map');
  assert(r.isError && /npm run dev/.test(r.content[0].text), JSON.stringify(r));
});

await test('a tool reaches the bridge as its command, with the token', async () => {
  up(); seen.length = 0;
  reply = () => ({ status: 200, body: { ok: true, result: { map: { id: 'm1', name: 'Física' }, nodes: [], links: [] } } });
  const r = await tool('get_map');
  assert(!r.isError && r.structuredContent.map.id === 'm1', JSON.stringify(r));
  assert(JSON.parse(r.content[0].text).map.name === 'Física', 'text content not the result');
  assert(seen[0].path === '/__thoughtdag-mcp/command' && seen[0].op === 'get_map', JSON.stringify(seen[0]));
  assert(seen[0].auth === `Bearer ${TOKEN}`, 'token not sent');
});

await test('writes name the map last seen; tool names map to bridge commands', async () => {
  seen.length = 0;
  reply = () => ({ status: 200, body: { ok: true, result: { ids: ['n1'], refs: {} } } });
  await tool('add_nodes', { nodes: [{ title: 'Força' }] });
  await tool('link_nodes', { source: 'n1', target: 'n2' });
  await tool('edit_node', { id: 'n1', title: 'Força resultante' });
  await tool('delete_node', { id: 'n1' });
  await tool('focus_node', { id: 'n2' });
  await tool('read_attachment', { nodeId: 'n2', attachmentId: 'a1', offset: 0 });
  await tool('unlink_nodes', { source: 'n1', target: 'n2' });
  await tool('frame_branch', { rootId: 'n1', title: 'Tema', color: 'sky' });
  const ops = seen.map((c) => c.op).join(',');
  assert(ops === 'add_nodes,link,edit_node,delete_node,focus_node,read_attachment,unlink,frame_branch', ops);
  assert(seen.every((c) => c.args.mapId === 'm1'), `mapId: ${seen.map((c) => c.args.mapId)}`);
  assert(seen[0].args.nodes[0].title === 'Força', 'args not passed through');
});

await test('opening or creating a map moves the session to it; reads carry no map', async () => {
  seen.length = 0;
  reply = (c) => ({ status: 200, body: { ok: true, result: c.op === 'create_map' ? { map: { id: 'm2', name: 'Química' } } : {} } });
  await tool('create_map', { name: 'Química' });
  await tool('add_nodes', { nodes: [{ title: 'Átomo' }] });
  await tool('list_maps');
  assert(seen[1].args.mapId === 'm2', `after create_map wrote to ${seen[1].args.mapId}`);
  assert(seen[2].args.mapId === undefined, 'a read carried mapId');
});

await test('a refusal from ThoughtDAG comes back as an isError result with its words', async () => {
  reply = () => ({ status: 422, body: { ok: false, error: 'map "m2" is not the one open; call open_map first' } });
  const r = await tool('add_nodes', { nodes: [{ title: 'x' }] });
  assert(r.isError && /call open_map first/.test(r.content[0].text), JSON.stringify(r));
});

await test('unknown tool and unknown method are errors; ping answers', async () => {
  const r = await tool('draw_everything');
  assert(r.isError && /unknown tool/.test(r.content[0].text), JSON.stringify(r));
  const m = await rpc('resources/list', {});
  assert(m.error?.code === -32601, JSON.stringify(m));
  assert((await rpc('ping', {})).result, 'ping');
});

proc.kill();
fake.close();
rmSync(home, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);

#!/usr/bin/env node
// ThoughtDAG map MCP server (stdio). An LLM the person talks to in a terminal
// builds a mind map on the ThoughtDAG canvas open in the browser: it adds
// concepts as nodes, wires them, edits and removes them, and reads the map
// back. ThoughtDAG only shows and keeps the map; nothing here calls a model.
//
// Path: this process ──HTTP + token──▶ Vite dev server (bridge plugin,
// mcp-local/bridge-plugin.ts) ──HMR socket──▶ the open tab, which applies the
// command through its store (src/lib/mcp-bridge.ts).
//
// No login. The dev server writes its URL and a per-start token to
// <thoughtdag home>/mcp-bridge.json; it is read again on every call, so
// restarting `npm run dev` needs nothing here.
//
// Run: node mcp-local/server.mjs   (an MCP client starts it; see mcp-local/README.md)
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = '0.3.0';
const HOME = process.env.THOUGHTDAG_HOME || join(homedir(), '.thoughtdag');
const DISCOVERY = join(HOME, 'mcp-bridge.json');
const CALL_TIMEOUT_MS = Number(process.env.THOUGHTDAG_MCP_TIMEOUT_MS) || 30_000;

const NOT_RUNNING = 'ThoughtDAG is not running: start it with `npm run dev` in the thoughtdag folder and open the address it prints (usually http://localhost:5173) in the browser, then try again.';

const INSTRUCTIONS = `You are drawing a mind map on ThoughtDAG, the person's visual guide to this conversation. They watch it grow in their browser while you talk.
- Call get_map before your first change and whenever you are unsure what is on the map: build on what is there, never duplicate a concept.
- Files the person attached to a node (Markdown, text, PDF, ...) are listed under that node's attachments in get_map; read them with read_attachment, following nextOffset until it is absent, before drawing from them.
- One concept per node: a short title (a few words) and a concise Markdown body (KaTeX math and code blocks render). The body is optional.
- Hang each node under the node it develops (parentIds). Several parents are allowed when an idea joins several branches.
- Prefer add_nodes with refs to add a whole branch in one call.
- link_nodes kind "reference" (dashed) relates two ideas without one continuing the other; "flow" (solid) means the target continues from the source.
- When the map has several themes, give each its own branch and put each in a frame (frame_branch) with a distinct color: the person reads the map region by region. Keep one parent per node and relate ideas across branches with reference links, sparingly; unlink_nodes removes a link that crosses the map for nothing.
- Keep the map in step with the conversation: edit a node when an idea is refined, delete one when it turned out wrong. Ask before deleting a subtree.
- Write titles and bodies in the language the person is using.`;

const parentHelp = 'ids of existing nodes, or refs of earlier nodes in this same call; empty = a new root';

const TOOLS = [
  {
    name: 'get_map',
    description: 'Read the map open in ThoughtDAG: its id and name, every node (id, title, Markdown body, parentIds, and the files attached to it: id, name, type, chars), every link (flow = solid continuation, reference = dashed relation) and the frames (id, title, color, rootId = the branch head each holds). Attached files are listed, not inlined: read them with read_attachment.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_maps',
    description: 'List the maps (canvases) saved in ThoughtDAG, newest first, and which one is open.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_map',
    description: 'Create a new, empty map with this name and open it in ThoughtDAG. Use it when the conversation starts a new subject.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'the map name, e.g. the subject' } }, required: ['name'] },
  },
  {
    name: 'open_map',
    description: 'Open an existing map (id from list_maps) and return its contents, as get_map does.',
    inputSchema: { type: 'object', properties: { mapId: { type: 'string' } }, required: ['mapId'] },
  },
  {
    name: 'add_nodes',
    description: 'Add one or more concept nodes to the open map, in order. ThoughtDAG places them itself: a child appears below its parent. All or nothing: if any node is invalid, none is added. The view follows the last node added.',
    inputSchema: {
      type: 'object',
      properties: {
        nodes: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string', description: 'a name for this node so later nodes in the same call can use it in parentIds' },
              title: { type: 'string', description: 'short concept title' },
              content: { type: 'string', description: 'Markdown body (optional)' },
              parentIds: { type: 'array', items: { type: 'string' }, description: parentHelp },
            },
            required: ['title'],
          },
        },
        focus: { type: 'boolean', description: 'move the view to the last node added (default true)' },
      },
      required: ['nodes'],
    },
  },
  {
    name: 'link_nodes',
    description: 'Link two existing nodes. kind "reference" (default): a dashed line, the ideas are related. kind "flow": a solid arrow, the target continues from the source (refused if it would create a cycle). An existing identical link is not doubled.',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        target: { type: 'string' },
        kind: { type: 'string', enum: ['reference', 'flow'] },
      },
      required: ['source', 'target'],
    },
  },
  {
    name: 'unlink_nodes',
    description: 'Remove the link from source to target, solid or dashed. A node left with no parent becomes a root of its own; give it a parent with link_nodes kind "flow" if it should hang somewhere. The person can undo it in ThoughtDAG.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string' }, target: { type: 'string' } },
      required: ['source', 'target'],
    },
  },
  {
    name: 'frame_branch',
    description: 'Put a branch in a frame: a titled, colored region holding the node rootId and every node below it. ThoughtDAG lays each framed branch out as a compact block inside its frame (children in a grid under their parent) and keeps it so as nodes are added, edited or removed; the framed blocks stand side by side under the node they hang from. Calling it again for the same rootId changes the title or color. Frames do not nest. Remove a frame with delete_node on its id (the nodes stay).',
    inputSchema: {
      type: 'object',
      properties: {
        rootId: { type: 'string', description: 'the head node of the branch' },
        title: { type: 'string', description: 'the region name shown on the frame' },
        color: { type: 'string', enum: ['gray', 'violet', 'amber', 'green', 'sky', 'rose'], description: 'default gray' },
        focus: { type: 'boolean', description: 'move the view to the branch head (default true)' },
      },
      required: ['rootId', 'title'],
    },
  },
  {
    name: 'edit_node',
    description: 'Change a node\'s title and/or Markdown body. Give at least one.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'delete_node',
    description: 'Delete a node. By default only that node goes and its children stay on the map as new roots; withDescendants true removes its whole subtree. The person can undo it in ThoughtDAG.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, withDescendants: { type: 'boolean' } },
      required: ['id'],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: 'read_attachment',
    description: 'Read the text of a file attached to a node (ids from get_map), a page at a time. Markdown and text files come back as written; PDFs, web pages, notebooks and images as their extracted text. When the answer has nextOffset, call again with offset = nextOffset to read on.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        attachmentId: { type: 'string' },
        offset: { type: 'integer', minimum: 0, description: 'character to start at (default 0)' },
        limit: { type: 'integer', minimum: 1, maximum: 100000, description: 'most characters to return (default 20000)' },
      },
      required: ['nodeId', 'attachmentId'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'focus_node',
    description: 'Center the person\'s view on a node, e.g. when the conversation comes back to it. Their own selection is left alone.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
];

// tool → bridge command; writes (and reads of one node's material) carry the
// id of the map this session last saw
const OPS = {
  get_map: { op: 'get_map' },
  list_maps: { op: 'list_maps' },
  create_map: { op: 'create_map' },
  open_map: { op: 'open_map' },
  add_nodes: { op: 'add_nodes', write: true },
  link_nodes: { op: 'link', write: true },
  unlink_nodes: { op: 'unlink', write: true },
  frame_branch: { op: 'frame_branch', write: true },
  edit_node: { op: 'edit_node', write: true },
  delete_node: { op: 'delete_node', write: true },
  focus_node: { op: 'focus_node', write: true },
  read_attachment: { op: 'read_attachment', write: true },
};

/** The map this session last read or opened. A write names it, so if the
 *  person switches canvases meanwhile the bridge refuses instead of drawing
 *  on the wrong map; get_map re-reads which one is open. */
let currentMapId = null;

async function bridge(op, args) {
  let info;
  try { info = JSON.parse(await readFile(DISCOVERY, 'utf8')); } catch { throw new Error(NOT_RUNNING); }
  let res;
  try {
    res = await fetch(`${info.url}/__thoughtdag-mcp/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.token}` },
      body: JSON.stringify({ op, args }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch {
    throw new Error(NOT_RUNNING);
  }
  let body;
  try { body = await res.json(); } catch { throw new Error(`ThoughtDAG answered ${res.status} without a readable body`); }
  if (!body.ok) throw new Error(body.error || `ThoughtDAG refused the command (${res.status})`);
  return body.result;
}

async function callTool(name, args = {}) {
  const spec = OPS[name];
  if (!spec) throw new Error(`unknown tool: ${name}`);
  const a = { ...(args && typeof args === 'object' ? args : {}) };
  if (spec.write && currentMapId && !a.mapId) a.mapId = currentMapId;
  const result = await bridge(spec.op, a);
  if (result?.map?.id) currentMapId = result.map.id;
  if (name === 'list_maps' && result?.activeId) currentMapId = result.activeId;
  return result;
}

async function serve() {
  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    const { id, method, params } = req;
    if (id === undefined || id === null) continue; // notifications need no answer
    try {
      if (method === 'initialize') {
        send({ jsonrpc: '2.0', id, result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'thoughtdag-map', version: VERSION },
          instructions: INSTRUCTIONS,
        } });
      } else if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      } else if (method === 'tools/call') {
        try {
          const result = await callTool(String(params?.name ?? ''), params?.arguments ?? {});
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } });
        } catch (err) {
          send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true } });
        }
      } else {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
      }
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
    }
  }
}

await serve();

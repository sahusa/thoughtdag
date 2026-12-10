import { useStore } from '../store';
import { useProjects, createProject, switchProject } from '../store/projects';
import { useUiStore } from './ui-store';
import { flushPendingWrites } from './persistence';
import { MapAuthoringError, type AuthoredNodeSpec, type LinkKind } from './map-authoring';

// The local MCP bridge, tab side. The dev server's bridge plugin
// (mcp-local/bridge-plugin.ts) relays each command an MCP client sends to
// the tab most recently in front; this module carries it out through the
// store — the same actions a person's clicks use, so layout, undo and
// persistence need nothing of their own — and sends the result back.
// Loaded in dev only (main.tsx); a production build has no bridge.

// keep in step with mcp-local/bridge-plugin.ts
const EV_HELLO = 'thoughtdag:mcp-hello';
const EV_ACTIVE = 'thoughtdag:mcp-active';
const EV_COMMAND = 'thoughtdag:mcp-command';
const EV_RESULT = 'thoughtdag:mcp-result';

type Args = Record<string, unknown>;

const fail = (msg: string): never => { throw new MapAuthoringError(msg); };
const str = (a: Args, key: string, required = true): string | undefined => {
  const v = a[key];
  if (v === undefined || v === null) return required ? fail(`${key} is required`) : undefined;
  if (typeof v !== 'string') return fail(`${key} must be a string`);
  return v;
};

/** The canvas is loaded and not between two canvases. */
async function ready(): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!useStore.persist.hasHydrated() || useProjects.getState().switching) {
    if (Date.now() > deadline) fail('the canvas is still loading; try again in a moment');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function activeMap() {
  const { projects, activeId } = useProjects.getState();
  const meta = projects.find((p) => p.id === activeId);
  return { id: activeId ?? '', name: meta?.name ?? '' };
}

/** A write names the map it was meant for: refused when the person has since switched to another. */
function onMap(a: Args) {
  const want = str(a, 'mapId', false);
  const { id, name } = activeMap();
  if (want && want !== id) fail(`map "${want}" is not the one open (the open map is "${name}", ${id}); call open_map first`);
}

const nodeExists = (id: string) => useStore.getState().nodes.some((n) => n.id === id) || fail(`node "${id}" is not on this map`);

// Center the view on a node and leave the selection alone: selecting turns on
// the canvas's context focus (everything outside the node's context dims),
// which on a mind map reads as "these ideas don't count"; and the selection
// is the person's, not the author's.
const focus = (id: string) => useUiStore.getState().setArrivalFocusNodeId(id);

const COMMANDS: Record<string, (a: Args) => unknown | Promise<unknown>> = {
  get_map: () => ({ map: activeMap(), ...useStore.getState().getMapOutline() }),

  list_maps: () => {
    const { projects, activeId } = useProjects.getState();
    return {
      activeId,
      maps: [...projects]
        .sort((x, y) => y.updatedAt - x.updatedAt)
        .map((p) => ({ id: p.id, name: p.name, updatedAt: new Date(p.updatedAt).toISOString(), active: p.id === activeId, ...(p.archived ? { archived: true } : {}) })),
    };
  },

  create_map: async (a) => {
    const name = str(a, 'name')!.trim() || fail('name cannot be empty');
    const id = await createProject(name);
    await ready();
    if (useProjects.getState().activeId !== id) fail('the new map was created but could not be opened');
    return { map: activeMap() };
  },

  open_map: async (a) => {
    const id = str(a, 'mapId')!;
    if (!useProjects.getState().projects.some((p) => p.id === id)) fail(`map "${id}" does not exist; list_maps shows the ones there are`);
    await switchProject(id);
    await ready();
    if (useProjects.getState().activeId !== id) fail(`could not open map "${id}"`);
    return { map: activeMap(), ...useStore.getState().getMapOutline() };
  },

  add_nodes: (a) => {
    onMap(a);
    if (!Array.isArray(a.nodes)) fail('nodes must be a list');
    const r = useStore.getState().addAuthoredNodes(a.nodes as AuthoredNodeSpec[]);
    if (a.focus !== false) focus(r.ids[r.ids.length - 1]);
    return r;
  },

  link: (a) => {
    onMap(a);
    const kind = (str(a, 'kind', false) ?? 'reference') as LinkKind;
    if (kind !== 'reference' && kind !== 'flow') fail('kind must be "reference" or "flow"');
    return useStore.getState().linkAuthoredNodes(str(a, 'source')!, str(a, 'target')!, kind);
  },

  unlink: (a) => {
    onMap(a);
    return useStore.getState().unlinkAuthoredNodes(str(a, 'source')!, str(a, 'target')!);
  },

  frame_branch: (a) => {
    onMap(a);
    const rootId = str(a, 'rootId')!;
    const r = useStore.getState().frameAuthoredBranch(rootId, str(a, 'title')!, str(a, 'color', false) ?? 'gray');
    if (a.focus !== false) focus(rootId);
    return r;
  },

  edit_node: (a) => {
    onMap(a);
    const id = str(a, 'id')!;
    useStore.getState().editAuthoredNode(id, { title: str(a, 'title', false), content: str(a, 'content', false) });
    return { id };
  },

  delete_node: (a) => {
    onMap(a);
    const id = str(a, 'id')!;
    nodeExists(id);
    const s = useStore.getState();
    const before = s.nodes.length;
    // with descendants = the subtree goes; without = only this node, its children stay as new roots
    if (a.withDescendants === true) s.deleteNode(id); else s.batchDelete([id]);
    const removed = before - useStore.getState().nodes.length;
    if (removed === 0) fail('the canvas is busy; nothing was deleted');
    // a framed branch closes up around the gap
    useStore.getState().arrangeFrames();
    return { removed };
  },

  read_attachment: (a) => {
    onMap(a);
    const num = (key: string): number | undefined => {
      const v = a[key];
      if (v === undefined || v === null) return undefined;
      return typeof v === 'number' ? v : fail(`${key} must be a number`);
    };
    return useStore.getState().readMapAttachment(str(a, 'nodeId')!, str(a, 'attachmentId')!, num('offset'), num('limit'));
  },

  focus_node: (a) => {
    onMap(a);
    const id = str(a, 'id')!;
    nodeExists(id);
    focus(id);
    return { id };
  },
};

export async function runBridgeCommand(op: string, args: Args): Promise<unknown> {
  const run = COMMANDS[op] ?? fail(`unknown command "${op}"`);
  await ready();
  const result = await run(args && typeof args === 'object' ? args : {});
  // the store's writes are debounced (lib/persistence): an "ok" means the map
  // is on disk, so a reload right after the author's call loses nothing
  await flushPendingWrites();
  return result;
}

if (import.meta.hot) {
  const hot = import.meta.hot;
  const visible = () => document.visibilityState === 'visible';
  hot.send(EV_HELLO, { visible: visible() });
  const front = () => { if (visible()) hot.send(EV_ACTIVE, {}); };
  window.addEventListener('focus', front);
  document.addEventListener('visibilitychange', front);
  // after a dev server restart the socket reconnects as a new client: say hello again
  hot.on('vite:ws:connect', () => hot.send(EV_HELLO, { visible: visible() }));
  hot.on(EV_COMMAND, (msg: { id: string; op: string; args: Args }) => {
    void runBridgeCommand(msg.op, msg.args)
      .then((result) => hot.send(EV_RESULT, { id: msg.id, ok: true, result }))
      .catch((e: unknown) => hot.send(EV_RESULT, { id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) }));
  });
}

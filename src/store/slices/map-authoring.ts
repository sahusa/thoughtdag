import type { StateCreator } from 'zustand';
import { authorNodes, linkNodes, editMapNode, mapOutline, readAttachment, MapAuthoringError } from '../../lib/map-authoring';
import { condenseGuard } from '../../lib/condense-guard';
import type { StoreState, MapAuthoringSlice } from '../types';

// The store face of lib/map-authoring: each action is one undoable step
// (history recorded before and after), logged in the canvas event log, and
// never starts a generation. Errors are thrown, not toasted: the caller is a
// remote author (the MCP bridge) that reports them back to whoever asked.

const guard = () => {
  if (condenseGuard()) throw new MapAuthoringError('the canvas is busy condensing; try again in a moment');
};

export const createMapAuthoringSlice: StateCreator<StoreState, [], [], MapAuthoringSlice> = (set, get) => ({
  addAuthoredNodes: (specs) => {
    guard();
    const { nodes, edges } = get();
    const r = authorNodes(nodes, edges, specs);
    get().pushHistory();
    // the selection stays the person's: an author never moves it
    set({ nodes: r.nodes, edges: r.edges });
    for (const id of r.ids) get().logEvent('ask', id, { authored: true });
    get().pushHistory();
    return { ids: r.ids, refs: r.refs };
  },

  linkAuthoredNodes: (sourceId, targetId, kind = 'reference') => {
    guard();
    const { nodes, edges } = get();
    const r = linkNodes(nodes, edges, sourceId, targetId, kind);
    if (!r.created) return { edgeId: r.edgeId, created: false };
    get().pushHistory();
    set({ edges: r.edges });
    get().logEvent('connect', r.edgeId, { authored: true });
    get().pushHistory();
    return { edgeId: r.edgeId, created: true };
  },

  editAuthoredNode: (nodeId, patch) => {
    guard();
    const nodes = editMapNode(get().nodes, nodeId, patch);
    get().pushHistory();
    set({ nodes });
    get().logEvent(patch.content !== undefined ? 'edit-response' : 'edit-question', nodeId, { authored: true });
    get().pushHistory();
  },

  getMapOutline: () => mapOutline(get().nodes, get().edges),

  readMapAttachment: (nodeId, attachmentId, offset, limit) => readAttachment(get().nodes, nodeId, attachmentId, offset, limit),
});

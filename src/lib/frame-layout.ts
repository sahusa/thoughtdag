import type { ThoughtNode, ThoughtEdge } from '../types';
import { estimateNodeHeight, nodeHeight } from './layout';
import { LAYOUT_COL_WIDTH, LAYOUT_H_GAP, LAYOUT_V_GAP } from './constants';

// Framed branches: a frame that names a branch head (data.frameRootId) owns
// that node and everything hanging from it, and the branch is laid out as a
// block of its own inside the frame. The column-tree layout gives a node's
// extra children the columns right beside it, so on a fan-out-heavy mind map
// neighbouring branches share columns and interleave: no rectangle could hold
// one theme without cutting through another. Here each branch is packed on
// its own: a node's children sit below it in a grid of at most
// FRAME_GRID_COLS columns, an only child straight below its parent (the
// arrow order and the vertical alignment of a chain still hold), and the
// framed blocks stand side by side under the node they hang from, wrapping
// into rows. Nodes outside every framed branch keep their place.
//
// Pure over { nodes, edges }; returns the same array when the map has no
// framed branch, so callers can apply it after every change at no cost.

export const FRAME_GRID_COLS = 3;
/** Inside a frame: room for the title bar above, a margin elsewhere. */
export const FRAME_PAD = { x: 48, top: 104, bottom: 56 };
/** Between two framed blocks, across and down. */
export const FRAME_GAP = 120;
/** A row of frames wraps past this width (about three full frames). */
export const FRAME_ROW_MAX_WIDTH = 3 * (FRAME_GRID_COLS * LAYOUT_COL_WIDTH + (FRAME_GRID_COLS - 1) * LAYOUT_H_GAP + 2 * FRAME_PAD.x) + 2 * FRAME_GAP;
/** Between two rows of siblings inside a block: tighter than parent → child. */
const ROW_GAP = 64;

const CONTENT_KINDS = ['note', 'file', 'link', 'frame'];
const isContent = (n: ThoughtNode) => CONTENT_KINDS.includes(n.data.stepKind ?? '');
export const isFramedBranch = (n: ThoughtNode) => n.data.stepKind === 'frame' && !!n.data.frameRootId;

/** A card's height for packing: a folded card by its folded estimate (its
 *  last measurement may still be the open card), any other the layout's own. */
const cardHeight = (n: ThoughtNode) => (n.data.isCollapsed ? estimateNodeHeight(n) : nodeHeight(n));

/**
 * Each thought node's owner: the parent it is laid out under. Same rule as
 * the layout's claimant: the first solid edge that reached it, a continued
 * parent before one that explored it out; with no solid edge, the one
 * reference it was re-wired from.
 */
export function ownerOf(nodes: ThoughtNode[], edges: ThoughtEdge[]): Map<string, string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const owner = new Map<string, string>();
  for (const n of nodes) {
    if (isContent(n)) continue;
    const ins = edges.filter((e) => e.target === n.id && !e.data?.isWatch && byId.has(e.source) && !isContent(byId.get(e.source)!));
    const solid = ins.filter((e) => !e.data?.isCrossLink);
    const pick = solid.find((e) => !e.data?.isBranchFromSelection) ?? solid[0] ?? ins.find((e) => e.data?.isCrossLink);
    if (pick) owner.set(n.id, pick.source);
  }
  return owner;
}

/** Children by owner, in edge order (the order the branch was written in). */
function childrenOf(edges: ThoughtEdge[], owner: Map<string, string>): Map<string, string[]> {
  const kids = new Map<string, string[]>();
  for (const e of edges) {
    if (owner.get(e.target) !== e.source) continue;
    const list = kids.get(e.source) ?? [];
    if (!list.includes(e.target)) list.push(e.target);
    kids.set(e.source, list);
  }
  return kids;
}

/** The nodes a framed branch holds: its head and every node owned below it,
 *  stopping at the head of another framed branch. */
export function branchMembers(rootId: string, kids: Map<string, string[]>, stop: Set<string> = new Set()): string[] {
  const out: string[] = [];
  const queue = [rootId];
  const seen = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const c of kids.get(id) ?? []) if (!stop.has(c)) queue.push(c);
  }
  return out;
}

interface Block { w: number; h: number; place: (x: number, y: number, at: Map<string, { x: number; y: number }>) => void }

/** Pack a node and the nodes it owns: the node on top-left, its children's
 *  blocks below it, left to right, wrapping at FRAME_GRID_COLS columns. */
function packBlock(id: string, byId: Map<string, ThoughtNode>, kids: Map<string, string[]>, stop: Set<string>): Block {
  const node = byId.get(id)!;
  const h0 = cardHeight(node);
  const children = (kids.get(id) ?? []).filter((c) => byId.has(c) && !stop.has(c) && !isContent(byId.get(c)!));
  const blocks = children.map((c) => ({ id: c, b: packBlock(c, byId, kids, stop) }));
  const rowMax = FRAME_GRID_COLS * LAYOUT_COL_WIDTH + (FRAME_GRID_COLS - 1) * LAYOUT_H_GAP;
  const rows: { items: typeof blocks; w: number; h: number }[] = [];
  for (const it of blocks) {
    const row = rows[rows.length - 1];
    const w = row ? row.w + LAYOUT_H_GAP + it.b.w : it.b.w;
    if (row && w <= rowMax) {
      row.items.push(it); row.w = w; row.h = Math.max(row.h, it.b.h);
    } else {
      rows.push({ items: [it], w: it.b.w, h: it.b.h });
    }
  }
  const gridH = rows.reduce((s, r, i) => s + r.h + (i ? ROW_GAP : 0), 0);
  return {
    w: Math.max(LAYOUT_COL_WIDTH, ...rows.map((r) => r.w)),
    h: rows.length ? h0 + LAYOUT_V_GAP + gridH : h0,
    place: (x, y, at) => {
      at.set(id, { x, y });
      let ry = y + h0 + LAYOUT_V_GAP;
      for (const r of rows) {
        let rx = x;
        for (const it of r.items) { it.b.place(rx, ry, at); rx += it.b.w + LAYOUT_H_GAP; }
        ry += r.h + ROW_GAP;
      }
    },
  };
}

/** Lay out every framed branch as a block inside its frame; see the header. */
export function arrangeFramedBranches(nodes: ThoughtNode[], edges: ThoughtEdge[]): ThoughtNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const frames = nodes.filter((n) => isFramedBranch(n) && byId.has(n.data.frameRootId!) && !isContent(byId.get(n.data.frameRootId!)!));
  if (frames.length === 0) return nodes;
  const owner = ownerOf(nodes, edges);
  const kids = childrenOf(edges, owner);
  const heads = new Set(frames.map((f) => f.data.frameRootId!));

  // the order the heads were written in under their parent(s)
  const edgeIndex = (head: string) => {
    const i = edges.findIndex((e) => e.target === head && e.source === owner.get(head));
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const ordered = [...frames].sort((a, b) => edgeIndex(a.data.frameRootId!) - edgeIndex(b.data.frameRootId!));

  // the framed blocks start below the lowest parent they hang from, at the
  // leftmost one; heads with no parent outside a frame stay where their frame is
  const anchors = ordered
    .map((f) => owner.get(f.data.frameRootId!))
    .filter((o): o is string => !!o && byId.has(o) && !heads.has(o));
  const origin = anchors.length
    ? {
        x: Math.min(...anchors.map((o) => byId.get(o)!.position.x)),
        y: Math.max(...anchors.map((o) => byId.get(o)!.position.y + cardHeight(byId.get(o)!))) + LAYOUT_V_GAP,
      }
    : { x: ordered[0].position.x, y: ordered[0].position.y };

  const at = new Map<string, { x: number; y: number }>();
  const frameBox = new Map<string, { x: number; y: number; width: number; height: number }>();
  let x = origin.x;
  let y = origin.y;
  let rowH = 0;
  for (const f of ordered) {
    const b = packBlock(f.data.frameRootId!, byId, kids, new Set([...heads].filter((h) => h !== f.data.frameRootId)));
    const width = b.w + 2 * FRAME_PAD.x;
    const height = FRAME_PAD.top + b.h + FRAME_PAD.bottom;
    if (x > origin.x && x + width - origin.x > FRAME_ROW_MAX_WIDTH) {
      x = origin.x; y += rowH + FRAME_GAP; rowH = 0;
    }
    frameBox.set(f.id, { x, y, width, height });
    b.place(x + FRAME_PAD.x, y + FRAME_PAD.top, at);
    x += width + FRAME_GAP;
    rowH = Math.max(rowH, height);
  }

  return nodes.map((n) => {
    const box = frameBox.get(n.id);
    if (box) {
      const same = n.position.x === box.x && n.position.y === box.y && n.width === box.width && n.height === box.height;
      return same ? n : { ...n, position: { x: box.x, y: box.y }, width: box.width, height: box.height, measured: undefined };
    }
    const p = at.get(n.id);
    if (!p || (p.x === n.position.x && p.y === n.position.y)) return n;
    return { ...n, position: p };
  });
}

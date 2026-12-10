import type { Position } from '@xyflow/react';
import type { ThoughtNode } from '../types';
import { nodeHeight } from './layout';
import { NODE_CSS_WIDTH, LAYOUT_V_GAP } from './constants';

// Collision-aware bezier routing, the light way: build the natural arc,
// then — if it passes through any node card — try a few sideways "bends"
// (control points pushed perpendicular to the edge) and keep the first
// candidate that clears every card. No A*, no visibility graph: a handful
// of samples per candidate is enough at canvas scale, and edges stay
// stable while dragging because candidates are tried in a fixed order.

interface Pt { x: number; y: number }

const BENDS = [0, 0.18, -0.18, 0.36, -0.36, 0.55, -0.55];
const SAMPLES = 22;
const MARGIN = 10; // clearance around cards

function controlFor(pos: Position | undefined, x: number, y: number, ox: number, oy: number): Pt {
  // Control point extends along the handle direction, like a normal bezier
  switch (pos) {
    case 'left': return { x: x - ox, y };
    case 'right': return { x: x + ox, y };
    case 'top': return { x, y: y - oy };
    default: return { x, y: y + oy }; // bottom / undefined
  }
}

function cubicAt(p0: Pt, p1: Pt, p2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

export interface RoutedPath {
  path: string;
  labelX: number;
  labelY: number;
}

export function routeEdge(
  sourceX: number, sourceY: number, sourcePosition: Position | undefined,
  targetX: number, targetY: number, targetPosition: Position | undefined,
  sourceId: string, targetId: string,
  nodes: ThoughtNode[],
): RoutedPath {
  // Horizontal edges carry fixed semantic anchors (source right edge →
  // target left edge). When the target's CENTER lies left of the source's
  // center (hand-placed nodes), mirror both anchors about their node's
  // vertical centerline: the edge leaves left and enters right instead of
  // looping around the source card. Center comparison keeps the direction
  // matching what you see (a card mostly on the left connects from the
  // left, even while still overlapping); the flip at center-crossing is a
  // single follow-the-drag switch, not a flutter. Render-time only — the
  // stored handles keep their meaning. Centerline mirroring also keeps
  // glyph-tier anchors hugging the seal.
  if (sourcePosition === 'right' && targetPosition === 'left') {
    const src = nodes.find((n) => n.id === sourceId);
    const tgt = nodes.find((n) => n.id === targetId);
    if (src && tgt) {
      const sCx = src.position.x + (src.measured?.width ?? NODE_CSS_WIDTH) / 2;
      const tCx = tgt.position.x + (tgt.measured?.width ?? NODE_CSS_WIDTH) / 2;
      if (tCx < sCx) {
        sourceX = 2 * sCx - sourceX;
        targetX = 2 * tCx - targetX;
        sourcePosition = 'left' as Position;
        targetPosition = 'right' as Position;
      }
    }
  }
  const p0: Pt = { x: sourceX, y: sourceY };
  const p3: Pt = { x: targetX, y: targetY };
  const dist = Math.hypot(targetX - sourceX, targetY - sourceY);
  const offset = Math.min(Math.max(dist * 0.45, 40), 260);

  // Obstacles: every card except the two endpoints, inflated by MARGIN
  const obstacles = nodes
    .filter((n) => n.id !== sourceId && n.id !== targetId)
    .map((n) => ({
      x1: n.position.x - MARGIN,
      y1: n.position.y - MARGIN,
      x2: n.position.x + (n.measured?.width ?? NODE_CSS_WIDTH) + MARGIN,
      y2: n.position.y + nodeHeight(n) + MARGIN,
    }));

  // Unit normal to the straight source→target line, for sideways bending
  const nx = dist > 0 ? -(targetY - sourceY) / dist : 0;
  const ny = dist > 0 ? (targetX - sourceX) / dist : 0;

  let best: { c1: Pt; c2: Pt; hits: number } | null = null;

  for (const bend of BENDS) {
    const sway = bend * dist;
    const c1 = controlFor(sourcePosition, sourceX, sourceY, offset, offset);
    const c2 = controlFor(targetPosition, targetX, targetY, offset, offset);
    c1.x += nx * sway; c1.y += ny * sway;
    c2.x += nx * sway; c2.y += ny * sway;

    let hits = 0;
    for (let i = 1; i < SAMPLES; i++) {
      const pt = cubicAt(p0, c1, c2, p3, i / SAMPLES);
      for (const o of obstacles) {
        if (pt.x > o.x1 && pt.x < o.x2 && pt.y > o.y1 && pt.y < o.y2) { hits++; break; }
      }
    }
    if (hits === 0) { best = { c1, c2, hits }; break; }
    if (!best || hits < best.hits) best = { c1, c2, hits };
  }

  const { c1, c2 } = best!;
  const mid = cubicAt(p0, c1, c2, p3, 0.5);
  return {
    path: `M ${sourceX} ${sourceY} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${targetX} ${targetY}`,
    labelX: mid.x,
    labelY: mid.y,
  };
}

// ── Right angles ──
// The orthogonal shape (appearance setting): straight runs that turn at
// right angles, the look of an org chart. A downward link leaves its parent,
// turns halfway into the gap below it, runs across and drops into the child,
// so the children of one parent share a trunk. When that drop would pass
// behind another card (a child in the second row of a framed grid sits
// under one in the first), the link runs down the gutter beside the child
// and enters it from just above. Frames are regions, not obstacles.

const STUB = 24;
const GUTTER = 32;

type Box = { x1: number; y1: number; x2: number; y2: number };

function cardBoxes(nodes: ThoughtNode[], sourceId: string, targetId: string): Box[] {
  return nodes
    .filter((n) => n.id !== sourceId && n.id !== targetId && n.data.stepKind !== 'frame')
    .map((n) => ({
      x1: n.position.x - MARGIN,
      y1: n.position.y - MARGIN,
      x2: n.position.x + (n.measured?.width ?? NODE_CSS_WIDTH) + MARGIN,
      y2: n.position.y + nodeHeight(n) + MARGIN,
    }));
}

/** Does any axis-aligned run of the polyline pass through a card? */
function crossesCard(pts: Pt[], boxes: Box[]): boolean {
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const x1 = Math.min(a.x, b.x), x2 = Math.max(a.x, b.x), y1 = Math.min(a.y, b.y), y2 = Math.max(a.y, b.y);
    for (const o of boxes) {
      if (x2 > o.x1 && x1 < o.x2 && y2 > o.y1 && y1 < o.y2) return true;
    }
  }
  return false;
}

function polyline(pts: Pt[]): RoutedPath {
  // drop repeated points and merge straight runs, so the path has real corners only
  const clean = pts.filter((p, i) => i === 0 || p.x !== pts[i - 1].x || p.y !== pts[i - 1].y);
  let longest = 0, label = clean[0];
  for (let i = 1; i < clean.length; i++) {
    const len = Math.abs(clean[i].x - clean[i - 1].x) + Math.abs(clean[i].y - clean[i - 1].y);
    if (len > longest) { longest = len; label = { x: (clean[i].x + clean[i - 1].x) / 2, y: (clean[i].y + clean[i - 1].y) / 2 }; }
  }
  return { path: clean.map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${p.y}`).join(' '), labelX: label.x, labelY: label.y };
}

export function routeOrthogonal(
  sourceX: number, sourceY: number, sourcePosition: Position | undefined,
  targetX: number, targetY: number, targetPosition: Position | undefined,
  sourceId: string, targetId: string,
  nodes: ThoughtNode[],
): RoutedPath {
  const s: Pt = { x: sourceX, y: sourceY };
  const t: Pt = { x: targetX, y: targetY };
  const down = (sourcePosition ?? 'bottom') === 'bottom' && targetPosition === 'top';
  const side = (sourcePosition === 'right' || sourcePosition === 'left') && (targetPosition === 'left' || targetPosition === 'right');

  if (side) {
    // across: out to the middle, up or down, in
    const midX = (sourceX + targetX) / 2;
    return polyline([s, { x: midX, y: sourceY }, { x: midX, y: targetY }, t]);
  }
  if (!down) {
    // mixed sides (a branch handle into a top, ...): one corner
    return polyline(sourcePosition === 'right' || sourcePosition === 'left'
      ? [s, { x: targetX, y: sourceY }, t]
      : [s, { x: sourceX, y: targetY }, t]);
  }
  const boxes = cardBoxes(nodes, sourceId, targetId);
  const turnY = targetY > sourceY + 2 * STUB ? Math.min(sourceY + LAYOUT_V_GAP / 2, (sourceY + targetY) / 2) : sourceY + STUB;
  // a child straight below is one drop, unless a card sits between them
  const direct = Math.abs(targetX - sourceX) < 1 ? [s, t] : [s, { x: sourceX, y: turnY }, { x: targetX, y: turnY }, t];
  if (!crossesCard(direct, boxes)) return polyline(direct);

  const tgt = nodes.find((n) => n.id === targetId);
  if (tgt) {
    const left = tgt.position.x - GUTTER;
    const right = tgt.position.x + (tgt.measured?.width ?? NODE_CSS_WIDTH) + GUTTER;
    const aboveY = targetY - GUTTER;
    const nearFirst = Math.abs(left - sourceX) <= Math.abs(right - sourceX) ? [left, right] : [right, left];
    for (const gx of nearFirst) {
      const route = [s, { x: sourceX, y: turnY }, { x: gx, y: turnY }, { x: gx, y: aboveY }, { x: targetX, y: aboveY }, t];
      if (!crossesCard(route, boxes)) return polyline(route);
    }
  }
  return polyline(direct);
}

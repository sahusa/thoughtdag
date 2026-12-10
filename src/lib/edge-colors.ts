import type { ThoughtNode, ThoughtEdge } from '../types';

// One color per parent: every solid arrow leaving a node wears that node's
// color, so "these four come from there" reads at a glance on a mind map.
// Colors go to parents in the order their first arrow was drawn, so
// neighbouring branches (written one after another) never share a color
// until the palette wraps. References (dashed), watch wires and arrows out
// of material keep their own semantic colors: they mean something else.

/** Mid-tone hues that stay readable on the light and the dark canvas.
    None equals a semantic edge color (accent, warm, trace, watch). */
export const PARENT_EDGE_COLORS = [
  '#7C6CF0', // violet
  '#0284C7', // sky
  '#059669', // emerald
  '#D97706', // amber
  '#E11D48', // rose
  '#0D9488', // teal
  '#C026D3', // fuchsia
  '#65A30D', // lime
  '#EA580C', // orange
  '#2563EB', // blue
];

const MATERIAL = ['note', 'file', 'link', 'frame'];

/** parent id → its color, for every thought node with a solid arrow out. */
export function parentEdgeColors(nodes: ThoughtNode[], edges: ThoughtEdge[]): Map<string, string> {
  const material = new Set(nodes.filter((n) => MATERIAL.includes(n.data.stepKind ?? '')).map((n) => n.id));
  const colors = new Map<string, string>();
  for (const e of edges) {
    if (e.data?.isCrossLink || e.data?.isWatch || material.has(e.source) || colors.has(e.source)) continue;
    colors.set(e.source, PARENT_EDGE_COLORS[colors.size % PARENT_EDGE_COLORS.length]);
  }
  return colors;
}

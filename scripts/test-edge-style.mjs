#!/usr/bin/env node
// Edge appearance (lib/edge-path routeOrthogonal + lib/edge-colors):
//   - right angles: every run is horizontal or vertical, a child straight
//     below is one straight drop, and a link to a card in a grid's second
//     row never passes behind a card of the first row
//   - one color per parent: arrows out of one node share a color, the next
//     parent drawn gets the next color, dashed references get none
//
// Run: node scripts/test-edge-style.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-edge-style-'));
const bundle = join(tmp, 'edge-style.mjs');
await build({
  stdin: {
    contents: "export * from './edge-path'; export * from './edge-colors'; export { nodeHeight } from './layout';",
    resolveDir: join(ROOT, 'src/lib'), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  external: ['@xyflow/react'],
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false' },
});
const { routeOrthogonal, parentEdgeColors, PARENT_EDGE_COLORS, nodeHeight } = await import(pathToFileURL(bundle).href);
rmSync(tmp, { recursive: true, force: true });

let failures = 0;
const test = (name, fn) => { try { fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); } };
const assert = (c, m) => { if (!c) throw new Error(m); };

const W = 520;
const card = (id, x, y, extra = {}) => ({ id, position: { x, y }, measured: { width: W, height: 260 }, data: { question: id, response: '', isCollapsed: true, ...extra } });
const points = (path) => path.replace(/[ML]/g, ' ').trim().split(/\s+/).map(Number).reduce((a, v, i) => (i % 2 ? (a[a.length - 1].y = v, a) : [...a, { x: v, y: 0 }]), []);
const bottomOf = (n) => ({ x: n.position.x + W / 2, y: n.position.y + nodeHeight(n) });
const topOf = (n) => ({ x: n.position.x + W / 2, y: n.position.y });
const route = (nodes, a, b) => {
  const s = bottomOf(a), t = topOf(b);
  return points(routeOrthogonal(s.x, s.y, 'bottom', t.x, t.y, 'top', a.id, b.id, nodes).path);
};
const axisAligned = (pts) => pts.every((p, i) => i === 0 || p.x === pts[i - 1].x || p.y === pts[i - 1].y);
const behindCard = (pts, nodes, skip) => nodes.filter((n) => !skip.includes(n.id)).some((n) => pts.some((p, i) => {
  if (i === 0) return false;
  const a = pts[i - 1];
  const x1 = Math.min(a.x, p.x), x2 = Math.max(a.x, p.x), y1 = Math.min(a.y, p.y), y2 = Math.max(a.y, p.y);
  return x2 > n.position.x && x1 < n.position.x + W && y2 > n.position.y && y1 < n.position.y + nodeHeight(n);
}));

// a parent with a grid of children under it: two rows of three
const parent = card('p', 0, 0);
const top = nodeHeight(parent) + 96;
const row1 = [0, 1, 2].map((i) => card(`r1${i}`, i * 584, top));
const row2 = [0, 1, 2].map((i) => card(`r2${i}`, i * 584, top + nodeHeight(row1[0]) + 64));
const nodes = [parent, ...row1, ...row2, { ...card('f', -48, -104), data: { stepKind: 'frame', question: 'F', response: '' }, measured: { width: 4000, height: 4000 } }];

console.log('edge style');

test('right angles: every run is horizontal or vertical', () => {
  for (const c of [...row1, ...row2]) {
    const pts = route(nodes, parent, c);
    assert(axisAligned(pts), `${c.id}: ${JSON.stringify(pts)}`);
  }
});

test('right angles: a child straight below is one straight drop', () => {
  const pts = route(nodes, parent, row1[0]);
  assert(pts.length === 2, `expected 2 points, got ${JSON.stringify(pts)}`);
});

test('right angles: no link passes behind another card, frames are no obstacle', () => {
  for (const c of [...row1, ...row2]) {
    const pts = route(nodes, parent, c);
    assert(!behindCard(pts, nodes.filter((n) => n.data.stepKind !== 'frame'), ['p', c.id]), `${c.id} passes behind a card: ${JSON.stringify(pts)}`);
  }
});

test('right angles: the link ends going down into the child (the arrow points down)', () => {
  for (const c of [...row1, ...row2]) {
    const pts = route(nodes, parent, c);
    const [a, b] = pts.slice(-2);
    assert(a.x === b.x && b.y > a.y, `${c.id} enters sideways: ${JSON.stringify(pts.slice(-2))}`);
  }
});

test('one color per parent: shared out of one node, the next parent the next color, references none', () => {
  const e = (s, t, data = {}) => ({ id: `${s}-${t}`, source: s, target: t, data });
  const colors = parentEdgeColors(
    [card('a', 0, 0), card('b', 0, 0), card('c', 0, 0), card('m', 0, 0, { stepKind: 'note' })],
    [e('a', 'b'), e('a', 'c'), e('c', 'b', { isCrossLink: true }), e('b', 'x'), e('m', 'a')],
  );
  assert(colors.get('a') === PARENT_EDGE_COLORS[0] && colors.get('b') === PARENT_EDGE_COLORS[1], JSON.stringify([...colors]));
  assert(!colors.has('c') && !colors.has('m'), 'a reference or material source got a color');
});

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);

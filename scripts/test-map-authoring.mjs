#!/usr/bin/env node
// Map authoring invariants (lib/map-authoring + store/slices/map-authoring):
// nodes written by an outside author over the local MCP bridge.
//
// The rules being checked:
//   - an authored node is a finished node: no generation, nothing loading
//   - it is placed by the canvas's own layout: a child continues BELOW its
//     parent, siblings never overlap, nodes already on the map do not move
//   - a batch is all or nothing: one bad spec, the map is unchanged
//   - wiring keeps the DAG honest: a flow edge that would close a cycle is
//     refused, a parent already upstream of another named parent gets no wire
//   - one call is one undo step, and redo brings it back exactly
//
// Run: node scripts/test-map-authoring.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'tdag-map-authoring-'));
const bundle = join(tmp, 'map-authoring.mjs');
const STUBS = {
  'condense-guard': 'export const condenseGuard = () => globalThis.__condensing === true;',
  'ui-store': 'export const toast = () => "";',
  i18n: 'export const t = (k) => k; export const fmt = (s) => s;',
};
await build({
  stdin: {
    contents: `
      import { create } from 'zustand';
      import { createHistorySlice } from './history';
      import { createMapAuthoringSlice } from './map-authoring';
      export * from '../../lib/map-authoring';
      export { nodeHeight } from '../../lib/layout';
      export const makeStore = () => create((set, get, api) => ({
        ...createHistorySlice(set, get, api),
        ...createMapAuthoringSlice(set, get, api),
        nodes: [], edges: [], events: [], selectedNodeId: null, selectedNodeIds: [],
        logEvent: (op, id, d) => set((s) => ({ events: [...s.events, { op, id, d }] })),
      }));`,
    resolveDir: join(ROOT, 'src/store/slices'),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  define: { 'import.meta.env.VITE_API_BASE': '""', 'import.meta.env.DEV': 'false' },
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /(condense-guard|ui-store|i18n)$/ }, (a) => ({ path: a.path.split('/').pop(), namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }));
    },
  }],
});
const M = await import(pathToFileURL(bundle).href);
rmSync(tmp, { recursive: true, force: true });
const { authorNodes, linkNodes, editMapNode, mapOutline, readAttachment, MapAuthoringError, nodeHeight, makeStore } = M;

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const throwsAuthoring = (fn, what) => {
  try { fn(); } catch (e) { assert(e instanceof MapAuthoringError, `${what}: threw ${e?.constructor?.name}, not MapAuthoringError`); return; }
  throw new Error(`${what}: did not throw`);
};
let seq = 0;
const ids = () => `n${++seq}`;
const byId = (nodes, id) => nodes.find((n) => n.id === id);
const W = 520;
const overlaps = (a, b) =>
  a.position.x < b.position.x + W && a.position.x + W > b.position.x
  && a.position.y < b.position.y + nodeHeight(b) && a.position.y + nodeHeight(a) > b.position.y;

// a small map: root with three children, one grandchild
function sampleMap() {
  return authorNodes([], [], [
    { ref: 'root', title: 'Photosynthesis', content: 'How plants turn light into sugar.' },
    { ref: 'light', title: 'Light reactions', content: 'Thylakoid membranes, ATP and NADPH.', parentIds: ['root'] },
    { ref: 'calvin', title: 'Calvin cycle', content: 'Carbon fixation in the stroma.', parentIds: ['root'] },
    { ref: 'factors', title: 'Limiting factors', parentIds: ['root'] },
    { ref: 'rubisco', title: 'RuBisCO', content: 'The enzyme that fixes CO2.', parentIds: ['calvin'] },
  ], ids);
}

console.log('map authoring');

test('authored nodes are finished nodes: content as the answer, nothing loading', () => {
  const r = sampleMap();
  assert(r.ids.length === 5 && r.nodes.length === 5, `expected 5 nodes, got ${r.nodes.length}`);
  for (const n of r.nodes) {
    assert(!n.data.isLoading, `${n.id} is loading`);
    assert(n.data.authoredBy === 'mcp', `${n.id} not marked authored`);
    assert(n.data.responses.length === 1 && n.data.responseIndex === 0, `${n.id} versions wrong`);
    assert(n.data.responses[0] === n.data.response, `${n.id} response/versions disagree`);
  }
  const root = byId(r.nodes, r.refs.root);
  assert(root.data.isRoot && root.data.question === 'Photosynthesis', 'root wrong');
  assert(byId(r.nodes, r.refs.factors).data.response === '', 'a bare heading keeps an empty body');
});

test('refs resolve within the batch and wire solid edges parent → child', () => {
  const r = sampleMap();
  assert(r.edges.length === 4, `expected 4 edges, got ${r.edges.length}`);
  for (const e of r.edges) assert(!e.data?.isCrossLink && e.sourceHandle === 'continue' && e.targetHandle === 'top', `${e.id} not a flow edge`);
  assert(r.edges.some((e) => e.source === r.refs.calvin && e.target === r.refs.rubisco), 'calvin → rubisco missing');
});

test('a child continues below its parent; no two cards overlap', () => {
  const r = sampleMap();
  for (const e of r.edges) {
    const p = byId(r.nodes, e.source), c = byId(r.nodes, e.target);
    assert(c.position.y >= p.position.y + nodeHeight(p), `${c.data.question} (y=${c.position.y}) not below ${p.data.question} (y=${p.position.y}, h=${nodeHeight(p)})`);
  }
  for (let i = 0; i < r.nodes.length; i++) for (let j = i + 1; j < r.nodes.length; j++) {
    assert(!overlaps(r.nodes[i], r.nodes[j]), `${r.nodes[i].data.question} overlaps ${r.nodes[j].data.question}`);
  }
});

test('a parent folds when it gets a child; leaves stay open', () => {
  const r = sampleMap();
  assert(byId(r.nodes, r.refs.root).data.isCollapsed, 'root not folded');
  assert(byId(r.nodes, r.refs.calvin).data.isCollapsed, 'calvin not folded');
  assert(!byId(r.nodes, r.refs.rubisco).data.isCollapsed, 'leaf folded');
});

test('adding to a map moves no node already on it', () => {
  const a = sampleMap();
  const b = authorNodes(a.nodes, a.edges, [
    { title: 'C4 plants', parentIds: [a.refs.calvin] },
    { title: 'Chlorophyll', parentIds: [a.refs.light] },
    { title: 'A new topic' },
  ], ids);
  for (const n of a.nodes) {
    const after = byId(b.nodes, n.id);
    assert(after.position.x === n.position.x && after.position.y === n.position.y, `${n.data.question} moved`);
  }
  for (let i = 0; i < b.nodes.length; i++) for (let j = i + 1; j < b.nodes.length; j++) {
    assert(!overlaps(b.nodes[i], b.nodes[j]), `${b.nodes[i].data.question} overlaps ${b.nodes[j].data.question}`);
  }
});

test('a parent already upstream of another named parent gets no wire', () => {
  const a = sampleMap();
  const b = authorNodes(a.nodes, a.edges, [{ title: 'Synthesis', parentIds: [a.refs.root, a.refs.rubisco, a.refs.light] }], ids);
  const into = b.edges.filter((e) => e.target === b.ids[0]).map((e) => e.source).sort();
  assert(JSON.stringify(into) === JSON.stringify([a.refs.light, a.refs.rubisco].sort()), `wired from ${into}`);
});

test('a batch is all or nothing', () => {
  const a = sampleMap();
  throwsAuthoring(() => authorNodes(a.nodes, a.edges, [{ title: 'ok', parentIds: [a.refs.root] }, { title: 'bad', parentIds: ['nope'] }], ids), 'unknown parent');
  throwsAuthoring(() => authorNodes(a.nodes, a.edges, [{ title: '   ' }], ids), 'empty title');
  throwsAuthoring(() => authorNodes(a.nodes, a.edges, [], ids), 'empty batch');
  throwsAuthoring(() => authorNodes(a.nodes, a.edges, [{ ref: 'x', title: 'a' }, { ref: 'x', title: 'b' }], ids), 'duplicate ref');
  throwsAuthoring(() => authorNodes(a.nodes, a.edges, [{ title: 'early', parentIds: ['later'] }, { ref: 'later', title: 'b' }], ids), 'forward ref');
});

test('links: reference by default, flow refused when it closes a cycle, no doubles', () => {
  const a = sampleMap();
  const ref = linkNodes(a.nodes, a.edges, a.refs.light, a.refs.calvin);
  assert(ref.created && ref.edges.find((e) => e.id === ref.edgeId).data.isCrossLink, 'reference not dashed');
  const again = linkNodes(a.nodes, ref.edges, a.refs.light, a.refs.calvin);
  assert(!again.created && again.edges.length === ref.edges.length, 'identical edge doubled');
  const flow = linkNodes(a.nodes, a.edges, a.refs.light, a.refs.rubisco, 'flow');
  assert(flow.created && !flow.edges.find((e) => e.id === flow.edgeId).data?.isCrossLink, 'flow not solid');
  throwsAuthoring(() => linkNodes(a.nodes, a.edges, a.refs.rubisco, a.refs.root, 'flow'), 'cycle');
  throwsAuthoring(() => linkNodes(a.nodes, a.edges, a.refs.root, a.refs.root), 'self link');
  throwsAuthoring(() => linkNodes(a.nodes, a.edges, a.refs.root, 'nope'), 'unknown target');
});

test('edit: title and body change, the rest stays', () => {
  const a = sampleMap();
  const t1 = editMapNode(a.nodes, a.refs.calvin, { title: 'Calvin–Benson cycle' });
  const n1 = byId(t1, a.refs.calvin);
  assert(n1.data.question === 'Calvin–Benson cycle' && n1.data.response === 'Carbon fixation in the stroma.', 'title edit wrong');
  const t2 = editMapNode(t1, a.refs.calvin, { content: 'Three phases: fixation, reduction, regeneration.' });
  const n2 = byId(t2, a.refs.calvin);
  assert(n2.data.response === n2.data.responses[0] && n2.data.response.startsWith('Three phases'), 'body edit wrong');
  assert(byId(t2, a.refs.root) === byId(a.nodes, a.refs.root), 'another node was rewritten');
  throwsAuthoring(() => editMapNode(a.nodes, a.refs.calvin, { title: ' ' }), 'empty title');
  throwsAuthoring(() => editMapNode(a.nodes, a.refs.calvin, {}), 'empty patch');
  throwsAuthoring(() => editMapNode(a.nodes, 'nope', { title: 'x' }), 'unknown node');
});

test('outline: ids, titles, bodies, parents and link kinds', () => {
  const a = sampleMap();
  const l = linkNodes(a.nodes, a.edges, a.refs.light, a.refs.calvin);
  const o = mapOutline(a.nodes, l.edges);
  const rub = o.nodes.find((n) => n.id === a.refs.rubisco);
  assert(rub.title === 'RuBisCO' && rub.parentIds[0] === a.refs.calvin && rub.authored, 'rubisco outline wrong');
  const calvin = o.nodes.find((n) => n.id === a.refs.calvin);
  assert(calvin.parentIds.length === 1, 'a reference counted as a parent');
  assert(o.links.filter((k) => k.kind === 'reference').length === 1 && o.links.length === 5, 'link kinds wrong');
});

// a node the person made by dropping files on the canvas: no title, no body
const withFiles = (atts) => {
  const a = authorNodes([], [], [{ title: 'x' }]);
  const n = a.nodes[0];
  return [{ ...n, data: { ...n.data, question: '', response: '', responses: [''], authoredBy: undefined, attachments: atts } }];
};
const MD = Array.from({ length: 3000 }, (_, i) => `- linha ${i}: marketing é servir`).join('\n');
const FILES = [
  { id: 'md', name: 'isso-e-marketing.md', type: 'text/markdown', size: MD.length, content: MD },
  { id: 'pdf', name: 'livro.pdf', type: 'application/pdf', size: 9, content: '', contentInVault: true, extractedText: 'Capítulo 1' },
  { id: 'pdf2', name: 'scan.pdf', type: 'application/pdf', size: 9, content: 'QkFTRTY0', isExtracting: true },
  { id: 'img', name: 'foto.png', type: 'image/png', size: 9, content: 'iVBORw0K' },
  { id: 'html', name: 'pagina.html', type: 'text/html', size: 9, content: '<p>oi</p><script>x()</script>', extractedText: 'oi' },
];

test('outline: a node lists its attachments with readable length, never the payload', () => {
  const o = mapOutline(withFiles(FILES), []);
  const atts = o.nodes[0].attachments;
  assert(atts.length === 5, `listed ${atts?.length}`);
  const by = Object.fromEntries(atts.map((a) => [a.id, a]));
  assert(by.md.name === 'isso-e-marketing.md' && by.md.chars === MD.length && by.md.type === 'text/markdown', JSON.stringify(by.md));
  assert(by.pdf.chars === 'Capítulo 1'.length, 'vaulted pdf: extracted text not counted');
  assert(by.pdf2.chars === 0 && by.pdf2.extracting === true, 'pdf still extracting not flagged');
  assert(by.img.chars === 0 && by.html.chars === 2, 'image or html counted their raw payload');
  assert(!JSON.stringify(o).includes('marketing é servir'), 'document text inlined into the outline');
  assert(mapOutline(sampleMap().nodes, []).nodes.every((n) => !('attachments' in n)), 'nodes without files carry an attachments key');
});

test('read_attachment: pages through a long Markdown file, cut at line breaks, nothing lost', () => {
  const nodes = withFiles(FILES);
  const id = nodes[0].id;
  let offset = 0, text = '', pages = 0, page;
  do {
    page = readAttachment(nodes, id, 'md', offset, 10_000);
    assert(page.chars === MD.length && page.offset === offset, 'page header wrong');
    assert(page.nextOffset === undefined || page.text.endsWith('\n'), `page ${pages} cut mid-line`);
    text += page.text; offset = page.nextOffset ?? -1; pages++;
  } while (page.nextOffset !== undefined && pages < 50);
  assert(text === MD, `reassembled ${text.length} of ${MD.length}`);
  assert(pages > 1 && pages < 20, `pages: ${pages}`);
  const whole = readAttachment(nodes, id, 'md');
  assert(whole.text.length <= 20_000 && whole.nextOffset > 0, 'default page size not applied');
  assert(readAttachment(nodes, id, 'md', 0, 10_000_000).text.length <= 100_000, 'page cap not applied');
  assert(readAttachment(nodes, id, 'html').text === 'oi', 'html: raw source returned instead of the extracted text');
  assert(readAttachment(nodes, id, 'pdf').text === 'Capítulo 1', 'pdf: extracted text not returned');
});

test('read_attachment: refuses what cannot be read, saying why', () => {
  const nodes = withFiles(FILES);
  const id = nodes[0].id;
  throwsAuthoring(() => readAttachment(nodes, 'nope', 'md'), 'unknown node');
  throwsAuthoring(() => readAttachment(nodes, id, 'nope'), 'unknown attachment');
  throwsAuthoring(() => readAttachment(nodes, id, 'img'), 'image without a description');
  throwsAuthoring(() => readAttachment(nodes, id, 'md', MD.length + 1), 'offset past the end');
  throwsAuthoring(() => readAttachment(nodes, id, 'md', -1), 'negative offset');
  throwsAuthoring(() => readAttachment(nodes, id, 'md', 0, 0), 'zero limit');
  try { readAttachment(nodes, id, 'pdf2'); } catch (e) { assert(/still being extracted/.test(e.message), e.message); }
});

test('store: one call is one undo step; redo brings it back', () => {
  const s = makeStore();
  s.getState().pushHistory();
  const r1 = s.getState().addAuthoredNodes([{ ref: 'a', title: 'A' }, { title: 'B', parentIds: ['a'] }]);
  const r2 = s.getState().addAuthoredNodes([{ title: 'C', parentIds: [r1.refs.a] }]);
  s.getState().linkAuthoredNodes(r1.ids[1], r2.ids[0]);
  const full = s.getState().nodes.length;
  assert(full === 3 && s.getState().edges.length === 3, `state after adds: ${full} nodes, ${s.getState().edges.length} edges`);
  s.getState().undo();
  assert(s.getState().edges.length === 2, 'undo did not take back the link alone');
  s.getState().undo();
  assert(s.getState().nodes.length === 2, 'undo did not take back the second batch alone');
  s.getState().undo();
  assert(s.getState().nodes.length === 0, 'undo did not take back the first batch whole');
  s.getState().redo(); s.getState().redo(); s.getState().redo();
  assert(s.getState().nodes.length === 3 && s.getState().edges.length === 3, 'redo did not return');
  assert(s.getState().events.filter((e) => e.d?.authored).length === 4, 'events not logged');
});

test('store: a refused call changes nothing and records no step', () => {
  const s = makeStore();
  s.getState().pushHistory();
  s.getState().addAuthoredNodes([{ title: 'A' }]);
  const before = { nodes: s.getState().nodes, edges: s.getState().edges, h: s.getState().historyIndex };
  throwsAuthoring(() => s.getState().addAuthoredNodes([{ title: 'B', parentIds: ['nope'] }]), 'store bad parent');
  globalThis.__condensing = true;
  throwsAuthoring(() => s.getState().addAuthoredNodes([{ title: 'B' }]), 'store while condensing');
  globalThis.__condensing = false;
  const after = s.getState();
  assert(after.nodes === before.nodes && after.edges === before.edges && after.historyIndex === before.h, 'state or history changed');
});

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);

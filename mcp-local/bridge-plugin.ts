// The local MCP bridge, dev server side (npm run dev).
//
// A terminal LLM reaches the canvas through a stdio MCP server
// (mcp-local/server.mjs). That server has no access to the browser's
// IndexedDB, so it asks the open tab instead: it POSTs a command here, this
// plugin hands it to ONE tab over the WebSocket Vite already keeps open with
// the page (custom HMR events), and the tab's answer goes back as the HTTP
// response. The tab applies every change through the store
// (src/lib/mcp-bridge.ts), so layout and undo behave as for a person.
//
// No login: a random token is written, with the URL, to
// <thoughtdag home>/mcp-bridge.json (0600) when the dev server starts, and
// every request must carry it. The file is how the MCP server finds us; a
// web page cannot read it. The dev server itself answers on loopback and
// refuses foreign Host headers (Vite's own check), so a page that points its
// domain at 127.0.0.1 gets nowhere either.
//
// Dev only (apply: 'serve'): a production build has no bridge.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, rmSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin, ViteDevServer, WebSocketClient } from 'vite';

export const BRIDGE_PATH = '/__thoughtdag-mcp';
export const EV_HELLO = 'thoughtdag:mcp-hello';
export const EV_ACTIVE = 'thoughtdag:mcp-active';
export const EV_COMMAND = 'thoughtdag:mcp-command';
export const EV_RESULT = 'thoughtdag:mcp-result';

const MAX_BODY = 4 * 1024 * 1024;

export interface BridgeOptions {
  /** Where mcp-bridge.json goes; default $THOUGHTDAG_HOME or ~/.thoughtdag. */
  home?: string;
  /** How long a tab has to answer one command. */
  timeoutMs?: number;
}

interface TabResult { id: string; ok: boolean; result?: unknown; error?: string }

export function thoughtdagHome(): string {
  return process.env.THOUGHTDAG_HOME || join(homedir(), '.thoughtdag');
}

export function mcpBridge(opts: BridgeOptions = {}): Plugin {
  const home = opts.home ?? thoughtdagHome();
  const file = join(home, 'mcp-bridge.json');
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const token = randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(`Bearer ${token}`);
  /** each connected tab and when it was last the one in front */
  const tabs = new Map<WebSocketClient, number>();
  const pending = new Map<string, { resolve: (r: TabResult) => void; timer: NodeJS.Timeout }>();
  let seq = 0;

  const authorized = (req: IncomingMessage): boolean => {
    const got = Buffer.from(String(req.headers.authorization ?? ''));
    return got.length === tokenBuf.length && timingSafeEqual(got, tokenBuf);
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  };

  const readJson = (req: IncomingMessage) => new Promise<unknown>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('body is not JSON')); }
    });
    req.on('error', reject);
  });

  /** The tab most recently in front, among those still connected. */
  const pickTab = (server: ViteDevServer): WebSocketClient | null => {
    let best: WebSocketClient | null = null;
    let bestAt = -1;
    for (const [client, at] of tabs) {
      if (!server.ws.clients.has(client)) { tabs.delete(client); continue; }
      if (at > bestAt) { best = client; bestAt = at; }
    }
    return best;
  };

  const writeDiscovery = (url: string) => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    try { chmodSync(home, 0o700); } catch { /* not ours to tighten */ }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ url, token, pid: process.pid, startedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* best effort on Windows */ }
    renameSync(tmp, file);
  };

  return {
    name: 'thoughtdag-mcp-bridge',
    apply: 'serve',
    configureServer(server) {
      server.ws.on(EV_HELLO, (data: { visible?: boolean } | undefined, client) => {
        tabs.set(client, data?.visible ? Date.now() : 0);
      });
      server.ws.on(EV_ACTIVE, (_data, client) => { tabs.set(client, Date.now()); });
      server.ws.on(EV_RESULT, (data: TabResult | undefined) => {
        const p = data && pending.get(data.id);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(data.id);
        p.resolve(data);
      });

      server.httpServer?.once('listening', () => {
        const a = server.httpServer?.address() as AddressInfo | null;
        if (!a || typeof a !== 'object') return;
        const host = a.address === '::' || a.address === '0.0.0.0' ? 'localhost'
          : a.family === 'IPv6' ? `[${a.address}]` : a.address;
        writeDiscovery(`http://${host}:${a.port}`);
      });
      server.httpServer?.once('close', () => rmSync(file, { force: true }));

      server.middlewares.use(BRIDGE_PATH, (req, res) => {
        void (async () => {
          if (!authorized(req)) return send(res, 401, { ok: false, error: 'missing or wrong bridge token' });
          const route = (req.url ?? '/').split('?')[0];
          if (req.method === 'GET' && route === '/status') {
            pickTab(server); // drops tabs that went away
            return send(res, 200, { ok: true, tabs: tabs.size });
          }
          if (req.method !== 'POST' || route !== '/command') return send(res, 404, { ok: false, error: 'not found' });
          let body: { op?: unknown; args?: unknown };
          try { body = (await readJson(req)) as typeof body; } catch (e) { return send(res, 400, { ok: false, error: (e as Error).message }); }
          if (typeof body?.op !== 'string' || !body.op) return send(res, 400, { ok: false, error: 'op is required' });
          const tab = pickTab(server);
          if (!tab) return send(res, 503, { ok: false, error: 'no ThoughtDAG tab is open: open the app in the browser (npm run dev) and try again' });
          const id = `${Date.now().toString(36)}-${++seq}`;
          const result = await new Promise<TabResult | null>((resolve) => {
            const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
            pending.set(id, { resolve, timer });
            tab.send(EV_COMMAND, { id, op: body.op, args: body.args ?? {} });
          });
          if (!result) return send(res, 504, { ok: false, error: `the ThoughtDAG tab did not answer within ${Math.round(timeoutMs / 1000)} s` });
          return result.ok ? send(res, 200, { ok: true, result: result.result }) : send(res, 422, { ok: false, error: result.error ?? 'the tab refused the command' });
        })().catch((e) => send(res, 500, { ok: false, error: (e as Error).message }));
      });
    },
  };
}

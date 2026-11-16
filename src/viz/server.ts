import { createServer } from 'http';
import { exec } from 'child_process';
import { deleteMemory, updateMemory, readAllMemories, getVaultPath } from '../vault.js';
import { computeVizData } from './compute.js';
import { buildDashboardHtml } from './template.js';
import type { VizData } from './compute.js';
import { readMetrics, summarize } from '../metrics.js';
import { listEpisodes } from '../episodes.js';
import { readEvents } from '../provenance.js';
import { errorMessage } from '../error-message.js';

export interface State {
  data: VizData;
  vaultPath: string;
  threshold: number;
}

/**
 * Recompute the graph from disk and cache it on `state`.
 *
 * The vault is mutated by processes the dashboard knows nothing about — the MCP
 * server, `nexus prune`, Obsidian — so every read path reloads rather than
 * serving the snapshot taken at startup. Without this, a dashboard reload after
 * an external prune still lists the pruned memories, and deleting one of those
 * ghosts from the UI fails with a 404.
 */
export async function loadVizData(state: State): Promise<VizData> {
  const memories = await readAllMemories(state.vaultPath, { bypassCache: true });
  state.data = await computeVizData(memories, state.vaultPath, state.threshold);
  return state.data;
}

function readBody(req: import('http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function send(res: import('http').ServerResponse, status: number, body: string, type = 'application/json') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

export async function startVizServer(port: number, threshold: number): Promise<void> {
  const vaultPath = await getVaultPath();
  process.stderr.write('Loading vault…\n');
  const memories = await readAllMemories(vaultPath);
  process.stderr.write('Computing graph for ' + memories.length + ' memories…\n');
  const data = await computeVizData(memories, vaultPath, threshold);

  const state: State = { data, vaultPath, threshold };

  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);

  const server = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';

    // DNS-rebinding guard: reject requests from any origin other than localhost.
    const host = req.headers.host ?? '';
    if (!allowedHosts.has(host)) {
      return send(res, 403, JSON.stringify({ error: 'forbidden' }));
    }

    // ── Dashboard HTML ──────────────────────────────────────────────────────
    if (method === 'GET' && url === '/') {
      let data = state.data;
      try {
        data = await loadVizData(state);
      } catch {
        // A transient vault read failure should not blank the dashboard; serve
        // the last good graph instead. Refresh will pick up the real state.
      }
      return send(res, 200, buildDashboardHtml(data), 'text/html; charset=utf-8');
    }

    // ── Fresh data (re-scans vault + LanceDB) ───────────────────────────────
    if (method === 'GET' && url === '/api/data') {
      try {
        return send(res, 200, JSON.stringify(await loadVizData(state)));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    // ── Edit a memory ───────────────────────────────────────────────────────
    if (method === 'PATCH' && url.startsWith('/api/memories/')) {
      const id = decodeURIComponent(url.slice('/api/memories/'.length));
      try {
        const body = await readBody(req);
        const patch = JSON.parse(body || '{}');
        const clean: { content?: string; tags?: string[]; weight?: number; confidence?: number } = {};
        if (typeof patch.content === 'string') clean.content = patch.content;
        if (Array.isArray(patch.tags)) clean.tags = patch.tags.map((t: unknown) => String(t)).filter(Boolean);
        if (typeof patch.weight === 'number' && patch.weight >= 0 && patch.weight <= 1) clean.weight = patch.weight;
        if (typeof patch.confidence === 'number' && patch.confidence >= 0 && patch.confidence <= 1) clean.confidence = patch.confidence;

        const updated = await updateMemory(id, clean);
        if (!updated) return send(res, 404, JSON.stringify({ ok: false }));
        // Whether the graph must reflow: content/tag edits change the embedding.
        const embeddingChanged = clean.content !== undefined || clean.tags !== undefined;
        return send(res, 200, JSON.stringify({ ok: true, embeddingChanged }));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    // ── Delete a memory ─────────────────────────────────────────────────────
    if (method === 'DELETE' && url.startsWith('/api/memories/')) {
      const id = decodeURIComponent(url.slice('/api/memories/'.length));
      try {
        // No hand-patching of `state.data` here. Partially updating the cached
        // graph left `metrics.topAccessed`/`lowestRanked` pointing at deleted
        // memories, so the sidebar rendered ghost rows whose delete then 404'd.
        // Both read paths reload from disk, which cannot drift.
        const ok = await deleteMemory(id);
        return send(res, ok ? 200 : 404, JSON.stringify({ ok }));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    // ── Injection metrics ────────────────────────────────────────────────────
    if (method === 'GET' && url === '/api/metrics') {
      try {
        const records = await readMetrics();
        const summary = records.length > 0 ? summarize(records) : null;
        return send(res, 200, JSON.stringify({ summary, records }));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    // ── Episodes ─────────────────────────────────────────────────────────────
    if (method === 'GET' && url === '/api/episodes') {
      try {
        const episodes = await listEpisodes();
        // Sort newest-first. `created` may be a Date object (unquoted YAML timestamp
        // parsed by gray-matter); coerce through Date to get a comparable ISO string.
        episodes.sort((a, b) => {
          const ta = a.created ? new Date(a.created as unknown as string).toISOString() : '';
          const tb = b.created ? new Date(b.created as unknown as string).toISOString() : '';
          return tb.localeCompare(ta);
        });
        return send(res, 200, JSON.stringify(episodes));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    // ── Provenance timeline for a memory ─────────────────────────────────────
    if (method === 'GET' && url.startsWith('/api/provenance/')) {
      const id = decodeURIComponent(url.slice('/api/provenance/'.length));
      try {
        const events = await readEvents(vaultPath, { memoryId: id });
        return send(res, 200, JSON.stringify(events));
      } catch (e) {
        return send(res, 500, JSON.stringify({ error: errorMessage(e) }));
      }
    }

    send(res, 404, JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });

  const url = 'http://localhost:' + port;
  process.stdout.write('\n  Nexus Visualizer  →  ' + url + '\n\n  Press Ctrl+C to stop\n\n');

  // Open browser (macOS / Linux / Windows)
  const openCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  exec(openCmd + ' ' + url);

  process.on('SIGINT', () => {
    process.stdout.write('\nShutting down.\n');
    server.close(() => process.exit(0));
  });

  // Hold the process open
  await new Promise<never>(() => {});
}

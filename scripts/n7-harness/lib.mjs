// Shared helpers: CLI runner, MCP client, stub model server, transcripts, vault readers, N7 probes.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import matter from 'gray-matter';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..', '..');
export const CLI = join(ROOT, 'dist', 'index.js');
export const DIST = join(ROOT, 'dist');

export function buildRevision() {
  try {
    const info = JSON.parse(readFileSync(join(DIST, 'build-info.json'), 'utf8'));
    return `${info.revision}${info.dirty ? '+dirty' : ''}`;
  } catch {
    return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// N7 capability probes. They look at dist, so the same harness works before and after N7 merges.
// Anything that executes dist code runs in a child process under a throwaway HOME, never in this
// process, so a library call can never touch the real home directory or vault.
// ---------------------------------------------------------------------------
const exportCache = new Map();

/** Export names of dist/<name>.js, or null when the module does not exist (or fails to load). */
export function probeExports(name) {
  if (exportCache.has(name)) return exportCache.get(name);
  let names = null;
  const file = join(DIST, `${name}.js`);
  if (existsSync(file)) {
    const home = mkdtempSync(join(tmpdir(), 'nexus-n7-probe-'));
    const res = spawnSync('node', ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(file).href)}).then((m) => console.log(JSON.stringify(Object.keys(m))))`], {
      env: { PATH: process.env.PATH, HOME: home, NEXUS_VAULT_PATH: join(home, 'vault') }, encoding: 'utf8', timeout: 30000,
    });
    rmSync(home, { recursive: true, force: true });
    try { names = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { names = null; }
  }
  exportCache.set(name, names);
  return names;
}

/** First dist module among `modules` that exports `fnName`, or null. */
export function findFn(modules, fnName) {
  for (const m of modules) if (probeExports(m)?.includes(fnName)) return { module: m, fn: fnName };
  return null;
}

/** True when any built non-test source mentions the pattern (name agnostic feature detection). */
export function distMentions(pattern) {
  for (const name of readdirSync(DIST)) {
    if (!name.endsWith('.js') || name.endsWith('.test.js')) continue;
    if (pattern.test(readFileSync(join(DIST, name), 'utf8'))) return true;
  }
  return false;
}

export const LIB_HOMES = { resolveConflict: ['conflict'], rollbackLifecycleOp: ['tombstones', 'lifecycle', 'provenance'] };

/** Which N7 surfaces the current build has. Printed with every run. */
export function capabilities() {
  return {
    lifecycleModule: Boolean(probeExports('lifecycle')),
    tombstonesModule: Boolean(probeExports('tombstones')),
    resolveConflict: Boolean(findFn(LIB_HOMES.resolveConflict, 'resolveConflict')),
    rollbackLifecycleOp: Boolean(findFn(LIB_HOMES.rollbackLifecycleOp, 'rollbackLifecycleOp')),
    corroboration: distMentions(/corroborat/i),
    retractAction: distMentions(/['"]retract['"]/),
  };
}

/**
 * Call a dist function in a child process under the scenario's HOME and vault. `args` is JSON. A value
 * of the form { $memory: <file>, id } is replaced by the parsed Memory object for that vault file.
 * Returns { ok, value } or { ok: false, error }.
 */
export function callLib(env, found, args) {
  const script = `
    const { readFileSync } = await import('node:fs');
    const lib = await import(${JSON.stringify(pathToFileURL(join(DIST, `${found.module}.js`)).href)});
    const vault = await import(${JSON.stringify(pathToFileURL(join(DIST, 'vault.js')).href)});
    const revive = (v) => {
      if (Array.isArray(v)) return v.map(revive);
      if (v && typeof v === 'object') {
        if (typeof v.$memory === 'string') return vault.parseMemoryFile(v.$memory, readFileSync(v.$memory, 'utf8'), v.id);
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]));
      }
      return v;
    };
    try {
      const out = await lib[${JSON.stringify(found.fn)}](...revive(JSON.parse(process.argv[1])));
      console.log('@@' + JSON.stringify({ ok: true, value: out ?? null }));
    } catch (e) {
      console.log('@@' + JSON.stringify({ ok: false, error: String(e && e.message || e) }));
    }`;
  const res = spawnSync('node', ['--input-type=module', '-e', script, JSON.stringify(args)], { env, encoding: 'utf8', timeout: 60000 });
  const line = (res.stdout ?? '').split('\n').reverse().find((l) => l.startsWith('@@'));
  if (!line) return { ok: false, error: `no result (exit ${res.status}): ${(res.stderr ?? '').slice(0, 300)}` };
  return JSON.parse(line.slice(2));
}

/** Tolerant reading of a resolveConflict result: winner id (or null) and whether it was left contested. */
export function interpretResolution(value, a, b) {
  const text = JSON.stringify(value ?? {}).toLowerCase();
  const idOf = (x) => (x && typeof x === 'object' ? x.id : x);
  const cand = value?.winner ?? value?.winnerId ?? value?.winner_id ?? value?.keep ?? null;
  const winner = [a, b].find((m) => m.id === idOf(cand))?.id ?? null;
  const contested = value?.contested === true || /"(action|outcome|resolution|verdict|status|result)":"contested"/.test(text);
  return { winner, contested };
}

// ---------------------------------------------------------------------------
// Stub model: a local HTTP server that speaks just enough of the Anthropic Messages API.
// Loopback only. The CLI reaches it through ANTHROPIC_BASE_URL. No outbound traffic.
// ---------------------------------------------------------------------------
export async function startModel() {
  const state = { handler: () => ({ actions: [], episode: null }), requests: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* ignore */ }
      const prompt = (parsed.messages ?? []).map((m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((b) => b.text ?? '').join('\n'))).join('\n');
      state.requests.push({ url: req.url, prompt });
      let out;
      try { out = state.handler(prompt, state.requests.length); } catch (e) { out = { error: String(e) }; }
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'msg_stub', type: 'message', role: 'assistant', model: parsed.model ?? 'stub',
        content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    /** Set what the stub model answers. `fn(prompt, callNumber)` returns an object or string. */
    respond(fn) { state.handler = typeof fn === 'function' ? fn : () => fn; },
    close: () => new Promise((ok) => server.close(ok)),
  };
}

/** Clean environment: throwaway HOME, deterministic embeddings, stub model on loopback. */
export function baseEnv(home, vault, modelUrl) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    NEXUS_VAULT_PATH: vault,
    NEXUS_SESSION_DIR: join(home, 'sessions'),
    NEXUS_CLAUDE_SETTINGS_PATH: join(home, '.claude', 'settings.json'),
    NODE_OPTIONS: `--import ${pathToFileURL(join(HERE, 'register.mjs')).href}`,
    ANTHROPIC_API_KEY: 'stub-key-not-real',
    ANTHROPIC_BASE_URL: modelUrl,
    NO_COLOR: '1',
  };
}

export function run(args, { env, input, cwd, timeoutMs = 60000 }) {
  return new Promise((resolveRun) => {
    const child = spawn('node', [CLI, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

/** MCP client over stdio against the built server. */
export async function openMcp(env, cwd, name = 'n7-harness') {
  const transport = new StdioClientTransport({ command: 'node', args: [CLI, '--mcp'], env, cwd, stderr: 'pipe' });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name, version: '0.0.0' });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  return {
    tools,
    hasTool: (n) => tools.some((t) => t.name === n),
    async call(toolName, args = {}) {
      const res = await client.callTool({ name: toolName, arguments: args });
      const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
      return { text, isError: Boolean(res.isError) };
    },
    close: () => client.close(),
  };
}

// ---------------------------------------------------------------------------
// Transcripts and extraction
// ---------------------------------------------------------------------------
/** turns: [{ role, text, uuid }]. Writes Claude Code style JSONL. */
export function writeTranscript(path, turns) {
  mkdirSync(dirname(path), { recursive: true });
  const lines = turns.map((t) => JSON.stringify({
    type: t.role, uuid: t.uuid, timestamp: t.timestamp ?? '2026-01-05T10:00:00.000Z',
    message: { role: t.role, content: t.text },
  }));
  writeFileSync(path, `${lines.join('\n')}\n`);
}

/** One draft in the shape the extraction validator accepts. */
export function draft(over) {
  return {
    type: 'context', confidence: 0.9, tags: [], sensitivity: 'normal', injection_policy: 'automatic',
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Vault readers (frontmatter via gray-matter, no dependence on dist)
// ---------------------------------------------------------------------------
export function readVault(vault) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        if (!name.startsWith('_') && !name.startsWith('.')) walk(p);
      } else if (name.endsWith('.md')) {
        const parsed = matter(readFileSync(p, 'utf8'));
        out.push({ ...parsed.data, id: String(parsed.data.id ?? name), body: parsed.content.trim(), file: p, rel: relative(vault, p) });
      }
    }
  };
  walk(vault);
  return out;
}

export const findByText = (vault, text) => readVault(vault).filter((m) => m.body.includes(text));
export const findById = (vault, id) => readVault(vault).find((m) => m.id === id);

/** Memory ids in order of appearance in `search` or `context` output, restricted to known ids. */
export function idsInOrder(text, ids) {
  return ids
    .map((id) => [text.indexOf(id), id])
    .filter(([at]) => at >= 0)
    .sort((a, b) => a[0] - b[0])
    .map(([, id]) => id);
}

/** Events for one memory from the provenance journal. */
export function readEvents(vault) {
  const file = join(vault, '_provenance', 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Non-Markdown files for leak scans, skipping the index and models. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { if (name !== '_lancedb' && name !== 'models') walk(p); }
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

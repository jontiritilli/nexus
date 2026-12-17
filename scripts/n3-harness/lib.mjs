// Shared helpers: process runner, fake provider server, tree hashing, output parsing.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MEMORIES } from './fixtures.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = join(ROOT, 'dist', 'index.js');
export const SELECTOR_BUILT = existsSync(join(ROOT, 'dist', 'context-selector.js'));

const { estimateTokens } = await import(pathToFileURL(join(ROOT, 'dist', 'context.js')).href);
export { estimateTokens };

export function buildRevision() {
  try {
    const rev = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'src'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return dirty ? `${rev}+dirty` : rev;
  } catch {
    return 'unknown';
  }
}

/** Clean environment: throwaway HOME, no inherited credentials or Nexus settings. */
export function baseEnv(home, vault, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    NEXUS_VAULT_PATH: vault,
    NEXUS_CLAUDE_SETTINGS_PATH: join(home, '.claude', 'settings.json'),
    NO_COLOR: '1',
    ...extra,
  };
}

export function run(args, { env, input, cwd, timeoutMs = 30000 }) {
  return new Promise((resolveRun) => {
    const started = process.hrtime.bigint();
    const child = spawn('node', [CLI, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    });
    child.stdin.end(input ?? '');
  });
}

const byRef = new Map(MEMORIES.map((m) => [m.ref, m.id]));

/** Parse a hook run: envelope, injected text, ids found by their opaque refs. */
export function parseHook(result) {
  const out = {
    empty: !result.stdout.trim(), envelopeOk: false, text: '', ids: [], idCounts: {},
    bytes: Buffer.byteLength(result.stdout), tokens: 0,
  };
  if (out.empty) return out;
  try {
    const env = JSON.parse(result.stdout);
    const h = env.hookSpecificOutput;
    out.envelopeOk = h?.hookEventName === 'UserPromptSubmit' && typeof h.additionalContext === 'string';
    out.text = h?.additionalContext ?? '';
  } catch {
    out.text = result.stdout;
  }
  for (const [, ref] of out.text.matchAll(/\((zq\d+x)\)/g)) {
    const id = byRef.get(ref);
    if (!id) continue;
    out.idCounts[id] = (out.idCounts[id] ?? 0) + 1;
  }
  out.ids = Object.keys(out.idCounts);
  out.tokens = estimateTokens(out.text);
  return out;
}

/** Ids a plain `inspect-injection` run marks as included (lines starting with a check mark). */
export function parseInspectIncluded(stdout) {
  return [...stdout.matchAll(/^\s*✓\s+(\S+)\s+\[score/gm)].map((m) => m[1]);
}

/** Hash every file under a directory (path and content). */
export function hashTree(dir) {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (!relative(dir, p).includes('_lancedb')) h.update(relative(dir, p)).update('\0').update(readFileSync(p)).update('\0');
    }
  };
  walk(dir);
  return h.digest('hex').slice(0, 16);
}

export function disclosed(text, sensitive) {
  return sensitive.filter((s) => text.includes(s));
}

/**
 * Tiny Anthropic-compatible server. `script` is set per call:
 *   { kind: 'picks', picks }  200 with a text block holding {"picks": [...]}
 *   { kind: 'raw', text }     200 with that text (malformed output)
 *   { kind: 'status', code }  error status
 *   { kind: 'hang' }          never answers (client must time out)
 */
export async function startFakeProvider() {
  const state = { script: { kind: 'picks', picks: [] }, requests: [], sockets: new Set() };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.requests.push({ url: req.url, method: req.method, body });
      const s = state.script;
      if (s.kind === 'hang') return;
      if (s.kind === 'status') {
        res.writeHead(s.code, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'scripted failure' } }));
      }
      const text = s.kind === 'raw' ? s.text : JSON.stringify({ picks: s.picks });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: 'test-model',
        content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 20 },
      }));
    });
  });
  server.on('connection', (s) => {
    state.sockets.add(s);
    s.on('close', () => state.sockets.delete(s));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => {
    for (const s of state.sockets) s.destroy();
    return new Promise((r) => server.close(r));
  };
  return state;
}

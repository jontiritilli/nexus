// Shared helpers: process runner, hook output parsing, state file inspection.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MEMORIES } from './fixtures.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = join(ROOT, 'dist', 'index.js');
export const UPDATED = ' (updated; replaces earlier text)';
export const UPGRADED = ' (full text; replaces earlier summary)';

const { estimateTokens } = await import(pathToFileURL(join(ROOT, 'dist', 'context.js')).href);
export { estimateTokens };

export function buildRevision() {
  try {
    const info = JSON.parse(readFileSync(join(ROOT, 'dist', 'build-info.json'), 'utf8'));
    return `${info.revision}${info.dirty ? '+dirty' : ''}`;
  } catch {
    return 'unknown';
  }
}

/** Clean environment: throwaway HOME and session dir, no credentials, selector off, keyword only. */
export function baseEnv(home, vault) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    NEXUS_VAULT_PATH: vault,
    NEXUS_SESSION_DIR: join(home, 'sessions'),
    NEXUS_CLAUDE_SETTINGS_PATH: join(home, '.claude', 'settings.json'),
    NO_COLOR: '1',
  };
}

export function run(args, { env, input, cwd, timeoutMs = 30000 }) {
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

const byRef = new Map(MEMORIES.map((m) => [m.ref, m]));

/**
 * Parse one hook run. Delivered records are found by their refs; the form comes from whether the
 * entry carries the body-only tail phrase, the marker from the text after the ref. Never reads state.
 */
export function parseHook(result) {
  const out = { empty: !result.stdout.trim(), envelopeOk: false, text: '', delivered: [], bytes: Buffer.byteLength(result.stdout), tokens: 0 };
  if (out.empty) return out;
  try {
    const h = JSON.parse(result.stdout).hookSpecificOutput;
    out.envelopeOk = h?.hookEventName === 'UserPromptSubmit' && typeof h.additionalContext === 'string';
    out.text = h?.additionalContext ?? '';
  } catch {
    out.text = result.stdout;
  }
  for (const line of out.text.split('\n')) {
    for (const [, ref] of line.matchAll(/\((zq\d+x)\)/g)) {
      const d = byRef.get(ref);
      if (!d) continue;
      const marker = line.includes(UPDATED) ? 'updated' : line.includes(UPGRADED) ? 'upgraded' : null;
      out.delivered.push({ id: d.id, form: line.includes(d.tail) ? 'full' : 'summary', marker, line: line.trim() });
    }
  }
  out.tokens = estimateTokens(out.text);
  return out;
}

export const idsOf = (turn) => turn.delivered.map((x) => x.id);
export const entry = (turn, id) => turn.delivered.find((x) => x.id === id);
export const count = (turn, id) => turn.delivered.filter((x) => x.id === id).length;

/** Compact, comparable view of a turn for reports. */
export function summarizeTurn(label, turn, extra = {}) {
  return {
    label, ...extra,
    bytes: turn.bytes, tokens: turn.tokens,
    delivered: turn.delivered.map(({ id, form, marker }) => ({ id, form, marker })),
  };
}

export function disclosed(text, sensitive) {
  return sensitive.filter((s) => text.includes(s));
}

/** Every known memory id found anywhere in a parsed JSON value (keys or string values). Shape agnostic. */
export function idsInState(value) {
  const known = new Set(MEMORIES.map((m) => m.id));
  const found = new Set();
  const walk = (v) => {
    if (typeof v === 'string') { if (known.has(v)) found.add(v); }
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (known.has(k)) found.add(k); walk(x); }
  };
  walk(value);
  return [...found];
}

/** Files under a directory, relative. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** Non-Markdown files outside the vault index, for leak scans. */
export function logFiles(home) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { if (name !== '_lancedb' && name !== 'vault' && name !== 'models') walk(p); }
      else if (!name.endsWith('.md')) out.push(p);
    }
  };
  if (existsSync(home)) walk(home);
  return out;
}

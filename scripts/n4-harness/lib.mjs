// Shared helpers: CLI runner, MCP stdio client, tree hashing, feature detection, migration commands.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MEMORIES, SENSITIVE } from './fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..', '..');
export const CLI = join(ROOT, 'dist', 'index.js');
export const MIGRATION_TYPE = 'policy-migration';
export const MIGRATION_PROVENANCE = 'backfill:N4';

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

/** True when the built code already has the N4 schema contract (WP-A). */
export function policyRetired() {
  try {
    return readFileSync(join(ROOT, 'dist', 'memory-schema.js'), 'utf8').includes('normalizeInjectionPolicy');
  } catch {
    return false;
  }
}

/** True when the built code knows the policy-migration audit action (WP-B). */
export function migrationBuilt() {
  try {
    return readFileSync(join(ROOT, 'dist', 'audit-plan.js'), 'utf8').includes(MIGRATION_TYPE);
  } catch {
    return false;
  }
}

/** Clean environment: throwaway HOME, deterministic embeddings, no credentials, no network use. */
export function baseEnv(home, vault) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    NEXUS_VAULT_PATH: vault,
    NEXUS_CLAUDE_SETTINGS_PATH: join(home, '.claude', 'settings.json'),
    NODE_OPTIONS: `--import ${pathToFileURL(join(HERE, 'register.mjs')).href}`,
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
export async function openMcp(env, cwd) {
  const transport = new StdioClientTransport({ command: 'node', args: [CLI, '--mcp'], env, cwd, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (c) => (stderr += c));
  const client = new Client({ name: 'n4-harness', version: '0.0.0' });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  return {
    tools,
    tool: (name) => tools.find((t) => t.name === name),
    stderr: () => stderr,
    /** Returns the response text with size metrics. */
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
      return { text, isError: Boolean(res.isError), bytes: Buffer.byteLength(text), tokens: estimateTokens(text) };
    },
    close: () => client.close(),
  };
}

const KNOWN_IDS = MEMORIES.map((m) => m.id);

/** Fixture ids mentioned in a response, in order of first appearance. Format independent. */
export function idsIn(text, extra = []) {
  const found = [];
  for (const id of [...KNOWN_IDS, ...extra]) {
    const at = text.search(new RegExp(`(^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}($|[^A-Za-z0-9_-])`));
    if (at >= 0) found.push([at, id]);
  }
  return found.sort((a, b) => a[0] - b[0]).map((f) => f[1]);
}

export function disclosed(text, sensitive = SENSITIVE) {
  return sensitive.filter((s) => text.includes(s));
}

/** Hash files under a directory. `only` filters relative paths. Excludes the rebuildable index. */
export function hashTree(dir, only = () => true) {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const rel = relative(dir, p);
      if (statSync(p).isDirectory()) {
        if (name !== '_lancedb') walk(p);
      } else if (only(rel)) h.update(rel).update('\0').update(readFileSync(p)).update('\0');
    }
  };
  walk(dir);
  return h.digest('hex').slice(0, 16);
}

/** Memory Markdown files only, ignoring volatile access counters. */
export function hashMemories(vault) {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) {
        if (!name.startsWith('_') && !name.startsWith('.')) walk(p);
      } else if (name.endsWith('.md')) {
        const text = readFileSync(p, 'utf8').replace(/^(last_accessed|access_count|weight|last_decayed):.*$/gm, '');
        h.update(relative(vault, p)).update('\0').update(text).update('\0');
      }
    }
  };
  walk(vault);
  return h.digest('hex').slice(0, 16);
}

/** Current injection_policy line of a memory file. */
export function filePolicy(vault, d, subdirOf) {
  const text = readFileSync(subdirOf(vault, d), 'utf8');
  return text.match(/^injection_policy:\s*(\S+)/m)?.[1];
}

/** Files that should never carry body text: logs, jsonl, metrics. Skips Markdown, index and audit snapshots. */
export function logFiles(home) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(home, p);
      if (statSync(p).isDirectory()) {
        if (name !== '_lancedb' && name !== 'models') walk(p);
      } else if (!name.endsWith('.md') && !/snapshot/i.test(rel) && !/_migrations[\\/](plans|snapshots)/.test(rel)) {
        out.push(p);
      }
    }
  };
  if (existsSync(home)) walk(home);
  return out;
}

// ---------------------------------------------------------------------------
// Migration commands, kept in one block: `audit policy-migration` (preview),
// `audit review --approve-type`, `audit apply`, `audit rollback <report>`.
// ---------------------------------------------------------------------------
export const migration = {
  /** Preview: write a plan and print counts. Changes no memory files. */
  async preview(ctx) {
    const planPath = join(ctx.home, 'n4-plan.json');
    // The command writes no plan when there is nothing to migrate, so clear any earlier one.
    rmSync(planPath, { force: true });
    const res = await run(['audit', 'policy-migration', '-o', planPath], { env: ctx.env, cwd: ctx.home });
    const plan = existsSync(planPath) ? JSON.parse(readFileSync(planPath, 'utf8')) : { actions: [] };
    const actions = plan.actions.filter((a) => a.action_type === MIGRATION_TYPE);
    return { res, planPath, actions, actionIds: actions.map((a) => a.action_id) };
  },
  /** Approve the migration actions and apply. Returns the apply report path when printed. */
  async approveAndApply(ctx, planPath, actionIds) {
    if (actionIds.length) {
      await run(['audit', 'review', planPath, '--approve-type', MIGRATION_TYPE], { env: ctx.env, cwd: ctx.home });
    }
    const res = await run(['audit', 'apply', planPath], { env: ctx.env, cwd: ctx.home });
    const reportPath = res.stdout.match(/^Report:\s+(.+)$/m)?.[1]?.trim();
    return { res, reportPath };
  },
  async rollback(ctx, reportPath) {
    return run(['audit', 'rollback', reportPath], { env: ctx.env, cwd: ctx.home });
  },
};

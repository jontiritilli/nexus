import { execFile } from 'child_process';
import { readFileSync } from 'fs';
import { readFile, writeFile, mkdir, unlink, rename } from 'fs/promises';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { promisify } from 'util';

export const AUTH_PATH = join(homedir(), '.nexus', 'auth.json');
export const CLAUDE_SETTINGS_PATH = join(homedir(), '.claude', 'settings.json');
const KEY_HELPER_TIMEOUT_MS = 10_000;
const execFileAsync = promisify(execFile);

export type AuthKind = 'apiKey' | 'authToken' | 'none';
export type AuthSource =
  | 'ANTHROPIC_API_KEY'
  | 'ANTHROPIC_AUTH_TOKEN'
  | 'Claude Code apiKeyHelper'
  | 'stored token'
  | 'none';

export interface ResolvedAuth {
  kind: AuthKind;
  /** Absent when kind is 'none'. Never log this — use maskToken(). */
  value?: string;
  source: AuthSource;
  /**
   * API endpoint to call instead of the SDK default. Set when the credential
   * belongs to a gateway Claude Code is configured for (for example Cortex).
   */
  baseURL?: string;
  /**
   * Set when a credential source exists but could not be read (bad permissions,
   * corrupt file). Without this, an unreadable token file is indistinguishable
   * from never having logged in, and the user is told to run `auth login` when
   * the real problem is on disk.
   */
  warning?: string;
}

export interface AuthOptions {
  /** Override the token file location. Used by tests. */
  authPath?: string;
  /** Override the Claude Code settings location. Used by tests. */
  claudeSettingsPath?: string;
}

interface ClaudeCodeSettings {
  apiKeyHelper?: string;
  env?: Record<string, unknown>;
}

function readClaudeSettings(
  path = process.env.NEXUS_CLAUDE_SETTINGS_PATH || CLAUDE_SETTINGS_PATH,
): ClaudeCodeSettings {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed as ClaudeCodeSettings : {};
  } catch {
    return {};
  }
}

/**
 * An environment value as Claude Code would see it: the process environment
 * (hooks inherit Claude Code's), falling back to the `env` block of its user
 * settings so plain terminal runs resolve the same gateway and models.
 */
export function claudeCodeEnv(name: string, opts: AuthOptions = {}): string | undefined {
  const fromProcess = process.env[name]?.trim();
  if (fromProcess) return fromProcess;
  const value = readClaudeSettings(opts.claudeSettingsPath).env?.[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function runKeyHelper(command: string): Promise<{ token?: string; warning?: string }> {
  try {
    // Claude Code runs apiKeyHelper through a shell, so it may carry arguments.
    const { stdout } = await execFileAsync('/bin/sh', ['-c', command], {
      timeout: KEY_HELPER_TIMEOUT_MS,
      encoding: 'utf-8',
    });
    const token = stdout.trim();
    return token ? { token } : { warning: 'Claude Code apiKeyHelper printed no credential.' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'error';
    return { warning: `Claude Code apiKeyHelper failed (${code}).` };
  }
}

/**
 * Resolve credentials, first match wins:
 *   1. ANTHROPIC_API_KEY    → apiKey    (x-api-key)
 *   2. ANTHROPIC_AUTH_TOKEN → authToken (Authorization: Bearer)
 *   3. Claude Code apiKeyHelper → authToken, sent to Claude Code's
 *      ANTHROPIC_BASE_URL when one is configured (e.g. a Cortex gateway)
 *   4. stored token         → authToken
 *
 * An explicitly exported API key wins so that the account the user chose to
 * configure is the one billed, even when a subscription token is also stored.
 */
export async function resolveAuth(opts: AuthOptions = {}): Promise<ResolvedAuth> {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (apiKey) {
    return { kind: 'apiKey', value: apiKey, source: 'ANTHROPIC_API_KEY' };
  }

  const envToken = process.env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (envToken) {
    return { kind: 'authToken', value: envToken, source: 'ANTHROPIC_AUTH_TOKEN' };
  }

  // Hooks run unattended, so reuse the credential Claude Code itself uses
  // rather than requiring a separate key. Gateways such as Snowflake Cortex
  // accept the helper's token only as a bearer token.
  const helper = readClaudeSettings(opts.claudeSettingsPath).apiKeyHelper?.trim();
  let helperWarning: string | undefined;
  if (helper) {
    const result = await runKeyHelper(helper);
    if (result.token) {
      const baseURL = claudeCodeEnv('ANTHROPIC_BASE_URL', opts);
      return {
        kind: 'authToken',
        value: result.token,
        source: 'Claude Code apiKeyHelper',
        ...(baseURL ? { baseURL } : {}),
      };
    }
    helperWarning = result.warning;
  }

  const stored = await readStoredToken(opts.authPath ?? AUTH_PATH);
  if (stored.token) {
    return { kind: 'authToken', value: stored.token, source: 'stored token' };
  }

  return { kind: 'none', source: 'none', warning: stored.warning ?? helperWarning };
}

async function readStoredToken(
  authPath: string,
): Promise<{ token?: string; warning?: string }> {
  let raw: string;
  try {
    raw = await readFile(authPath, 'utf-8');
  } catch (err) {
    // Not-yet-configured is the normal case and not worth a warning; anything
    // else means the file is there but unusable, which the user must be told.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    return { warning: `${authPath} could not be read (${code ?? 'unknown error'}).` };
  }

  try {
    const token = JSON.parse(raw)?.token;
    if (typeof token === 'string' && token.trim()) return { token: token.trim() };
    return { warning: `${authPath} has no "token" field.` };
  } catch {
    return { warning: `${authPath} is not valid JSON.` };
  }
}

/**
 * Store a token at 0600, atomically.
 *
 * Written to a temp file and renamed: rename(2) is atomic, so a concurrent
 * reader (e.g. a backgrounded Stop-hook extraction) sees either the old token
 * or the new one, never a missing or half-written file. Creating the temp file
 * fresh is also what guarantees the 0600 mode — writeFile only applies `mode`
 * on create, so overwriting an existing 0644 file in place would keep 0644.
 */
export async function saveToken(token: string, opts: AuthOptions = {}): Promise<void> {
  const authPath = opts.authPath ?? AUTH_PATH;
  const tmpPath = `${authPath}.tmp`;
  await mkdir(dirname(authPath), { recursive: true });
  await unlink(tmpPath).catch(() => {});
  await writeFile(tmpPath, JSON.stringify({ token: token.trim() }, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
  await rename(tmpPath, authPath);
}

/**
 * Delete the stored token.
 *
 * Returns false only when there was nothing to delete. Any other failure throws
 * — reporting "nothing to remove" when the file is undeletable would tell the
 * user their credential is gone while it keeps authenticating every extraction.
 */
export async function clearToken(opts: AuthOptions = {}): Promise<boolean> {
  const authPath = opts.authPath ?? AUTH_PATH;
  try {
    await unlink(authPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error(
      `Could not delete ${authPath}: ${(err as NodeJS.ErrnoException).code}. ` +
        'The stored token is still active — remove the file manually.',
    );
  }
}

export type TokenCheck = { ok: true; token: string } | { ok: false; reason: string };

/**
 * Smallest credential body we treat as plausible. Real tokens are far longer
 * (~95 chars after the prefix); this only has to be high enough that a
 * truncated value cannot pass as whole.
 */
const MIN_BODY_LENGTH = 20;

/**
 * Validate a pasted, scraped, or flag-supplied token before it is stored.
 *
 * The failure this exists to prevent: a token that is charset-clean and
 * correctly prefixed but *not the whole secret* — a doubled paste, or a value
 * truncated by terminal decoration in scraped output. Both are accepted by a
 * naive `startsWith` check, stored, and then rejected by the API as an opaque
 * `401 OAuth access token is invalid` long after the cause is visible.
 */
export function validateToken(raw: string): TokenCheck {
  const token = raw.trim();

  if (!token) return { ok: false, reason: 'No token given.' };

  const stray = [...new Set(token.match(/[^A-Za-z0-9_-]/g) ?? [])];
  if (stray.length) {
    return {
      ok: false,
      reason: `Token contains unexpected characters (${stray.map((c) => JSON.stringify(c)).join(', ')}) — it may have been copied with surrounding text.`,
    };
  }

  const prefixes = token.match(/sk-ant-/g)?.length ?? 0;
  if (prefixes > 1) {
    const half = token.slice(0, token.length / 2);
    return {
      ok: false,
      reason:
        token.length % 2 === 0 && half === token.slice(token.length / 2)
          ? 'Token appears to have been pasted twice. Paste it once.'
          : 'Token contains more than one `sk-ant-` prefix — it looks like two values were pasted together.',
    };
  }

  // sk-ant-<kind>-<body>, e.g. sk-ant-oat01-… or sk-ant-api03-…
  const shape = token.match(/^sk-ant-([A-Za-z0-9]+)-(.+)$/);
  if (!shape) {
    return {
      ok: false,
      reason: 'Expected a token of the form `sk-ant-<kind>-<value>`.',
    };
  }

  if (shape[2].length < MIN_BODY_LENGTH) {
    return {
      ok: false,
      reason: `Token looks truncated (${shape[2].length} characters after the prefix, expected at least ${MIN_BODY_LENGTH}). Copy the whole value.`,
    };
  }

  return { ok: true, token };
}

/** Render a token safe for logs and terminal output. */
export function maskToken(token: string): string {
  if (!token) return '(empty)';
  const match = token.match(/^(sk-ant-[a-z0-9]+)-/i);
  return match ? `${match[1]}-****` : '****';
}

/** Replace every token-shaped substring in `text` with a masked form. */
export function redactTokens(text: string): string {
  return text.replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, (t) => maskToken(t));
}

/** One-line remediation for logs and CLI errors. Contains no secrets. */
export function authHint(): string {
  return (
    'No Anthropic credentials found. Run `nexus auth login` to use your Claude ' +
    'subscription, or set ANTHROPIC_API_KEY to use an API key.'
  );
}

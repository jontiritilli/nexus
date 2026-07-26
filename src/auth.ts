import { readFile, writeFile, mkdir, unlink } from 'fs/promises';
import { homedir } from 'os';
import { join, dirname } from 'path';

export const AUTH_PATH = join(homedir(), '.nexus', 'auth.json');

export type AuthKind = 'apiKey' | 'authToken' | 'none';
export type AuthSource =
  | 'ANTHROPIC_API_KEY'
  | 'ANTHROPIC_AUTH_TOKEN'
  | 'stored token'
  | 'none';

export interface ResolvedAuth {
  kind: AuthKind;
  /** Absent when kind is 'none'. Never log this — use maskToken(). */
  value?: string;
  source: AuthSource;
}

export interface AuthOptions {
  /** Override the token file location. Used by tests. */
  authPath?: string;
}

/**
 * Resolve credentials, first match wins:
 *   1. ANTHROPIC_API_KEY   → apiKey    (x-api-key)
 *   2. ANTHROPIC_AUTH_TOKEN → authToken (Authorization: Bearer)
 *   3. stored token         → authToken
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

  const stored = await readStoredToken(opts.authPath ?? AUTH_PATH);
  if (stored) {
    return { kind: 'authToken', value: stored, source: 'stored token' };
  }

  return { kind: 'none', source: 'none' };
}

async function readStoredToken(authPath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(authPath, 'utf-8'));
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Store a token at 0600. Unlinks first because writeFile's mode only applies
 * when creating the file — overwriting a 0644 file would leave it 0644.
 */
export async function saveToken(token: string, opts: AuthOptions = {}): Promise<void> {
  const authPath = opts.authPath ?? AUTH_PATH;
  await mkdir(dirname(authPath), { recursive: true });
  await unlink(authPath).catch(() => {});
  await writeFile(authPath, JSON.stringify({ token: token.trim() }, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
}

/** Delete the stored token. Returns false if there was nothing to delete. */
export async function clearToken(opts: AuthOptions = {}): Promise<boolean> {
  try {
    await unlink(opts.authPath ?? AUTH_PATH);
    return true;
  } catch {
    return false;
  }
}

export type TokenCheck = { ok: true; token: string } | { ok: false; reason: string };

/**
 * Validate a pasted or flag-supplied token before it is stored.
 *
 * A doubled token (the same secret pasted twice) is charset-clean and has the
 * right prefix, so a `startsWith` check accepts it and the API then rejects it
 * with an opaque 401. Check the whole shape here instead.
 */
export function validateToken(raw: string): TokenCheck {
  const token = raw.trim();

  if (!token) return { ok: false, reason: 'No token given.' };

  if (!/^sk-ant-/.test(token)) {
    return { ok: false, reason: 'Expected a token starting with `sk-ant-`.' };
  }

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

  return { ok: true, token };
}

/** Render a token safe for logs and terminal output. */
export function maskToken(token: string): string {
  if (!token) return '(empty)';
  const match = token.match(/^(sk-ant-[a-z0-9]+)-/i);
  return match ? `${match[1]}-****` : '****';
}

/** One-line remediation for logs and CLI errors. Contains no secrets. */
export function authHint(): string {
  return (
    'No Anthropic credentials found. Run `nexus auth login` to use your Claude ' +
    'subscription, or set ANTHROPIC_API_KEY to use an API key.'
  );
}


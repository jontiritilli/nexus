import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, stat, chmod } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  claudeCodeEnv,
  resolveAuth,
  saveToken,
  clearToken,
  maskToken,
  redactTokens,
  validateToken,
} from './auth.js';

let tempDir: string;
let authPath: string;
const originalEnv = {
  key: process.env.ANTHROPIC_API_KEY,
  token: process.env.ANTHROPIC_AUTH_TOKEN,
};

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'nexus-auth-test-'));
  authPath = join(tempDir, 'auth.json');
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
  if (originalEnv.key === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalEnv.key;
  if (originalEnv.token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
  else process.env.ANTHROPIC_AUTH_TOKEN = originalEnv.token;
});

describe('Claude Code apiKeyHelper credentials (Cortex)', () => {
  async function writeSettings(settings: Record<string, unknown>): Promise<string> {
    const path = join(tempDir, 'claude-settings.json');
    await writeFile(path, JSON.stringify(settings), 'utf-8');
    return path;
  }

  it('uses the helper credential as a bearer token against the configured gateway', async () => {
    const claudeSettingsPath = await writeSettings({
      apiKeyHelper: "printf ' pat-from-helper\\n'",
      env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com/api/v2/cortex' },
    });
    await saveToken('sk-ant-oat01-fromfile', { authPath });

    await expect(resolveAuth({ authPath, claudeSettingsPath })).resolves.toEqual({
      kind: 'authToken',
      value: 'pat-from-helper',
      source: 'Claude Code apiKeyHelper',
      baseURL: 'https://gateway.example.com/api/v2/cortex',
    });
  });

  it('keeps explicit environment credentials ahead of the helper', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-fromenv';
    const claudeSettingsPath = await writeSettings({ apiKeyHelper: 'printf pat-from-helper' });

    await expect(resolveAuth({ authPath, claudeSettingsPath })).resolves.toMatchObject({
      source: 'ANTHROPIC_API_KEY',
    });
  });

  it('falls back to the stored token, and reports a failing helper when nothing else exists', async () => {
    const claudeSettingsPath = await writeSettings({ apiKeyHelper: 'exit 3' });

    await expect(resolveAuth({ authPath, claudeSettingsPath })).resolves.toMatchObject({
      kind: 'none',
      warning: expect.stringContaining('apiKeyHelper failed'),
    });
    await saveToken('sk-ant-oat01-fromfile', { authPath });
    await expect(resolveAuth({ authPath, claudeSettingsPath })).resolves.toMatchObject({
      source: 'stored token',
    });
  });

  it('reads Claude Code env from the process first, then from settings', async () => {
    const claudeSettingsPath = await writeSettings({ env: { NEXUS_TEST_SETTING: 'from-settings' } });
    expect(claudeCodeEnv('NEXUS_TEST_SETTING', { claudeSettingsPath })).toBe('from-settings');
    process.env.NEXUS_TEST_SETTING = 'from-process';
    try {
      expect(claudeCodeEnv('NEXUS_TEST_SETTING', { claudeSettingsPath })).toBe('from-process');
    } finally {
      delete process.env.NEXUS_TEST_SETTING;
    }
  });
});

// T3.1: resolution precedence — API key beats auth token beats stored file
describe('resolveAuth precedence (T3.1)', () => {
  it('prefers ANTHROPIC_API_KEY over everything else', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-fromenv';
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-oat01-fromenv';
    await saveToken('sk-ant-oat01-fromfile', { authPath });

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('apiKey');
    expect(auth.value).toBe('sk-ant-api03-fromenv');
    expect(auth.source).toBe('ANTHROPIC_API_KEY');
  });

  it('prefers ANTHROPIC_AUTH_TOKEN over the stored token', async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-oat01-fromenv';
    await saveToken('sk-ant-oat01-fromfile', { authPath });

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('authToken');
    expect(auth.value).toBe('sk-ant-oat01-fromenv');
    expect(auth.source).toBe('ANTHROPIC_AUTH_TOKEN');
  });

  it('falls back to the stored token', async () => {
    await saveToken('sk-ant-oat01-fromfile', { authPath });

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('authToken');
    expect(auth.value).toBe('sk-ant-oat01-fromfile');
    expect(auth.source).toBe('stored token');
  });

  it('ignores an empty-string env var rather than treating it as a credential', async () => {
    process.env.ANTHROPIC_API_KEY = '';
    await saveToken('sk-ant-oat01-fromfile', { authPath });

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('authToken');
    expect(auth.value).toBe('sk-ant-oat01-fromfile');
  });
});

// T3.2: no credentials configured
describe('resolveAuth with nothing configured (T3.2)', () => {
  it("returns kind 'none' when no env vars and no stored token exist", async () => {
    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('none');
    expect(auth.value).toBeUndefined();
    expect(auth.source).toBe('none');
  });

  it("returns kind 'none' when the stored file is malformed", async () => {
    await writeFile(authPath, 'not json at all', 'utf-8');

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('none');
  });
});

// T3.3: the token file is written 0600
describe('saveToken file permissions (T3.3)', () => {
  it('writes the token file with mode 0600', async () => {
    await saveToken('sk-ant-oat01-secret', { authPath });

    const mode = (await stat(authPath)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('restores 0600 when overwriting a looser-permissioned existing file', async () => {
    await writeFile(authPath, JSON.stringify({ token: 'old' }), 'utf-8');
    await chmod(authPath, 0o644);

    await saveToken('sk-ant-oat01-new', { authPath });

    const mode = (await stat(authPath)).mode & 0o777;
    expect(mode).toBe(0o600);
    const auth = await resolveAuth({ authPath });
    expect(auth.value).toBe('sk-ant-oat01-new');
  });
});

// T3.4: clearToken
describe('clearToken (T3.4)', () => {
  it('removes the stored token and reports that it did', async () => {
    await saveToken('sk-ant-oat01-secret', { authPath });

    expect(await clearToken({ authPath })).toBe(true);
    expect((await resolveAuth({ authPath })).kind).toBe('none');
  });

  it('reports false when there was nothing to remove', async () => {
    expect(await clearToken({ authPath })).toBe(false);
  });
});

// T3.7: validateToken rejects malformed tokens before they reach the vault.
// Regression: a doubled token (same secret pasted twice) has the right prefix
// and a clean charset, so a startsWith() check stored it and the API then
// returned an opaque "OAuth access token is invalid." 401.
describe('validateToken (T3.7)', () => {
  const good = 'sk-ant-oat01-' + 'a1b2C3d4_e5-'.repeat(8);

  it('accepts a well-formed token and trims surrounding whitespace', () => {
    const result = validateToken(`  ${good}\n`);
    expect(result.ok).toBe(true);
    if (result.ok === true) expect(result.token).toBe(good);
  });

  it('rejects a token pasted twice, and says so', () => {
    const result = validateToken(good + good);
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.reason).toMatch(/twice/i);
  });

  it('rejects two different tokens run together', () => {
    const result = validateToken(good + 'sk-ant-oat01-somethingelse');
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.reason).toMatch(/more than one/i);
  });

  it('rejects a token copied with surrounding text', () => {
    const result = validateToken(`Token: ${good} (copy this)`);
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.reason).toMatch(/unexpected characters|sk-ant-/i);
  });

  it('rejects an empty or non-Anthropic value', () => {
    expect(validateToken('').ok).toBe(false);
    expect(validateToken('   ').ok).toBe(false);
    expect(validateToken('hunter2').ok).toBe(false);
  });
});

// T3.6 lives in src/cli/auth-commands.test.ts, where the login branch matrix is
// tested behaviorally against an injected LoginEnvironment rather than by
// pattern-matching the source text of cli/index.ts.

// T3.8: a truncated token must be rejected, not stored.
// Regression: validateToken('sk-ant-') returned ok, so any value that merely
// started with the prefix was written to disk and later produced an opaque
// `401 OAuth access token is invalid` with no diagnostic.
describe('validateToken truncation floor (T3.8)', () => {
  it('rejects the bare prefix and short bodies', () => {
    for (const t of ['sk-ant-', 'sk-ant-oat01-', 'sk-ant-oat01-abc']) {
      const result = validateToken(t);
      expect(result.ok, `${t} should be rejected`).toBe(false);
    }
  });

  it('names truncation as the reason so the user knows to re-copy', () => {
    const result = validateToken('sk-ant-oat01-tooshort');
    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.reason).toMatch(/truncated/i);
  });

  it('requires the sk-ant-<kind>-<body> shape', () => {
    const result = validateToken('sk-ant-nokindorbodyseparator');
    expect(result.ok).toBe(false);
  });

  it('still accepts a full-length token', () => {
    const good = 'sk-ant-oat01-' + 'a1b2C3d4_e5-'.repeat(8);
    expect(validateToken(good).ok).toBe(true);
  });
});

// T3.9: saveToken must be atomic — a concurrent reader (the backgrounded Stop
// hook) must never observe a missing or half-written credential file.
describe('saveToken atomicity (T3.9)', () => {
  it('never leaves the destination absent while writing', async () => {
    await saveToken('sk-ant-oat01-' + 'a'.repeat(40), { authPath });

    // Interleave reads with a rewrite; every read must see a valid token.
    const reads: Promise<void>[] = [];
    const write = saveToken('sk-ant-oat01-' + 'b'.repeat(40), { authPath });
    for (let i = 0; i < 20; i++) {
      reads.push(
        resolveAuth({ authPath }).then((auth) => {
          expect(auth.kind).toBe('authToken');
        }),
      );
    }
    await Promise.all([write, ...reads]);
  });

  it('leaves no temp file behind', async () => {
    const { readdir } = await import('fs/promises');
    await saveToken('sk-ant-oat01-' + 'c'.repeat(40), { authPath });
    const entries = await readdir(tempDir);
    expect(entries.filter((e) => e.endsWith('.tmp'))).toEqual([]);
  });
});

// T3.10: clearToken must not report "nothing to remove" when the delete failed.
describe('clearToken error reporting (T3.10)', () => {
  it('throws rather than returning false when the path is undeletable', async () => {
    const { mkdir } = await import('fs/promises');
    // A directory at the token path fails unlink with EPERM/EISDIR, standing in
    // for a root-owned file or a read-only mount.
    await mkdir(authPath, { recursive: true });

    await expect(clearToken({ authPath })).rejects.toThrow(/still active|Could not delete/i);
  });

  it('returns false only when the file genuinely does not exist', async () => {
    expect(await clearToken({ authPath })).toBe(false);
  });
});

// T3.11: an unreadable token file must not masquerade as "never logged in".
describe('resolveAuth surfaces unusable credential files (T3.11)', () => {
  it('warns when the file exists but is not valid JSON', async () => {
    await writeFile(authPath, 'not json', 'utf-8');

    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('none');
    expect(auth.warning).toMatch(/not valid JSON/i);
  });

  it('warns when the file has no token field', async () => {
    await writeFile(authPath, JSON.stringify({ nope: 1 }), 'utf-8');

    const auth = await resolveAuth({ authPath });

    expect(auth.warning).toMatch(/no "token" field/i);
  });

  it('does not warn when nothing is configured at all', async () => {
    const auth = await resolveAuth({ authPath });

    expect(auth.kind).toBe('none');
    expect(auth.warning).toBeUndefined();
  });
});

// T3.12: relayed subprocess output must never carry a raw token.
describe('redactTokens (T3.12)', () => {
  it('masks a token embedded in surrounding output', () => {
    const secret = 'sk-ant-oat01-' + 'z'.repeat(60);
    const out = redactTokens(`Your token:\n${secret}\nCopy it now.`);

    expect(out).not.toContain(secret);
    expect(out).toContain('sk-ant-oat01-****');
    expect(out).toContain('Copy it now.');
  });

  it('masks every occurrence, not just the first', () => {
    const a = 'sk-ant-oat01-' + 'y'.repeat(60);
    const out = redactTokens(`${a} and again ${a}`);
    expect(out).not.toContain(a);
  });
});

// T3.5: maskToken never leaks the secret
describe('maskToken (T3.5)', () => {
  it('keeps the prefix and hides the secret body', () => {
    const token = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789';
    const masked = maskToken(token);

    expect(masked).not.toContain('abcdefghij');
    expect(masked).not.toBe(token);
    expect(masked).toContain('sk-ant-oat01');
  });

  it('does not leak short or unrecognized tokens either', () => {
    expect(maskToken('short')).not.toContain('short');
    expect(maskToken('')).toBeTruthy();
  });
});

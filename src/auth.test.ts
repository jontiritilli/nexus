import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, stat, chmod } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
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

// T3.6: token capture must go through a pty, not a bare pipe.
// `claude setup-token` prints the token only when stdout is a TTY, so a plain
// spawn+capture gets nothing and blocks (observed as a 120s hang). script(1)
// gives the child a real TTY we own, so it prints and we can read it — no paste.
describe('auth login token capture (T3.6)', () => {
  const readCli = async () => {
    const { readFile } = await import('fs/promises');
    return readFile(new URL('./cli/index.ts', import.meta.url).pathname, 'utf-8');
  };

  it('runs setup-token under script(1) to allocate a pty', async () => {
    const src = await readCli();
    expect(src).toMatch(/runWithPty\('claude',\s*\['setup-token'\]\)/);

    const helper = src.match(/function runWithPty\([\s\S]*?\n}/)?.[0];
    expect(helper).toBeTruthy();
    expect(helper).toContain("spawn('script'");
    // Relayed so the run stays visible, but never raw: an unredacted relay
    // writes the token into `nexus auth login | tee log` and CI job logs.
    expect(helper).toContain('redactTokens(chunk)');
    expect(helper).not.toMatch(/process\.stdout\.write\(chunk\)/);
  });

  it('detects script(1) by PATH lookup, not by running `--version`', async () => {
    const src = await readCli();
    // BSD script has no --version and exits non-zero, so commandExists() would
    // wrongly report it missing and silently disable the no-paste path.
    expect(src).toMatch(/function ptyAvailable\(\)[\s\S]*?commandOnPath\('script'\)/);
    expect(src).not.toContain("commandExists('script')");
  });

  it('bails before spawning when there is no way to complete the flow', async () => {
    const src = await readCli();
    const action = src.slice(src.indexOf("    .command('login')"));
    const beforeSpawn = action.slice(0, action.indexOf('runWithPty('));
    // The guard must precede the spawn: `claude setup-token` waits on a prompt
    // and a browser approval, so spawning it without a terminal hangs forever
    // instead of printing the actionable error.
    expect(beforeSpawn).toContain('process.stdin.isTTY');
    expect(beforeSpawn).toContain('ptyAvailable()');
    // stdin must be required unconditionally: a pty fixes stdout (so the token
    // gets printed) but setup-token still prompts on stdin, so a non-TTY stdin
    // hangs even when a pty is available.
    expect(beforeSpawn).not.toMatch(/!pty\s*&&\s*!process\.stdin\.isTTY/);
  });

  it('treats BSD variants beyond darwin as BSD for script(1) args', async () => {
    const src = await readCli();
    const set = src.match(/const BSD_PLATFORMS = new Set\(\[[^\]]*\]\)/)?.[0] ?? '';
    expect(set).toContain('darwin');
    expect(set).toContain('freebsd');
  });

  it('only inherits stdin for script(1) when stdin is a TTY', async () => {
    const src = await readCli();
    const helper = src.match(/function runWithPty\([\s\S]*?\n}/)?.[0] ?? '';
    // script(1) calls tcgetattr on its own stdin and fails on a socket.
    expect(helper).toContain("process.stdin.isTTY ? 'inherit' : 'ignore'");
  });

  it('uses the correct script(1) argument order per platform', async () => {
    const src = await readCli();
    const helper = src.match(/function runWithPty\([\s\S]*?\n}/)?.[0] ?? '';
    expect(helper).toContain("'-q', '/dev/null'"); // BSD/macOS
    expect(helper).toContain("'-qec'"); // util-linux
  });
});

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

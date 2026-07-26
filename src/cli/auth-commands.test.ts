import { describe, it, expect } from 'vitest';
import {
  acquireToken,
  sanitize,
  type LoginEnvironment,
} from './auth-commands.js';

const FULL_TOKEN = 'sk-ant-oat01-' + 'a1b2C3d4_e5-'.repeat(8);

/**
 * A LoginEnvironment where every branch is controllable. Defaults describe the
 * happy path: claude present, a terminal, a pty, and a token in the output.
 */
function fakeEnv(overrides: Partial<LoginEnvironment> = {}): LoginEnvironment & {
  calls: string[];
} {
  const calls: string[] = [];
  const env: LoginEnvironment & { calls: string[] } = {
    calls,
    commandOnPath: () => true,
    ptyAvailable: () => true,
    runWithPty: async () => {
      calls.push('runWithPty');
      return { code: 0, output: `Opening browser...\n${FULL_TOKEN}\n` };
    },
    runInherited: () => {
      calls.push('runInherited');
      return { ok: true };
    },
    promptHidden: async () => {
      calls.push('promptHidden');
      return FULL_TOKEN;
    },
    stdinIsTTY: () => true,
    log: () => {},
    ...overrides,
  };
  return env;
}

// T4.1: the token comes back from the pty output with no paste involved.
describe('acquireToken — pty capture (T4.1)', () => {
  it('reads the token from setup-token output', async () => {
    const env = fakeEnv();

    const result = await acquireToken({}, env);

    expect(result).toEqual({ ok: true, token: FULL_TOKEN });
    expect(env.calls).toContain('runWithPty');
    expect(env.calls).not.toContain('promptHidden');
  });

  it('finds the token even when wrapped in control bytes and ANSI', async () => {
    // Real pty output carries echo artifacts and colour codes around the token.
    const noisy = `\u001b[32mYour token:\u001b[0m\r\n${FULL_TOKEN}\r\n`;
    const env = fakeEnv({ runWithPty: async () => ({ code: 0, output: noisy }) });

    const result = await acquireToken({}, env);

    expect(result).toEqual({ ok: true, token: FULL_TOKEN });
  });

  it('does not fall back to a paste prompt on success', async () => {
    const env = fakeEnv();
    await acquireToken({}, env);
    expect(env.calls).toEqual(['runWithPty']);
  });
});

// T4.2: a supplied --token short-circuits everything, needing no terminal.
describe('acquireToken — supplied token (T4.2)', () => {
  it('uses --token without spawning or prompting', async () => {
    const env = fakeEnv({ stdinIsTTY: () => false, ptyAvailable: () => false });

    const result = await acquireToken({ token: `  ${FULL_TOKEN}  ` }, env);

    expect(result).toEqual({ ok: true, token: FULL_TOKEN });
    expect(env.calls).toEqual([]);
  });
});

// T4.3: refuse before spawning when the flow cannot complete.
// Regression: the TTY check used to run AFTER the spawn, so `claude setup-token`
// launched its TUI into a pty with no way to answer and hung indefinitely
// (observed as a 120s timeout).
describe('acquireToken — refuses before spawning (T4.3)', () => {
  it('bails when stdin is not a TTY, even though a pty is available', async () => {
    const env = fakeEnv({ stdinIsTTY: () => false });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.errors[0]).toMatch(/interactive terminal/i);
      // The load-bearing assertion: nothing was spawned.
      expect(env.calls).toEqual([]);
    }
  });

  it('bails when the claude CLI is missing, and says how to proceed', async () => {
    const env = fakeEnv({ commandOnPath: () => false });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.errors.join('\n')).toMatch(/not on your PATH/);
      expect(result.errors.join('\n')).toMatch(/--token/);
    }
    expect(env.calls).toEqual([]);
  });
});

// T4.4: setup-token exiting 0 without a readable token must be reported, not
// silently turned into a paste prompt with nothing to paste.
describe('acquireToken — no token in output (T4.4)', () => {
  it('reports a clean exit that produced no token', async () => {
    const env = fakeEnv({
      runWithPty: async () => ({ code: 0, output: 'Saved to keychain.\n' }),
    });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
    if (result.ok === false) {
      expect(result.errors[0]).toMatch(/printed no token/i);
      expect(result.errors.join('\n')).toMatch(/--token/);
    }
    expect(env.calls).not.toContain('promptHidden');
  });

  it('reports a failed run distinctly from a clean one', async () => {
    const env = fakeEnv({ runWithPty: async () => ({ code: 1, output: '' }) });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
    if (result.ok === false) expect(result.errors[0]).toMatch(/did not complete/i);
  });

  it('rejects a truncated token rather than returning a partial match', async () => {
    // A body shorter than the regex floor must not match at all.
    const env = fakeEnv({
      runWithPty: async () => ({ code: 0, output: 'sk-ant-oat01-short\n' }),
    });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
  });
});

// T4.5: without a pty, run setup-token visibly and read a pasted token.
describe('acquireToken — paste fallback (T4.5)', () => {
  it('runs setup-token with inherited stdio then prompts', async () => {
    const env = fakeEnv({ ptyAvailable: () => false });

    const result = await acquireToken({}, env);

    expect(result).toEqual({ ok: true, token: FULL_TOKEN });
    expect(env.calls).toEqual(['runInherited', 'promptHidden']);
  });

  it('does not prompt when setup-token itself failed', async () => {
    const env = fakeEnv({
      ptyAvailable: () => false,
      runInherited: () => ({ ok: false }),
    });

    const result = await acquireToken({}, env);

    expect(result.ok).toBe(false);
    expect(env.calls).not.toContain('promptHidden');
  });
});

// T4.6: sanitize() strips what a terminal adds without touching the payload.
describe('sanitize (T4.6)', () => {
  it('removes bracketed-paste markers, control bytes, and surrounding space', () => {
    expect(sanitize(`\u001b[200~  ${FULL_TOKEN}\r\n\u001b[201~`)).toBe(FULL_TOKEN);
  });

  it('leaves a clean token unchanged', () => {
    expect(sanitize(FULL_TOKEN)).toBe(FULL_TOKEN);
  });
});

import { spawnSync, spawn } from 'child_process';
import { existsSync } from 'fs';
import type { Command } from 'commander';
import {
  resolveAuth,
  saveToken,
  clearToken,
  maskToken,
  redactTokens,
  authHint,
  validateToken,
  AUTH_PATH,
} from '../auth.js';

/**
 * True if `cmd` resolves on PATH.
 *
 * Deliberately does not execute the command: BSD `script` has no `--version`
 * and exits non-zero, and npm's `claude.cmd` shim on Windows cannot be spawned
 * without a shell — a probe that runs the command reports both as missing.
 */
export function commandOnPath(cmd: string): boolean {
  const result = spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
  return result.status === 0;
}

/**
 * Platforms whose script(1) takes the BSD argument order. Gating on `darwin`
 * alone sends FreeBSD/OpenBSD/NetBSD down the util-linux path, where the
 * invocation fails and the user is told setup-token was at fault.
 */
const BSD_PLATFORMS = new Set(['darwin', 'freebsd', 'openbsd', 'netbsd']);

/** True if a pty can be allocated for a child process on this system. */
export function ptyAvailable(): boolean {
  return process.platform !== 'win32' && commandOnPath('script');
}

/** Strip bracketed-paste markers and control characters from terminal output. */
export function sanitize(input: string): string {
  return input
    // eslint-disable-next-line no-control-regex -- stripping control characters is the intent
    .replace(/\u001b\[20[01]~/g, '')
    // eslint-disable-next-line no-control-regex -- stripping control characters is the intent
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
}

/**
 * Run a command under a pseudo-terminal, relaying its output while capturing it.
 *
 * Some CLIs — notably `claude setup-token` — print secrets only when stdout is
 * a terminal, so a plain spawn with a piped stdout captures nothing and blocks.
 * script(1) gives the child a real TTY that we own: its check passes, the user
 * still sees the session live, and we get the text.
 */
export function runWithPty(
  cmd: string,
  args: string[],
): Promise<{ code: number; output: string }> {
  // BSD/macOS: script [-q] file command...   util-linux: script -qec "cmd" file
  const scriptArgs = BSD_PLATFORMS.has(process.platform)
    ? ['-q', '/dev/null', cmd, ...args]
    : ['-qec', [cmd, ...args].join(' '), '/dev/null'];

  return new Promise((resolve) => {
    // Inherit stdin only when it is a terminal: script(1) calls tcgetattr on
    // its own stdin and errors out on a socket (as under some job runners).
    const child = spawn('script', scriptArgs, {
      stdio: [process.stdin.isTTY ? 'inherit' : 'ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      // Relay so the run stays visible, but mask the secret: an unredacted
      // relay writes the token verbatim into `nexus auth login | tee log`, CI
      // job logs, and terminal scrollback, defeating every other precaution.
      process.stdout.write(redactTokens(chunk));
    });
    child.on('error', (err) => {
      console.error(`  (could not run script(1): ${err.message})`);
      resolve({ code: 1, output });
    });
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

/**
 * Read a line from the terminal without echoing it. For secrets only.
 *
 * Uses raw stdin rather than readline: readline echoes, so hiding input means
 * monkey-patching process.stdout.write, and that interacts badly with pastes.
 * Raw mode receives a paste as plain data with nothing echoed at all.
 */
export function promptHidden(query: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    return Promise.reject(new Error('Cannot prompt for a secret without a terminal.'));
  }

  return new Promise((resolve, reject) => {
    let buffer = '';
    stdout.write(query);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf-8');

    // A signal (window closed, `kill`, a parent's timeout) terminates node
    // without running done(), which would leave the user's shell with echo off
    // until they type `stty sane`.
    const restore = () => {
      try {
        if (stdin.isTTY) stdin.setRawMode(false);
      } catch {
        // terminal already gone — nothing to restore
      }
    };
    process.once('exit', restore);
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
      process.once(sig, () => {
        restore();
        process.exit(130);
      });
    }

    const done = (fn: () => void) => {
      stdin.removeListener('data', onData);
      restore();
      stdin.pause();
      stdout.write('\n');
      fn();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(() => resolve(sanitize(buffer)));
        if (ch === '\u0003') return done(() => reject(new Error('Cancelled.'))); // Ctrl-C
        if (ch === '\u007f' || ch === '\b') buffer = buffer.slice(0, -1); // backspace
        else buffer += ch;
      }
    };

    stdin.on('data', onData);
  });
}

/** Everything `acquireToken` touches outside itself, so tests can substitute it. */
export interface LoginEnvironment {
  commandOnPath(cmd: string): boolean;
  ptyAvailable(): boolean;
  runWithPty(cmd: string, args: string[]): Promise<{ code: number; output: string }>;
  runInherited(cmd: string, args: string[]): { ok: boolean };
  promptHidden(query: string): Promise<string>;
  stdinIsTTY(): boolean;
  log(message: string): void;
}

export const realLoginEnvironment: LoginEnvironment = {
  commandOnPath,
  ptyAvailable,
  runWithPty,
  runInherited: (cmd, args) => {
    const result = spawnSync(cmd, args, { stdio: 'inherit' });
    return { ok: !result.error && result.status === 0 };
  },
  promptHidden,
  stdinIsTTY: () => Boolean(process.stdin.isTTY),
  log: (message) => console.log(message),
};

export type TokenAcquisition =
  | { ok: true; token: string }
  | { ok: false; errors: string[] };

/**
 * Obtain a raw token for `nexus auth login`, without storing or printing it.
 *
 * Split from the command action so the branch matrix — no `claude`, no
 * terminal, pty success, pty exit-0-with-no-token, pty failure, paste
 * fallback — is testable without a subprocess or a TTY.
 */
export async function acquireToken(
  opts: { token?: string },
  env: LoginEnvironment = realLoginEnvironment,
): Promise<TokenAcquisition> {
  const supplied = opts.token?.trim();
  if (supplied) return { ok: true, token: supplied };

  if (!env.commandOnPath('claude')) {
    return {
      ok: false,
      errors: [
        'The `claude` CLI is not on your PATH, so a subscription token cannot be generated.',
        'Install Claude Code (npm install -g @anthropic-ai/claude-code), or pass a token directly:',
        '  nexus auth login --token <token>',
      ],
    };
  }

  // Bail BEFORE spawning. `claude setup-token` asks for confirmation and waits
  // on a browser approval, so it needs a real terminal on stdin — a pty only
  // solves stdout (making it print the token). Spawned without an interactive
  // stdin it launches its TUI and hangs forever.
  if (!env.stdinIsTTY()) {
    return {
      ok: false,
      errors: [
        '`nexus auth login` needs an interactive terminal.',
        'Generate the token in a terminal and pass it in:',
        '  claude setup-token',
        '  nexus auth login --token <token>',
      ],
    };
  }

  env.log('Running `claude setup-token` — approve the request in your browser.\n');

  if (env.ptyAvailable()) {
    // Preferred path: a pty makes setup-token print the token, which we read
    // directly. No paste needed.
    const { code, output } = await env.runWithPty('claude', ['setup-token']);
    // Sanitize before matching: the pty stream carries echo artifacts and any
    // decoration setup-token emits, and a stray byte mid-token would otherwise
    // yield a silently truncated match.
    const token = sanitize(output).match(/sk-ant-[A-Za-z0-9_-]{20,}/)?.[0];
    if (token) return { ok: true, token };

    return {
      ok: false,
      errors: [
        code === 0
          ? 'setup-token finished but printed no token this version can read.'
          : '`claude setup-token` did not complete.',
        'Generate the token manually and pass it in:',
        '  claude setup-token',
        '  nexus auth login --token <token>',
      ],
    };
  }

  // No pty (Windows, or script(1) missing): run it visibly and paste.
  if (!env.runInherited('claude', ['setup-token']).ok) {
    return {
      ok: false,
      errors: [
        '`claude setup-token` did not complete.',
        'Re-run `nexus auth login`, or pass the token directly:',
        '  nexus auth login --token <token>',
      ],
    };
  }
  env.log('');
  return { ok: true, token: await env.promptHidden('Paste the token here (input hidden): ') };
}

/** Register `nexus auth login|status|logout` on the given program. */
export function registerAuthCommands(program: Command): void {
  const auth = program
    .command('auth')
    .description('Manage Anthropic credentials for extraction and reflection');

  auth
    .command('login')
    .description('Store a Claude subscription token (via `claude setup-token`)')
    .option('--token <token>', 'Use this token instead of running `claude setup-token`')
    .action(async (opts) => {
      const acquired = await acquireToken(opts);
      if (acquired.ok === false) {
        for (const line of acquired.errors) console.error(line);
        process.exitCode = 1;
        return;
      }

      const checked = validateToken(acquired.token);
      if (checked.ok === false) {
        console.error(`\nThat token was not stored: ${checked.reason}`);
        console.error('Re-run `nexus auth login`, or pass it with --token <token>.');
        process.exitCode = 1;
        return;
      }

      await saveToken(checked.token);
      console.log(`\n✔ Token stored at ${AUTH_PATH} (mode 0600)`);
      console.log(`✔ Active credential: ${maskToken(checked.token)}`);
      console.log('\nExtraction is now enabled. Verify with `nexus auth status`.');
    });

  auth
    .command('status')
    .description('Show which credentials are configured (--verify to test them)')
    .option('--verify', 'Make a minimal API call to confirm the credential works')
    .action(async (opts) => {
      const resolved = await resolveAuth();
      if (resolved.kind === 'none') {
        console.log('Active source: none');
        // An unreadable or corrupt auth.json resolves to 'none' too; saying so
        // stops us telling the user to log in when the real fault is on disk.
        if (resolved.warning) console.log(`Warning:       ${resolved.warning}`);
        console.log(`Credentials:   not configured — ${authHint()}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Active source: ${resolved.source}`);
      console.log(`Credential:    ${maskToken(resolved.value!)}`);
      if (resolved.baseURL) console.log(`Endpoint:      ${new URL(resolved.baseURL).origin}`);
      console.log(
        `Sent as:       ${resolved.kind === 'apiKey' ? 'x-api-key' : 'Authorization: Bearer'}`,
      );
      console.log('Credentials:   configured');
      if (existsSync(AUTH_PATH) && resolved.source !== 'stored token') {
        console.log(
          `\nNote: a stored token exists at ${AUTH_PATH} but ${resolved.source} takes precedence.`,
        );
      }

      if (!opts.verify) {
        // Deliberately not claiming extraction works: a revoked or expired token
        // is indistinguishable from a good one without calling the API.
        console.log('\nRun `nexus auth status --verify` to confirm the API accepts it.');
        return;
      }

      const { callClaude, lastLLMFailure, describeLLMFailure, resolveModel } = await import('../llm.js');
      process.stdout.write('\nVerifying against the API... ');
      const response = await callClaude({
        model: resolveModel(process.env.NEXUS_EXTRACT_MODEL, 'haiku', 'claude-haiku-4-5'),
        prompt: 'Reply with the single word: ok',
        maxTokens: 8,
      });
      if (response) {
        console.log('accepted.');
      } else {
        console.log('rejected.');
        console.error(describeLLMFailure(lastLLMFailure()));
        process.exitCode = 1;
      }
    });

  auth
    .command('logout')
    .description('Delete the stored token')
    .action(async () => {
      // clearToken throws on anything other than "file was not there", so a
      // failed delete can never be reported as "nothing to remove" while the
      // credential keeps authenticating.
      let removed: boolean;
      try {
        removed = await clearToken();
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      console.log(removed ? `Removed ${AUTH_PATH}` : 'No stored token to remove.');
      if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
        console.log('Note: an environment credential is still set and will still be used.');
      }
    });
}

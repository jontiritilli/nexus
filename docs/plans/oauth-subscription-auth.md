# OAuth / Subscription Auth

**Status:** implemented 2026-07-26 (records the design *as built*)
**Problem:** `nexus extract` has never successfully run. `src/llm.ts` constructs a bare
`new Anthropic()`, and on a machine with no `ANTHROPIC_API_KEY` the SDK finds no credentials,
so every Stop-hook extraction fails with `Claude SDK call failed` in `~/.nexus/extract.log`.
Users on a Claude subscription have no way to run extraction without buying API credits.

---

## Goal

Let Nexus authenticate with **either** an Anthropic API key **or** a Claude subscription token,
without changing the transport. Extraction, reflect, and every other LLM call keep working
identically once credentials resolve.

## Non-goals

- Replacing the Anthropic SDK with the Claude Agent SDK or a `claude -p` shell-out.
  Both were considered and rejected: a subscription token authenticates directly against
  `/v1/messages`, so neither is needed, and both would lose the `response.usage` numbers that
  `extract.ts` writes to `~/.nexus/extract-metrics.jsonl`.
- Interactive auth from any hook path.
- Token refresh. `claude setup-token` issues a long-lived token; expiry is handled by
  reporting it clearly, not by refreshing.

---

## Verified facts

These were tested on 2026-07-24 against `@anthropic-ai/sdk` 0.110.0, not assumed:

| Claim | Result |
|---|---|
| A subscription token (`sk-ant-oat01-…`) authenticates against `/v1/messages` | Works |
| It needs the `anthropic-beta: oauth-2025-04-20` header | **No** — works plain |
| `response.usage` is populated when using a subscription token | Yes — full usage object |
| The SDK reads `ANTHROPIC_AUTH_TOKEN` from the environment | Yes |

The token must be passed as `authToken` (→ `Authorization: Bearer`), **not** `apiKey`
(→ `x-api-key`). Sending one as the other is a 401.

---

## Design

### Credential resolution — `src/auth.ts`

A single `resolveAuth()` returns the first match:

| Order | Source | SDK field |
|---|---|---|
| 1 | `ANTHROPIC_API_KEY` env var | `apiKey` |
| 2 | `ANTHROPIC_AUTH_TOKEN` env var | `authToken` |
| 3 | `token` in `~/.nexus/auth.json` | `authToken` |
| — | nothing → `{ kind: 'none' }` | — |

API key first is deliberate: a user who has explicitly exported a key wants that key used and
that account billed, even if a stored subscription token also exists.

```ts
export type AuthKind = 'apiKey' | 'authToken' | 'none';

export interface ResolvedAuth {
  kind: AuthKind;
  /** Absent when kind is 'none'. Never logged. */
  value?: string;
  /** Human-readable provenance for `nexus auth status`. */
  source: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN' | 'stored token' | 'none';
  /** Set when a credential file exists but is unusable (bad perms, corrupt). */
  warning?: string;
}

/** `authPath` overrides the token file location; used by tests. */
export interface AuthOptions { authPath?: string }

export const AUTH_PATH: string;

export async function resolveAuth(opts?: AuthOptions): Promise<ResolvedAuth>;
export async function saveToken(token: string, opts?: AuthOptions): Promise<void>;
export async function clearToken(opts?: AuthOptions): Promise<boolean>;  // throws on non-ENOENT
export function validateToken(raw: string): TokenCheck;
export function maskToken(token: string): string;   // 'sk-ant-oat01-****'
export function redactTokens(text: string): string; // masks every token in a blob
export function authHint(): string;
```

### Storage

`~/.nexus/auth.json`, mode **`0600`**, shape `{ "token": "sk-ant-…" }`.

A separate file from `config.json` because `config.json` is `0644` (world-readable) and is
written by `saveConfig()` without a mode argument. Changing that file's permissions would be a
silent behavior change for existing installs; a new file avoids the question. `extract.log` is
already `0600`, so this follows existing precedent.

The parent `~/.nexus/` directory is created with `mkdir -p` if absent. `saveToken()` writes to
`auth.json.tmp` with `mode: 0o600` and then `rename(2)`s it into place. The rename is atomic, so a
concurrent reader — notably a backgrounded Stop-hook extraction — sees either the old token or the
new one, never a missing or half-written file. Creating the temp file fresh is also what guarantees
the mode: `writeFile` applies `mode` only on create, so overwriting an existing `0644` file in
place would silently keep `0644`.

### `src/llm.ts`

`callClaude` resolves auth and constructs the client accordingly:

```ts
const auth = await resolveAuth();
if (auth.kind === 'none' || !auth.value) return null;
const client = new Anthropic(
  auth.kind === 'apiKey'
    ? { apiKey: auth.value, authToken: null }
    : { authToken: auth.value, apiKey: null },
);
```

**Both fields are always passed, with the unused one explicitly `null`.** Omitting a field makes
the SDK fall back to `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` for it, so with both env vars
set the client sends *both* auth headers — silently defeating the resolution order above and
leaking the second credential. Verified against `@anthropic-ai/sdk` 0.110.0.

`callClaude` keeps its `Promise<LLMResponse | null>` signature — callers are unchanged. To let
callers report *why* a call failed rather than blaming credentials for every error, `llm.ts` also
exports:

```ts
export function lastLLMFailure(): LLMFailure | null;
export function describeLLMFailure(f: LLMFailure | null): string;
```

`LLMFailure.kind` is one of `no-credentials` | `auth` (401/403) | `rate-limit` (429) | `api` |
`network` | `empty-response`. `extract.ts` and `reflect.ts` call `describeLLMFailure()` on the
failure path, so a 429 or an offline machine no longer tells the user their token is bad.

### CLI — `nexus auth`

| Command | Behavior |
|---|---|
| `nexus auth login` | Runs `claude setup-token`, captures the token, stores it `0600`. |
| `nexus auth login --token <t>` | Stores a token supplied directly. Needs no terminal. |
| `nexus auth status` | Prints active source + masked token. Never prints the secret. |
| `nexus auth status --verify` | Additionally makes a minimal API call to confirm the credential works. |
| `nexus auth logout` | Deletes `~/.nexus/auth.json`. |

`login` runs `claude setup-token` under `script(1)`, which allocates a pseudo-terminal. This is
required, not a convenience: `setup-token` prints the token only when its stdout is a terminal, so
a plain `spawn` with a piped stdout captures nothing and blocks. `script` is spawned with
`stdio: [process.stdin.isTTY ? 'inherit' : 'ignore', 'pipe', 'inherit']` — stdin conditionally,
because `script(1)` calls `tcgetattr` on its own stdin and errors on a socket; stdout piped so the
token can be read; stderr inherited. Each captured chunk is relayed to our stdout through
`redactTokens()`, so the session stays visible without writing the secret into a redirected log.

The token is matched with `/sk-ant-[A-Za-z0-9_-]{20,}/` against output first passed through
`sanitize()` (which strips ANSI and control bytes). Both the length floor and the sanitize step are
load-bearing: a stray byte mid-token would otherwise yield a silently truncated match that
`validateToken()` would then have to catch.

**`login` requires an interactive stdin and exits non-zero without one.** A pty solves stdout only;
`setup-token` still prompts for confirmation and waits on a browser approval, so with a non-TTY
stdin it launches its TUI and hangs. The guard runs *before* the spawn — placed after, it produced
an indefinite hang in testing. Non-interactive callers use `--token` or `ANTHROPIC_AUTH_TOKEN`,
neither of which needs a terminal.

Where no pty is available (Windows, or `script(1)` missing), `login` runs `setup-token` with
inherited stdio and reads the token from a hidden prompt instead.

`status` reports what is **configured**. Without `--verify` it makes no network call and so does not
claim extraction works — a revoked or expired token is indistinguishable from a good one until
something calls the API.

### Hook safety

`nexus extract --hook` runs backgrounded from `nexus-stop.sh` with stdout to `/dev/null`.
Nothing on that path may block on input. Enforced structurally: `resolveAuth()` only reads
env vars and a file — every interactive path lives in the `auth login` CLI action and is
unreachable from `extract`/`reflect`. On `kind: 'none'`, extract logs the `authHint()` line to
`extract.log` and returns.

---

## Constraints

- **`reflect.ts` must keep the literal string `ANTHROPIC_API_KEY`.** Test `T2.2` in
  `src/llm.test.ts` reads `reflect.ts` as source text and asserts it contains that string and
  omits `` Is `claude` installed `` / `claude --version`. New message wording satisfies all three.
- **Never log a token.** `nexus auth status` and every log line use `maskToken()`.
- **Subscription terms.** Anthropic subscription plans are scoped to interactive Claude Code
  use. Driving automated background extraction with a subscription token works technically but
  is a grayer area than an API key. The API-key path is deliberately first in the resolution
  chain, and the docs state this so the choice is informed.

## Tests

`src/auth.test.ts` (T3.x) and `src/llm.test.ts` (T2.3):

| ID | Covers |
|---|---|
| T3.1 | Resolution precedence — API key > auth token > stored file; empty env vars ignored |
| T3.2 | `kind: 'none'` when nothing is configured |
| T3.3 | `saveToken()` writes `0600`, and restores it when overwriting a looser file |
| T3.4 | `clearToken()` removes the token and reports whether it did |
| T3.5 | `maskToken()` never emits the full secret |
| T3.6 | `login` uses a pty, detects `script(1)` by PATH, guards stdin before spawning, BSD arg order |
| T3.7 | `validateToken()` rejects doubled pastes and embedded text |
| T3.8 | `validateToken()` rejects truncated tokens (length floor + shape) |
| T3.9 | `saveToken()` is atomic; leaves no temp file |
| T3.10 | `clearToken()` throws rather than reporting "nothing to remove" on a failed delete |
| T3.11 | An unreadable or corrupt token file surfaces a warning, not a silent "none" |
| T3.12 | `redactTokens()` masks every token in relayed output |
| T2.3 | Credentials wired with the unused field explicitly `null`; 401 vs 429 classified distinctly |

## Docs

- `docs/installation.md` — auth section covering both paths, placed before MCP registration.
- `docs/cli.md` — `nexus auth` reference.
- `README.md` — quick-start gains an auth step.

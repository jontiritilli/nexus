# OAuth / Subscription Auth

**Status:** design approved 2026-07-24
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
  `extract.ts` writes to `~/.nexus/metrics.jsonl` and the viz KPI panel reads.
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
}

export async function resolveAuth(): Promise<ResolvedAuth>;
export async function saveToken(token: string): Promise<void>;  // writes 0600
export async function clearToken(): Promise<boolean>;
export function maskToken(token: string): string;  // 'sk-ant-oat01-****'
```

### Storage

`~/.nexus/auth.json`, mode **`0600`**, shape `{ "token": "sk-ant-…" }`.

A separate file from `config.json` because `config.json` is `0644` (world-readable) and is
written by `saveConfig()` without a mode argument. Changing that file's permissions would be a
silent behavior change for existing installs; a new file avoids the question. `extract.log` is
already `0600`, so this follows existing precedent.

The parent `~/.nexus/` directory is created with `mkdir -p` if absent. The write is
`writeFile(path, data, { mode: 0o600 })` — note this **only applies the mode on create**, so
`clearToken()` unlinks rather than truncating, and `saveToken()` unlinks any existing file
before writing to guarantee the mode on re-login.

### `src/llm.ts`

`callClaude` resolves auth and constructs the client accordingly:

```ts
const auth = await resolveAuth();
if (auth.kind === 'none') return null;
const client = new Anthropic(
  auth.kind === 'apiKey' ? { apiKey: auth.value } : { authToken: auth.value },
);
```

`callClaude` keeps its `Promise<LLMResponse | null>` signature — callers are unchanged. To let
callers distinguish "no credentials" from "the API call failed", `auth.ts` exports:

```ts
/** One-line remediation string for logs. Contains no secrets. */
export function authHint(): string;
```

Callers in `extract.ts` and `reflect.ts` call it only on the failure path.

### CLI — `nexus auth`

| Command | Behavior |
|---|---|
| `nexus auth login` | Runs `claude setup-token`, captures the token, stores it `0600`. |
| `nexus auth login --token <t>` | Stores a token supplied directly. Non-interactive. |
| `nexus auth status` | Prints active source + masked token. Never prints the secret. |
| `nexus auth logout` | Deletes `~/.nexus/auth.json`. |

`login` spawns with `stdio: ['inherit', 'pipe', 'inherit']` so the browser prompt and any
progress output reach the terminal while stdout is captured. The token is extracted with
`/sk-ant-[A-Za-z0-9_-]+/`. If `claude` is not on PATH, exits non-zero with an install hint. If
the spawn succeeds but no token matches — e.g. `claude` suppresses output when stdout is not a
TTY — it falls back to prompting the user to paste one, so the command never dead-ends.

`status` reports the resolved source, the masked token, and whether extraction is enabled. It
makes **no** network call; it reports what is configured, not what the API would accept.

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

New `src/auth.test.ts`:

1. Resolution precedence — API key wins over auth token wins over stored file.
2. `resolveAuth()` returns `kind: 'none'` when nothing is configured.
3. `saveToken()` writes with mode `0600`.
4. `saveToken()` restores `0600` when overwriting an existing looser-permissioned file.
5. `maskToken()` never emits the full secret.

Updated `src/llm.test.ts`:

6. An API key is passed as `apiKey`; a stored token is passed as `authToken`.
7. `callClaude` returns `null` without calling the API when no credentials resolve.
8. Existing `T2.1` and `T2.2` still pass.

## Docs

- `docs/installation.md` — auth section covering both paths, placed before MCP registration.
- `docs/cli.md` — `nexus auth` reference.
- `README.md` — quick-start gains an auth step.

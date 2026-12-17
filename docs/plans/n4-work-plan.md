# N4 work plan: focus personal recall on relevant facts

N4 landed on `main` on December 17, 2026. See [N4 in the local-first tracker](local-first-enhancements.md#n4-focus-personal-recall-on-relevant-facts) and the [decision record](../decisions/n4-injection-policies.md).

## Delivery and verification

| Work package | Commit |
|---|---|
| WP-E, functional harness and baseline | `be769ca` |
| WP-A, policies and compatibility | `3a17946` |
| WP-B, reviewed migration | `c9d5a4e` |
| WP-C, compact MCP search | `84b24fd` |
| WP-D, reference and migration documentation | `ff96818` |

At `acba776`, all 11 [functional scenarios](../../scripts/n4-harness/README.md) passed with zero skips. The synthetic vault contained 14 records, including five with the legacy policy. A reviewed apply migrated all five. A second preview found no work, and rollback restored the original bytes. The [migration walkthrough](../audit-and-repair.md#migrating-legacy-never-policies) covers running this workflow on a separate vault.

The title query retained the role ID in both searches. Compared with the pre-N4 fixture baseline, the keyword response fell from 355 to 252 bytes and the semantic response from 1,424 to 807 bytes. The semantic response included zero of the three sensitive body markers previously returned. Unrelated summaries can still appear.

**Local follow-up, pending review.** Editing a record after indexing could leave its archived summary in a duplicate suggestion. The guard now checks the current Markdown record for visibility and project scope. Regression coverage includes archived, expired, moved, and valid matches. A compiled MCP test confirmed that an active duplicate blocks a save and an archived one permits it without disclosing its summary.

## What the code did before N4

| Area | Pre-N4 behavior | Where |
|---|---|---|
| Policies | `automatic`, `on_request`, `never` | `src/memory-schema.ts` |
| Defaults | `normal` gives `automatic`, `personal` gives `on_request`, `confidential` and `restricted` give `never` | `defaultInjectionPolicy` |
| Fail closed | An unknown policy value resolves to `never`. An unknown sensitivity resolves to `restricted` | `resolveMemorySchema` |
| MCP visibility | `request` visibility already admits `automatic` and `on_request` and excludes `never`. `get_memory` checks the same rule | `isMemoryVisible`, `src/tools/get.ts` |
| Vector filter | `injectionPolicy != 'never'` for request, `= 'automatic'` for prompts | `src/embeddings.ts` |
| Search output | `search_memories` and `similar_memories` return full bodies for every hit | `src/tools/recall.ts`, `src/tools/similar.ts` |
| Credential audit | `sensitive-content` action sets `restricted` plus `never` | `src/audit.ts` |
| Extraction | Prompt and validator forbid making `injection_policy` less restrictive | `src/extract.ts`, `src/extraction-actions.ts` |

Agents could already read `on_request` personal records without a prompt. N4 had three goals.

1. Retire `never` and migrate existing records.
2. Make deliberate search compact first, so a title lookup does not load unrelated bodies.
3. Prove both with a baseline comparison and a functional harness.

## Settled decisions

| # | Decision |
|---|---|
| D1 | Map every `never` record to `on_request`, `restricted` included. The preview lists `restricted` records separately for visibility. No extra confirmation gate. |
| D2 | The `sensitive-content` audit action writes `restricted` plus `on_request`, stays review-required, and its text tells the user and the model that the body is agent-retrievable. |
| D3 | An unreadable or legacy `never` policy resolves to `on_request` on read, never rewritten on read. This removes a limitation: a malformed policy used to hide a record from agents, and now the agent can read it. It still never enters automatic prompts. Unknown sensitivity still resolves to `restricted`. |
| D4 | Writes that pass `never` are rejected with a message naming `on_request`. Old files and old audit plans still read. |
| D5 | `search_memories` and `similar_memories` return compact hits by default. `include_content` (default false) restores bodies. |
| D6 | `confidential` and `restricted` default to `on_request`. |
| D7 | `on_request` to `automatic` stays blocked for extraction and dream. Audit and repair can fix it with review. |

Backfill rules from the memory-enhancements plan apply to WP-B: provenance source `backfill:N4`, snapshot and rollback, rehearse on a copied vault, never hard delete, and a missing policy means legacy, not invalid.

## Original work packages

**Shared contract (fixed now so packages can run in parallel).** `src/memory-schema.ts` exports `MEMORY_INJECTION_POLICIES = ['automatic', 'on_request']`, `LEGACY_NEVER = 'never'`, and `normalizeInjectionPolicy(value)` which maps `never` to `on_request`. WP-A owns this file. Other packages import from it and must not edit it.

### WP-A: schema, visibility, writers

- Retire `never` in `memory-schema.ts`, `isMemoryVisible`, `defaultInjectionPolicy`, `isInjectionPolicyRelaxation` (D3, D6, D7).
- `vault.ts` validation and repair patches reject `never` on write (D4). Reads normalize.
- `embeddings.ts`: drop the `!= 'never'` filter. Treat a stale index row holding `never` as `on_request`. Bump the index schema marker so rows rebuild. Keep the LanceDB path hardening untouched.
- `remember`, `update`, CLI `--injection-policy`, extraction prompt and validator, `audit.ts` `sensitive-content` (D2) updated to the two-value enum.
- Update unit tests that reference `never` (listed by grep: `memory-schema`, `vault`, `embeddings`, `audit`, `audit-llm`, `audit-verify`, `extraction-actions`).

**Done when:** type-check, lint and tests pass. A file containing `never` loads as `on_request` and is not rewritten.

### WP-B: migration as an audit plan

- New audit action `policy-migration`: one action per `never` record, `patch: { injection_policy: 'on_request' }`, before and after state recorded, review required.
- Preview command prints counts by sensitivity, lists `restricted` records separately (D1), and shows no bodies. Reuse the existing analyze, plan, apply and rollback flow in `audit-*.ts`. Do not add a new snapshot mechanism.
- Repeat run finds nothing to do. Interrupted apply resumes. Rollback restores `never` from the recorded before state, which requires the apply path to be able to write the legacy value for rollback only.
- Dream and `audit run` must not auto-apply this action.

**Done when:** tests cover old vault, mixed vault, repeat migration, rollback, partial failure, and index rebuild after apply.

### WP-C: compact-first retrieval

- Change `recall.ts` and `similar.ts` to compact output with `include_content` (D5). Hits still count as accesses only when a body is delivered.
- `list_memories` and `get_memory` unchanged apart from the policy enum.
- Tool descriptions say how to fetch a body. Keep personal data out of descriptions.
- Update `read-tools.test.ts` and add cases: compact default, opt-in content, scope and lifecycle checks identical across search, similar, list, get and `near-duplicates`.
- Diagnostic logs stay free of personal content. Add a test that scans log output.

**Done when:** a title query returns the role record summary and no healthcare or compensation text.

### WP-D: documentation

- `privacy.md` policy table, `mcp-tools.md`, `memory-management.md`, `audit-and-repair.md`, `cli.md`, `installation.md` if it mentions policies.
- A decision record in `docs/decisions` for D1 to D7 once you decide.
- Tracker: N4 status and a delivered note. Link the migration walkthrough.
- No em dashes. Check internal links.

### WP-E: functional harness (baseline first)

- Start now, before any package merges. Capture a baseline against current `main` into `scripts/n4-harness/baseline.json`: response size and returned ids for title lookup, benefits comparison, and a personal save and recall, over a synthetic vault with healthcare, compensation, role, and `never` records.
- Drive the built CLI and the MCP server over stdio in a throwaway `HOME`. No network, keyword plus deterministic embeddings.
- Scenarios: save and recall a personal fact with no confirmation step. Title lookup returns the role summary and no unrelated body. Benefits comparison fetches the needed bodies through `get_memory`. Old vault migration preview, apply, repeat, rollback. Index rebuild matches Markdown scanning for both retrieval paths. Sentinel strings for sensitive fixtures never appear in output they should not.
- Add `pnpm harness:n4` and a README like the N3 one. Report size and recall deltas against baseline.

## Original sequence and risks

1. You settle D1 to D7.
2. WP-E baseline runs first (read-only against `main`).
3. WP-A, B, C, D run in parallel on the shared contract. B and C are the likeliest to conflict with A in tests, so the advisor merges A first.
4. Advisor merges, runs lint, type-check, the full suite and `pnpm harness:n3` plus `pnpm harness:n4`, reviews for scope creep, applies fixes, and returns a brief.
5. You review. Commits are atomic, one per package, proposed by the advisor.

Highest risk: D1 and D5. D1 widens what an agent can read. D5 changes the response shape for existing MCP clients.

## Out of scope

N5 session revisions, N7 autonomous removal rules, loosening the selector candidate cutoffs, and any change to automatic prompt injection eligibility.

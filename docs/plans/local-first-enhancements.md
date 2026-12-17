# Nexus enhancement plan

Draft for review · December 17, 2026 · Baseline `main` at `7ac9b74` · N1 and N2 landed at `383358a`

## Product direction

Nexus is a personal memory store for local use. Keep the interface open to additional clients and future uses. A person should be able to install Nexus, store a fact, correct it, and understand when it will surface again from the local CLI alone.

## Agreed design decisions

| Decision | Outcome |
|---|---|
| Personal access | Agents can retrieve both `automatic` and `on_request` memories. Only the former qualify for automatic injection. Retire `never`. |
| Setup | Interactive setup with unattended flags. Support GitHub Copilot as an LLM provider independently of the client. |
| Memory maintenance | Create, deduplicate, update, merge, supersede, and delete autonomously. Adjust priority as evidence changes. |
| Retrieval | The LLM chooses useful context from combined keyword and semantic matches. Nexus enforces one shared token budget and can leave it partly or entirely unused. |

Implementation details, sequencing, and migration choices below are proposals.

## What success looks like

Use one scenario to test the entire product. Save a fictional employer and title, then add unrelated personal records. Ask for the title. Correct the employer without changing the title. Ask again in the same session and then in a second client.

Both clients should give the current answer. The first client should receive the correction once. Neither answer should require reading unrelated personal details. The owner should be able to explain each selection locally, including why an older fact disappeared.

## Architecture

Keep Markdown authoritative and the vector index rebuildable. Put shared decisions in ordinary TypeScript functions. Introduce an interface where the CLI, hooks, and MCP already need the same behavior. Defer a plugin framework, remote storage, and multi-user permissions until a concrete use case establishes their requirements.

~~~mermaid
flowchart TD
    CLI[Local CLI] --> Core[Shared memory operations]
    MCP[MCP server] --> Core
    Hooks[Client hooks] --> Core
    Core --> Read[Select and explain]
    Core --> Write[Maintain memory and priority]
    Core --> Care[Review and maintain]
    Read --> Vault[Local Markdown vault]
    Read --> Index[Rebuildable index]
    Write --> Vault
    Care --> Vault
~~~

Clients translate inputs, supply session and project context, and render results. The shared operations own eligibility, ranking, revision checks, and write rules. Keep existing vault locking, provenance, and index refresh paths. Host settings, transcript parsing, and hook installation belong to the client integration.

Local save, keyword recall, correction, and inspection must work without a model credential. Explain which optional features download a model or send transcript content to a configured provider. A missing optional dependency should produce an actionable status for that feature.

## Delivery order

Each row is independently reviewable. Update the tracker and relevant user documentation with each change.

| ID | Deliverable | Depends on | Effort | Status |
|---|---|---|---|---|
| N1 | Protect existing setup | None | Small | Landed |
| N2 | Correct the documentation and navigation | None | Small | Landed |
| N3 | Select and inspect context under one budget | None | Large | Landed (recall follow-up open) |
| N4 | Focus personal recall on relevant facts | N3 | Medium | In review |
| N5 | Resend corrected facts once | N3 | Small | Landed |
| N6 | Generate reference inventories | N2 | Medium | Proposed |
| N7 | Autonomous memory lifecycle | N4, N5 | Large | Direction agreed |
| N8 | Interactive setup, diagnosis, and maintenance | N1, N6 | Medium | Setup direction agreed |
| N9 | Add GitHub Copilot for LLM tasks | Shared configuration with N8 | Medium | Capability agreed |

Start with N1 because setup can discard existing configuration. N2 can proceed alongside it. Capture the N3 baseline before introducing model selection. Use the existing provider first and extend the same interface in N9. N4 and N5 can then proceed independently. Reassess the [tooling and graph backlog](tooling-and-graph-enhancements.md) after N5, especially features that add injection triggers.

## N1. Protect existing setup

Two faults reproduced at baseline. Running the Git configuration helper in a disposable repository replaced its existing hook path. Migrating a group containing a legacy Nexus command and a sibling command dropped both.

- Remove the implicit Git configuration call from `init`. Give contributors an explicit repository setup command that checks the target and reports conflicting hook paths.
- In `src/setup.ts`, match the Nexus executable and arguments narrowly. Replace only the obsolete entry. Preserve sibling order, matchers, unrelated settings, and existing current commands.
- Validate settings before writing, stage replacement files, and report recovery steps after partial failure. Existing overwritten paths cannot be inferred reliably.

**Acceptance.** Run the actual CLI against temporary settings and repositories with absent, local, and inherited hook paths. Verify two consecutive runs leave Git settings untouched, preserve mixed groups, and install each intended command once. Include a moved binary, malformed settings, and a failed write. Existing files must remain recoverable.

## N2. Give each topic one home

First correct the existing pages in place. Keep published paths working while navigation changes. Add a short documentation index organized by what the reader wants to do.

| Reader task | Authoritative location | Change |
|---|---|---|
| Try Nexus | README | Show a local save and recall, then link to optional integrations |
| Install or troubleshoot | Installation | Explain the five commands across three Claude events, background repairs, auth precedence including `apiKeyHelper`, and verification |
| Understand memory | Memory management | Remove the retired top-three pool and document core cards, scope, budget, session reuse, and validation |
| Understand disclosure | Privacy guide | Explain sensitivity defaults, explicit policy overrides, automatic injection, tool searches, exact reads, and provider calls |
| Operate the vault | Audit, dreaming, recovery guides | Link preview, review, snapshot, restore, and hard-delete behavior from one maintenance entry point |
| Look up an interface | CLI, MCP, configuration references | Add missing commands, `move_memory`, `supersede_memory`, lifecycle fields, and duplicate handling |
| Understand design | Architecture and decisions | Describe ownership and data flow. Link to the command reference for flags |
| Track work | Plans index | Separate active work, deferred decisions, and completed plans. Reconcile the E0 through E10 header with its completed tracker |

**Acceptance.** A fresh reader can follow the local workflow and identify every optional external call. Check internal links and anchors, run examples in a disposable vault, and verify the 13 baseline MCP tools against the registry. Preserve historical rationale and outstanding measurement work when archiving plans.

## N3. Select and explain context under one token budget

**Agreed.** Combine keyword and semantic matches. Let the LLM decide which facts are worth including and how much detail each needs. Stop when another item adds little value, even when space remains. A single source may supply every selected memory. There is no required result count or quota per source.

**Delivered (2026-12-17).** Shared candidate gathering, `runSelection` with the model selector behind `NEXUS_CONTEXT_SELECTOR=llm` (3 second abort, no retries, short handles, local fallback with a recorded reason), the `~/.nexus/selections.jsonl` log, `inspect-injection --replay` and `--simulate` (read-only), the recalibrated token estimator, and a 2,200 token default budget. The functional harness (`pnpm harness:n3`) runs 21 scenarios. On the 30-query synthetic eval, llm plus semantic reached precision 0.92, recall 0.47 and 1.00 on irrelevant queries, against 0.48, 0.45 and 0.20 for local ranking.

**Open follow-up.** Recall is bound by candidate generation: 42 of 68 gold memories were never offered, because of the hard-coded 0.5 semantic cutoff and the keyword relevance floor. Decision needed: relax both when the selector is on. Tradeoff: more summaries, including sensitive ones, reach the provider. Summary-to-full upgrade and correction resend move to N5.

**Proposed implementation**

1. Extract one selection path from `context` and `inspect-injection`. Capture the baseline first. Apply scope, lifecycle, visibility, relevance, citation, and session checks before model selection. Deduplicate by canonical ID and retain both match signals. Bound internal search work independently of the output budget. Preserve explicit result limits for standalone search callers.
2. Account for standing instructions, headings, and citation warnings within the same injection budget. Give the selector the remaining allowance and a compact list of eligible IDs, summaries, relevance signals, and costs for brief and full versions. Keep the candidate list out of the user conversation.
3. Ask the configured LLM for ordered IDs and a choice of full text, stored summary, or omission. Accept an empty selection. Render only validated vault content. Reject unknown, duplicate, stale, or ineligible IDs. Recount the final block and downgrade or drop lower-priority items until it fits. Never add weak matches to fill remaining space.
4. Use the target tokenizer where available. Label estimates when exact counting is unavailable. The current four-characters-per-token approximation can undercount code and multilingual text. Test a conservative fallback against representative tokenizers.
5. If the provider is unavailable, times out, or returns unusable output, use local ranking with the same relevance checks and budget. Record the fallback reason. Measure model input cost and added latency separately from delivered tokens. Document which query and candidate details reach the configured provider.
6. Let inspection replay a recorded selection against matching revisions and session state. Label fresh simulations separately because model choices may vary. Report included and omitted IDs, representation, token use, and unused allowance. Keep inspection read-only. Record access and session updates only for delivered items.

**Acceptance.** Exercise the CLI and hook with a deterministic model fixture. An irrelevant query selects zero memories. A title lookup selects one despite spare capacity. A broad request can select more than five useful hits from a single source. A mixed query emits each ID once. Test tight budgets, oversized model selections, malformed responses, provider failure, partial citation warnings, and session repeats. Verify the final rendered block fits, replay matches delivery, and inspection leaves access and session state untouched.

## N4. Focus personal recall on relevant facts

Status: implemented, in review. The [work plan](n4-work-plan.md) holds the settled decisions and work packages. The [decision record](../decisions/n4-injection-policies.md) gives the rationale.

**Agreed.** Agents store and retrieve personal information as needed for the task. There is no confirmation step. Two policies remain: `automatic` and `on_request`. An agent can deliberately retrieve either one. Only `automatic` records qualify for prompt injection. `never` is retired. Apply the autonomous removal rules in N7.

**Migration.** Map every legacy `never` record to `on_request`, `restricted` included. The preview lists `restricted` records separately and shows no bodies. A legacy or unreadable policy reads as `on_request` without a rewrite. Migration is an audit action with snapshot and rollback, and neither `audit run` nor `dream` applies it. Preserve IDs and sensitivity labels. Defaults for `confidential` and `restricted` become `on_request`. Test old vaults, repeat migration, rollback, and index rebuilds against both retrieval paths.

**Behavior.** Automatic prompt injection stays separate from deliberate agent searches. `search_memories` and `similar_memories` return compact hits by default, and `include_content` restores bodies. The agent fetches the bodies it needs with `get_memory`. Apply scope and lifecycle checks the same way across search, similar, list, get, and near-duplicate suggestions. Keep diagnostic logs free of personal content.

**Acceptance.** Save and recall a personal fact through MCP without a confirmation step. A title lookup answers from the role record without loading unrelated healthcare or compensation bodies. A benefits comparison lets the agent retrieve the relevant personal details directly. Compare response size and recall against baseline.

## N5. Detect edits within a session

Status: landed 2026-12-17. The [work plan](n5-work-plan.md) holds the settled decisions and work packages. The [decision record](../decisions/n5-session-delivery.md) gives the rationale.

**Delivered.** Session state records the delivered form and revision per id. A correction is resent once with an update marker. A summary upgrades to full text once and never downgrades. Legacy ID-only state refreshes each id once under the normal budget. Per-session lock files merge concurrent saves. `pnpm harness:n5` passes all ten scenarios, and a manual hook run against the rebuilt CLI delivered an in-place correction once with the update marker.

Before N5, session state stored only memory IDs, so an in-place correction kept its ID and was suppressed for the rest of that session.

- Track the last delivered revision per ID using a deterministic digest of meaningful content and summary. Exclude access counters, timestamps, and decay. Recheck visibility on every selection. N3 already stores a `revision` for each offered memory in the selection log (`revisionOf` in `src/context-selector.ts`); reuse it.
- Track the delivered form (`full` or `summary`) per ID. A summary-only delivery currently suppresses the full body for the rest of the session. Observed live during N3 verification: a title-and-employer request received only the summary "Job title: ...", which omitted the employer, and the full text was then suppressed. Allow a later selection to upgrade a summary to the full text once, and never downgrade a delivered full body.
- Read existing ID-only sessions. Treat unknown revisions as eligible for one refresh. Record revisions only for delivered items. Merge concurrent updates without losing other delivered IDs.
- Preserve card hashing and reset behavior. Explain that earlier text remains in the conversation and mark a replacement clearly.

**Acceptance.** Deliver a record, update its employer, and repeat the query twice. Deliver the correction exactly once. Deliver a summary, then request detail the summary lacks and receive the full text once. Repeat with a summary-only edit, a metadata-only touch, a budget omission, a policy restriction, a session reset, and an old state file.

## N6. Keep references synchronized

Generate command names, options, defaults, tool names, required fields, and enums from the Commander and MCP definitions. Keep workflows, tradeoffs, and examples handwritten. Expose registries without starting the server or touching a vault. Validate tool descriptions against handler behavior where input schemas omit runtime constraints.

**Acceptance.** Two generations produce identical output. A fixture adding a command or changing an argument fails the documentation check until regenerated. Run the check alongside link validation in CI.

## N7. Maintain context autonomously

**Agreed.** The harness gathers and recalls context. Nexus prioritizes useful knowledge, deprioritizes weak evidence, and removes incorrect or conflicting information. All six operations run without per-change approval.

| Operation | Proposed rule |
|---|---|
| Create | Save a new durable fact in the applicable scope. |
| Deduplicate | Reuse the canonical record. Count independent corroboration once per source. |
| Update | Correct a fact in place, preserving unrelated details and its ID. |
| Merge | Consolidate complementary claims about the same subject and scope. Preserve evidence, references, and the stricter disclosure policy. |
| Supersede | Retain a historically true predecessor when a fact changes over time. Recall the successor for current queries. |
| Delete | Remove a disproven or invalid conflicting claim from active storage and indexes. If a record contains other valid facts, update only the affected claim. |

**Proposed conflict handling.** Compare subject, project, and effective dates first. A project preference may legitimately override a global preference. An explicit correction outweighs an older inference. If evidence cannot resolve a genuine conflict, mark the disputed claims contested, withhold them from automatic injection, and reevaluate when new evidence arrives. Record the reason and continue processing independently.

**Priority.** Reuse existing relevance, confidence, decay, and validated-use signals. Promote confirmed useful context and lower priority after stale or negative feedback. Retrieval alone does not establish truth. Reserve deletion for invalidated knowledge. Apply the same rules to MCP writes, transcript extraction, and background maintenance.

**Recovery.** Recheck revisions under lock. Journal each action and its evidence, maintain recoverable snapshots, and reconcile derived facts, links, session state, and the vector index. Make retries idempotent and prevent older transcripts from restoring a rejected claim.

**Acceptance.** Replay all six operations in a synthetic vault without prompts. Correct an employer while preserving the title, distinguish conflicting dates from conflicting facts, and keep valid project overrides. Verify ranking before and after feedback. Test concurrent edits, missing vectors, interrupted merges, rollback, and replay after deletion. Check that a second client sees the same current facts.

## N8. Separate setup, diagnosis, and maintenance

Deliver in three small changes. Validate each through the public CLI.

1. **Interactive setup.** In a terminal, have `nexus init` detect installed harnesses and let the owner choose any combination or local-only use. Offer existing settings as defaults on reruns. Select the LLM provider independently, showing which data leaves the machine. Preview changes before applying. Support explicit flags for unattended installs. Preserve existing scripted behavior during migration and never wait for input without a terminal. Test cancellation, reruns, and mixed installations.
2. **Diagnosis.** Add read-only `doctor` checks for vault access, indexing, client wiring, credential source, extraction backlog, and recent errors. Make live provider verification explicit. Redact credentials and transcript text.
3. **Maintenance.** Run N7 autonomously through the audit engine. Offer optional preview, history, and rollback using existing snapshots and journals.

**Acceptance.** A local-only user completes the example without client configuration. Installing or repairing one integration preserves the other. Offline diagnosis succeeds with optional features marked unavailable. Preview leaves source records untouched. Apply, interruption, resume, and rollback reproduce the expected fixture state.

## N9. Support GitHub Copilot for LLM tasks

**Agreed.** Nexus should work with more harnesses and support GitHub Copilot as an LLM option. A user working in Codex or Claude Code should be able to choose Copilot for background processing.

**Proposed design.** Track two independent capabilities. A harness can supply sessions, transcripts, hooks, and MCP access. A provider runs model requests. Record supported capabilities separately for each integration. Evaluate Copilot as a session source and MCP client independently of delivering its LLM support.

1. Replace the direct dependency on `callClaude` in extraction, reflection, and LLM-assisted audit with the request interface used for N3 selection in `src/llm.ts`. Keep current Anthropic and gateway behavior as the compatibility baseline. Preserve local embeddings.
2. Prototype the [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically) using piped input, silent output, and disabled interactive questions. Verify isolated execution without tools, workspace instructions, or recursive Nexus hooks before adopting it. Evaluate the SDK if the CLI cannot provide isolation.
3. Validate each task's response schema before applying changes. Bound runtime and handle missing authentication, unavailable models, quota limits, malformed output, and interrupted runs. Preserve pending work and report the selected provider through `doctor`. Avoid silently switching providers.
4. Document setup and capabilities per harness. Use synthetic transcripts to measure latency, output quality, and request volume before enabling background processing.

**Acceptance.** Run selection, extraction, reflection, and assisted audit through both providers with synthetic fixtures. Exercise a Codex transcript processed by Copilot without Anthropic credentials. Verify failures leave the vault consistent and retries avoid duplicates. Check that provider calls trigger no additional extraction or tools. Run a separate authenticated smoke test with synthetic data before declaring Copilot support.

## Verification and release

Use synthetic vaults, isolated settings, temporary Git repositories, and deterministic embeddings. Drive the CLI and MCP through their normal entry points. Capture a baseline before N3 for relevant IDs returned, unrelated sensitive fields disclosed, response size, injected tokens, and warm and cold latency. Record the fixture set and build revision with each comparison.

Require zero unintended settings changes, zero unrelated personal bodies in the role lookup, and exact replay parity for matching selection and session inputs. Investigate every lost expected result. Review observed latency and token changes before setting performance thresholds.

Run the existing test, type-check, and lint scripts for each implementation change. Verify upgrades from a pre-change vault and session. Keep previous readers usable during migration. Roll back client changes independently of vault data. Review each implementation before committing.

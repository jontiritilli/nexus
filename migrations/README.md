# Vault migrations

This directory contains dated, vault-specific migrations. They are historical maintenance tools, not runtime features or general-purpose deduplication.

## Safety contract

When an AI agent uses or modifies a migration:

1. Read the entire migration and inspect every hardcoded file it references.
2. Treat cluster manifests as reviewed assertions about specific memories. Never add files based only on filename, shared tags, or vector similarity.
3. Preserve dry-run as the default. Destructive behavior must require `--apply`.
4. Compute every keeper, merge, deletion, and content rewrite before writing anything. The apply phase must execute exactly the printed plan.
5. Run against a disposable fixture first, including a losing cluster member with a `## Related` section.
6. Run against the live vault without `--apply` and present the complete plan to the user.
7. Do not apply to the live vault without explicit approval for that exact dry-run output.
8. Rebuild the vector index after changing memory files or IDs.
9. After applying, rerun the migration in dry-run mode and verify it proposes no remaining changes.

## July 2026 retrieval-integrity migration

Preview:

```bash
pnpm tsx migrations/2026-07-retrieval-integrity-cleanup.ts
```

Apply only after reviewing and approving the preview:

```bash
pnpm tsx migrations/2026-07-retrieval-integrity-cleanup.ts --apply
```

The `clusters` array is a curated manifest of duplicate memories discovered during the retrieval-integrity investigation. `richest` retains the largest stripped body; `newest` retains the most recently modified original file. The script merges content and metadata (including a union of all member tags, keeper's order first), deletes losing files, strips legacy wiki-link sections, flags large memories, and rebuilds LanceDB. Missing cluster members and single-member clusters are reported as skip lines rather than silently dropped.

## Prompt for an AI agent

> Review `migrations/README.md` and the entire dated migration before acting. Inspect every file named in the cluster manifest and explain why each group is truly duplicative, which keeper policy applies, and what unique facts will be preserved. Run the migration against a disposable fixture, then run it against the live vault in dry-run mode. Show me the exact deletion, merge, stripping, and large-memory plan. Do not use `--apply`, modify live vault data, or broaden any cluster until I explicitly approve the displayed plan. If you modify the migration, rerun tests, type-check, fixture verification, and the live dry-run.

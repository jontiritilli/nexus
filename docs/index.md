# Nexus documentation

## Set up and use Nexus

| Task | Start here |
|---|---|
| Try a local save and search | [Quick start](../README.md#quick-start) |
| Install the CLI, configure Claude Code, or update a checkout | [Installation](installation.md) |
| Find the active credential and check a gateway | [Credential precedence](installation.md#resolution-order) and [troubleshooting](installation.md#troubleshooting) |
| Connect an MCP client or process a Codex session | [MCP registration](installation.md#register-the-mcp-server) and [Codex transcripts](memory-management.md#codex-transcripts) |
| Check what reaches a model | [Privacy](privacy.md) |
| Look up commands, flags, or tool inputs | [CLI](cli.md) and [MCP tools](mcp-tools.md) |

## Understand recall

- [Architecture](architecture.md) describes the vault, project scope, and vector index.
- [Memory management](memory-management.md) explains ranking, reinforcement, and aging.
- [Context injection](memory-management.md#context-injection) explains how core cards, citations, session history, and token limits affect a prompt.

## Maintain and recover a vault

1. Check `nexus status --stale-details` for retention decisions and
   `nexus dream log` for [background maintenance](dreaming.md).
2. [Preview and review audit findings](audit-and-repair.md#reviewing-a-plan).
   Use [the repair playbook](audit-and-repair.md#repair-playbook) for changes requiring manual edits.
3. [Apply reviewed changes](audit-and-repair.md#applying). Nexus records a
   snapshot and journal. Use the [audit rollback procedure](memory-management.md#5-retroactive-audit-and-migration)
   with the apply report if you need to restore that snapshot.
4. For a move or backup, see [portability and rebuild](architecture.md#portability-and-rebuild).
   Check the [prune rules](memory-management.md#6-prune-floor) before running
   `nexus prune`. It permanently deletes eligible memories outside the audit rollback process.

## Contribute

See [contributor setup](installation.md#contributor-setup) and the
[plan index](plans/index.md) for ongoing work, deferred issues, and historical decisions.

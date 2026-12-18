#!/usr/bin/env node
import { InvalidArgumentError, program } from 'commander';
import { spawn, spawnSync } from 'child_process';
import { createInterface } from 'node:readline/promises';
import { join, relative, resolve } from 'node:path';
import { resolveAuth } from '../auth.js';
import { registerAuthCommands } from './auth-commands.js';
import {
  initVault,
  saveMemory,
  searchMemories,
  listMemories,
  getMemory,
  deleteMemory,
  pruneMemories,
  applyFeedback,
  decayAllMemories,
  getPruneMaintenanceStatus,
  assessPruneEligibility,
  loadConfig,
  type ScoreBreakdown,
  getVaultPath,
  touchMemory,
  moveMemory,
  supersedeMemory,
  type Memory,
  type MemoryType,
  type Tier,
} from '../vault.js';
import {
  isMemoryInjectionPolicy,
  isMemorySensitivity,
  type MemoryInjectionPolicy,
  type MemorySensitivity,
} from '../memory-schema.js';
import {
  embed,
  searchSimilar,
  rebuildIndex,
  upsertMemoryEmbeddings,
} from '../embeddings.js';
import { migrate } from '../migrate.js';
import { saveEpisode, listEpisodes, getEpisode } from '../episodes.js';
import { reflect } from '../reflect.js';
import { extract, findCodexTranscript, getExtractionHealth } from '../extract.js';
import { exportVault, importVault } from '../export.js';
import { prepareClaudeHooks, checkTokExtraction } from '../setup.js';
import { recordInjection, readMetrics, summarize, sparkline } from '../metrics.js';
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  estimateTokens,
  filterByCitations,
  mergeSemanticHits,
} from '../context.js';
import { createCitationChecker } from '../citations.js';
import { gatherCandidates, signalsFor } from '../select-context.js';
import { revisionOf, runSelection } from '../context-selector.js';
import { REFRESH_MARK, UPGRADE_MARK, deliveryMark, planDelivery, recordDelivery, withoutFailedUpgrades } from '../session-delivery.js';
import { appendSelection, newSelectionId, readSelection } from '../selection-log.js';
import { replaySelection } from '../selection-replay.js';
import { SELECTOR_CANDIDATE_LIMIT, SELECTOR_ENV, type SelectionRecord } from '../selection-types.js';
import { activeCards, cardPath, readCard, seedCard, writeCard } from '../cards.js';
import { formatInspection, type InspectionResult } from './inspect-injection.js';
import { checkDreamGate, readDreamRuns, resolveDreamConfig, runDream, type DreamRun } from '../dream.js';
import { BUILD_INFO, RUNTIME_VERSION } from '../version.js';
import { analyzeVault } from '../audit.js';
import { requestLlmAuditSuggestions } from '../audit-llm.js';
import { verifyHistoricalRetrieval } from '../audit-verify.js';
import { AUDIT_ACTION_TYPES, readAuditPlan, writeAuditPlan } from '../audit-plan.js';
import { runAudit } from '../audit-run.js';
import {
  analyzePolicyMigration,
  formatPolicyMigrationPreview,
  rehearsePolicyMigration,
  summarizePolicyMigration,
} from '../audit-policy-migration.js';
import {
  hashCard,
  loadSessionInjections,
  pruneSessionInjections,
  resetSessionInjections,
  saveSessionInjections,
} from '../session-injections.js';
import { auditPlansDir, choosePlanPath, cleanAuditPlans, parseAge } from '../audit-plans.js';
import { describeAction, describeActionBody, walkAuditPlan } from '../audit-walk.js';
import {
  applyAuditPlan,
  auditArtifactPaths,
  getAuditMaintenanceStatus,
  reviewAuditPlan,
  rollbackAuditApply,
} from '../audit-apply.js';
import {
  deriveProjectFromCwd,
  normalizeProjectId,
  projectFromHookInput,
  sameProject,
} from '../project.js';

const BANNER = `
\x1b[36m __   __     ______     __  __     __  __     ______
/\\ "-.\\ \\   /\\  ___\\   /\\_\\_\\_\\   /\\ \\/\\ \\   /\\  ___\\
\\ \\ \\-.  \\  \\ \\  __\\   \\/_/\\_\\/_  \\ \\ \\_\\ \\  \\ \\___  \\
 \\ \\_\\\\"\\_\\  \\ \\_____\\   /\\_\\/\\_\\  \\ \\_____\\  \\/\\_____\\
  \\/_/ \\/_/   \\/_____/   \\/_/\\/_/   \\/_____/   \\/_____/\x1b[0m
\x1b[2m    cognitive memory vault · v${RUNTIME_VERSION}\x1b[0m
`;

export function parseUnitFloat(value: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new InvalidArgumentError('must be a number between 0 and 1');
  }
  return number;
}

function parsePositiveInt(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new InvalidArgumentError('must be a positive integer');
  }
  return number;
}

function printBanner() {
  console.log(BANNER);
  console.log('  Usage: nexus <command> [options]\n');
  console.log('  Commands:');
  const maxName = Math.max(...program.commands.map((c) => c.name().length));
  for (const cmd of program.commands) {
    const name = cmd.name().padEnd(maxName + 2);
    console.log(`    ${name} ${cmd.description()}`);
  }
  console.log('');
  console.log('  Run \x1b[1mnexus <command> --help\x1b[0m for details');
  console.log('');
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    let buffer = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk: string) => {
      buffer += chunk;
    });
    process.stdin.on('end', () => resolve(buffer));
  });
}

function printMemory(m: any, verbose = false) {
  if (verbose) {
    console.log(`\n## ${m.id}`);
    console.log(
      `Type: ${m.type} | Tier: ${m.tier || 'global'}${m.project ? `/${m.project}` : ''} | Tags: ${m.tags.join(', ') || 'none'} | Weight: ${m.weight}`,
    );
    console.log(
      `Created: ${m.created} | Last accessed: ${m.last_accessed || '—'} | Access count: ${m.access_count ?? 0}`,
    );
    console.log(
      `Schema: v${m.schema_version} | Status: ${m.status} | Sensitivity: ${m.sensitivity} | Injection: ${m.injection_policy}`,
    );
    if (m.summary) console.log(`Summary: ${m.summary}`);
    if (m.supersedes?.length) console.log(`Supersedes: ${m.supersedes.join(', ')}`);
    if (m.evidence_refs?.length) console.log(`Evidence: ${m.evidence_refs.join(', ')}`);
    console.log(`\n${m.content}`);
  } else {
    const tier =
      m.tier === 'project' && m.project ? `project/${m.project}` : 'global';
    console.log(
      `  ${m.id.padEnd(40)} [${m.type}/${tier}/${m.status}] ${m.summary || m.content.split('\n')[0].slice(0, 50)}`,
    );
  }
}

export function runCli() {
  program
    .name('nexus')
    .description('Cognitive memory vault CLI')
    .version(RUNTIME_VERSION, '-V, --version');

  program.addHelpCommand(false);
  program.helpOption('-h, --help', 'Show help');

  program.on('command:*', (operands) => {
    console.error(`\x1b[31mUnknown command: ${operands[0]}\x1b[0m\n`);
    console.error(`Run \x1b[1mnexus --help\x1b[0m for available commands.`);
    process.exit(1);
  });

  program
    .command('init')
    .description('Initialize the Nexus vault and config')
    .option('--vault <path>', 'Vault path (default: ~/obsidian/nexus)')
    .action(async (opts) => {
      const { result, changes } = await prepareClaudeHooks();
      const { vaultPath, created } = await initVault(opts.vault, changes);
      console.log(
        `${created ? 'Created' : 'Initialized'} vault at: ${vaultPath}`,
      );

      const { injected, skipped } = result;
      for (const label of injected) console.log(`  ✓ Injected hook: ${label}`);
      for (const label of skipped)
        console.log(`  · Skipped (already present): ${label}`);

      // Warn if a competing memory extractor (tok) is enabled
      try {
        const tokExtracting = await checkTokExtraction();
        if (tokExtracting) {
          console.warn('\nWarning: tok memory extraction is enabled. Run `tok memory extraction false` to disable it — Nexus should own memory extraction. See docs/decisions/memory-ownership.md.');
        }
      } catch {
        // silent — tok not installed or check failed
      }

      // Hooks are now installed, but extraction is a silent no-op without
      // credentials. Surface that here rather than letting it fail in a log.
      const initAuth = await resolveAuth();
      if (initAuth.kind === 'none') {
        console.log('\nNext step — authenticate (extraction does nothing without this):');
        console.log('  nexus auth login          # use your Claude subscription');
        console.log('  # or: export ANTHROPIC_API_KEY=sk-ant-api03-...');
      } else {
        console.log(`\n  ✓ Credentials found (${initAuth.source})`);
      }

      console.log('\nNext step — register the MCP server:');
      console.log('  claude mcp add nexus -- nexus --mcp');
      console.log('\nThen restart Claude Code for hooks to take effect.');
    });

  program
    .command('add <content>')
    .description('Save a new memory')
    .option(
      '-t, --type <type>',
      'Memory type: preference|pattern|context|style',
      'preference',
    )
    .option('--tier <tier>', 'Tier: global|project', 'global')
    .option('--project <project>', 'Project name (required when tier=project)')
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--title <title>', 'Short title for ID generation')
    .option('--weight <weight>', 'Importance 0-1', parseUnitFloat, 0.5)
    .option('--confidence <confidence>', 'Confidence 0-1', parseUnitFloat, 1.0)
    .option('--summary <summary>', 'Concise retrieval summary')
    .option('--sensitivity <level>', 'Sensitivity: normal|personal|confidential|restricted')
    .option('--injection-policy <policy>', 'Injection: automatic|on_request')
    .option('--observed-at <timestamp>', 'When this fact was observed')
    .option('--valid-from <timestamp>', 'Earliest validity timestamp')
    .option('--expires-at <timestamp>', 'Expiry or review timestamp')
    .option('--evidence <refs>', 'Comma-separated evidence references')
    .action(async (content, opts) => {
      if (opts.sensitivity && !isMemorySensitivity(opts.sensitivity)) {
        throw new Error('Invalid sensitivity.');
      }
      if (opts.injectionPolicy && !isMemoryInjectionPolicy(opts.injectionPolicy)) {
        throw new Error(opts.injectionPolicy === 'never'
          ? 'Injection policy "never" is retired. Use "on_request".'
          : 'Invalid injection policy.');
      }
      const memory = await saveMemory({
        content,
        observer: 'nexus:cli',
        type: opts.type as MemoryType,
        tier: opts.tier as Tier,
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : [],
        title: opts.title,
        weight: opts.weight,
        confidence: opts.confidence,
        summary: opts.summary,
        sensitivity: opts.sensitivity as MemorySensitivity | undefined,
        injection_policy: opts.injectionPolicy as MemoryInjectionPolicy | undefined,
        observed_at: opts.observedAt,
        valid_from: opts.validFrom,
        expires_at: opts.expiresAt,
        evidence_refs: opts.evidence
          ? opts.evidence.split(',').map((value: string) => value.trim()).filter(Boolean)
          : undefined,
      });
      console.log(
        `Saved: ${memory.id} [${memory.tier}${memory.project ? `/${memory.project}` : ''}]`,
      );
    });

  program
    .command('search <query>')
    .description('Search memories')
    .option('-t, --type <type>', 'Filter by type')
    .option('--tier <tier>', 'Filter by tier: global|project')
    .option('--project <project>', 'Filter by project name')
    .option('-n, --limit <n>', 'Max results', '5')
    .option('-v, --verbose', 'Show full content')
    .option('--why', 'Show score breakdown for each result')
    .action(async (query, opts) => {
      const limit = parseInt(opts.limit);
      const typeFilter = opts.type as MemoryType | undefined;
      const tierFilter = opts.tier as Tier | undefined;

      const kwResults = await searchMemories(query, {
        type: typeFilter,
        tier: tierFilter,
        project: opts.project,
        limit,
        explain: opts.why,
        visibility: 'human',
      });

      const seen = new Set<string>(kwResults.map((m) => m.id));
      const results: Array<(typeof kwResults)[number] & { _source?: string }> = kwResults.map(
        (m) => ({ ...m, _source: 'keyword' }),
      );

      // Vector pass — same path the hook uses
      try {
        const vaultPath = await getVaultPath();
        const allMems = await listMemories({ visibility: 'human' });
        const queryVec = await embed(query);
        const hits = await searchSimilar(vaultPath, queryVec, {
          limit: Math.max(limit * 10, 50),
          project: opts.project,
          visibility: 'human',
        });
        const memMap = new Map(allMems.map((m) => [m.id, m]));
        const semanticHits = mergeSemanticHits(hits, memMap, seen, 0.5, 'human');
        for (const m of semanticHits) {
          // Apply the same type/tier/project filters the keyword pass used
          if (typeFilter && m.type !== typeFilter) continue;
          if (tierFilter && m.tier !== tierFilter) continue;
          if (opts.project && !sameProject(m.project, opts.project)) continue;
          results.push({ ...m, score: 0, _source: 'semantic' });
          if (results.length >= limit) break;
        }
      } catch {
        // Index not built or unavailable — keyword-only results
      }

      if (results.length === 0) {
        console.log(`No memories found for: "${query}"`);
        return;
      }
      console.log(`${results.length} results for "${query}":`);
      for (const m of results) {
        printMemory(m, opts.verbose);
        if (m._source === 'semantic') {
          console.log('    [vector]');
        }
        const b = (m as { scoreBreakdown?: ScoreBreakdown }).scoreBreakdown;
        if (opts.why && b) {
          console.log(
            `    score: ${m.score.toFixed(3)} = terms:${b.termScore} × weight:${b.weightMul.toFixed(2)} × tier:${b.tierMul.toFixed(1)} × recency:${b.recencyMul.toFixed(3)}`,
          );
        }
      }
    });

  program
    .command('list')
    .description('List all memories')
    .option('-t, --type <type>', 'Filter by type')
    .option('--tier <tier>', 'Filter by tier: global|project')
    .option('--project <project>', 'Filter by project name')
    .option('--tags <tags>', 'Filter by tags (comma-separated)')
    .option('--all', 'Include inactive memories for auditing')
    .option('-v, --verbose', 'Show full content')
    .action(async (opts) => {
      const memories = await listMemories({
        type: opts.type as MemoryType | undefined,
        tier: opts.tier as Tier | undefined,
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : undefined,
        visibility: opts.all ? 'audit' : 'human',
      });
      if (memories.length === 0) {
        console.log('No memories found.');
        return;
      }
      console.log(`${memories.length} memories:`);
      for (const m of memories) printMemory(m, opts.verbose);
    });

  program
    .command('get <id>')
    .description('Fetch a memory by ID')
    .action(async (id) => {
      const memory = await getMemory(id);
      if (!memory) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }
      printMemory(memory, true);
    });

  program
    .command('edit <id>')
    .description('Open a memory in $EDITOR')
    .action(async (id) => {
      const memory = await getMemory(id);
      if (!memory) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }
      const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
      spawnSync(editor, [memory.filePath], { stdio: 'inherit' });
    });

  program
    .command('move <id>')
    .description('Move a memory to a different type, tier, or project')
    .option('--type <type>', 'Memory type')
    .option('--tier <tier>', 'Tier: global|project')
    .option('--project <project>', 'Project name')
    .option('--canonical-project <id>', 'Canonical project ID')
    .action(async (id, opts) => {
      const validTypes: MemoryType[] = ['preference', 'pattern', 'context', 'style', 'decision'];
      if (opts.type && !validTypes.includes(opts.type as MemoryType)) {
        throw new Error('Invalid memory type.');
      }
      if (opts.tier && !['global', 'project'].includes(opts.tier)) {
        throw new Error('Invalid memory tier.');
      }
      const moved = await moveMemory(id, {
        type: opts.type as MemoryType | undefined,
        tier: opts.tier as Tier | undefined,
        project: opts.project,
        canonical_project_id: opts.canonicalProject,
      });
      if (!moved) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }
      console.log(`Moved: ${id} → ${moved.type}/${moved.tier}${moved.project ? `/${moved.project}` : ''}`);
    });

  program
    .command('supersede <predecessor> <successor>')
    .description('Mark one memory superseded by an active successor')
    .option('--evidence <refs>', 'Comma-separated evidence references')
    .option('--session-id <id>', 'Originating session ID')
    .action(async (predecessor, successor, opts) => {
      const result = await supersedeMemory(predecessor, successor, {
        evidenceRefs: opts.evidence
          ? opts.evidence.split(',').map((value: string) => value.trim()).filter(Boolean)
          : undefined,
        sessionId: opts.sessionId,
      });
      if (!result) {
        console.error('One or both memories were not found.');
        process.exit(1);
      }
      console.log(result.changed
        ? `Superseded: ${predecessor} → ${successor}`
        : `Already superseded: ${predecessor} → ${successor}`);
    });

  program
    .command('delete <id>')
    .description('Remove a memory')
    .action(async (id) => {
      const deleted = await deleteMemory(id);
      if (!deleted) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }
      console.log(`Deleted: ${id}`);
    });

  program
    .command('config')
    .description('Show current config')
    .action(async () => {
      const config = await loadConfig();
      console.log(JSON.stringify(config, null, 2));
    });

  program
    .command('index')
    .description(
      'Build or refresh the semantic embedding index for all memories',
    )
    .option('--force', 'Re-embed all memories from scratch')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const memories = await listMemories({ visibility: 'audit' });
      if (memories.length === 0) {
        console.log('No memories to index.');
        return;
      }
      if (opts.force) {
        console.log(`Rebuilding index for ${memories.length} memories...`);
        await rebuildIndex(vaultPath, memories);
      } else {
        console.log(`Indexing ${memories.length} memories...`);
        for (let i = 0; i < memories.length; i++) {
          const m = memories[i];
          process.stdout.write(`\r  ${i + 1}/${memories.length} — ${m.id}`);
          await upsertMemoryEmbeddings(vaultPath, m);
        }
        process.stdout.write('\n');
      }
      console.log(`Done. ${memories.length} memories indexed.`);
    });

  program
    .command('context [query]')
    .description(
      'Retrieve relevant memories as context (for Claude Code hooks)',
    )
    .option('--hook', 'Read query from stdin JSON { prompt: string }')
    .option(
      '--semantic',
      'Also run vector similarity search (slower, requires indexed vault)',
    )
    .option(
      '--project <project>',
      'Include project-scoped memories alongside global',
    )
    .option('-n, --limit <n>', 'Max keyword/semantic results', '5')
    .option('--budget <tokens>', `Estimated token budget for injected context (default ${DEFAULT_CONTEXT_BUDGET_TOKENS}, or NEXUS_CONTEXT_BUDGET)`)
    .option('--no-dedupe', 'Send every memory each turn, even ones this session already received (or NEXUS_INJECT_DEDUPE=off)')
    .action(async (query: string | undefined, opts) => {
      const startMs = Date.now();
      let resolvedQuery = query?.trim() || '';
      let sessionId: string | undefined;
      let activeProject = opts.project
        ? normalizeProjectId(opts.project)
        : deriveProjectFromCwd(process.cwd()).project;

      if (opts.hook) {
        const raw = await readStdin();
        if (!opts.project) activeProject = projectFromHookInput(raw);
        try {
          const parsed = JSON.parse(raw);
          resolvedQuery = (parsed.prompt || parsed.message || '').slice(0, 400);
          if (typeof parsed.session_id === 'string') sessionId = parsed.session_id;
        } catch {
          resolvedQuery = raw.trim().slice(0, 400);
        }
      }

      const limit = parseInt(opts.limit);
      const budgetTokens = parsePositiveInt(
        opts.budget ?? process.env.NEXUS_CONTEXT_BUDGET ?? String(DEFAULT_CONTEXT_BUDGET_TOKENS),
      );
      const candidates = await gatherCandidates({
        query: resolvedQuery,
        project: activeProject,
        // The selector needs a wider pool than the local result cap.
        limit: process.env[SELECTOR_ENV] === 'llm' ? Math.max(limit, SELECTOR_CANDIDATE_LIMIT) : limit,
        semantic: Boolean(opts.semantic),
        relaxed: process.env[SELECTOR_ENV] === 'llm',
      });
      const { sources, embedMs, searchMs, semanticRan } = candidates;
      const allMemories: any[] = [...candidates.memories];

      // Core cards provide always-injected directives; weight boosts relevance in search.
      const cards = await activeCards(await getVaultPath(), activeProject);

      // Memories whose cited code is entirely gone no longer describe the
      // repository; withhold them. Partial drift is injected with a marker.
      const {
        kept,
        blocked: citationBlocked,
        drifted: citationDrifted,
        validated: citationValidated,
      } = filterByCitations(allMemories as Memory[], createCitationChecker());
      allMemories.splice(0, allMemories.length, ...kept);

      // Everything injected stays in the conversation, so only send what this
      // session has not been given yet.
      const dedupe = Boolean(sessionId) && opts.dedupe !== false && process.env.NEXUS_INJECT_DEDUPE !== 'off';
      const prior = dedupe && sessionId ? await loadSessionInjections(sessionId) : undefined;
      const alreadySent = new Set(prior?.memoryIds ?? []);
      const plan = planDelivery(allMemories as Memory[], prior?.delivered ?? {}, revisionOf);
      const cardLines = cards.flatMap((card) => card.lines);
      const fullCardHash = cardLines.length ? hashCard(cardLines) : undefined;
      const cardAlreadySent = Boolean(prior && fullCardHash && prior.cardHash === fullCardHash);
      const fresh = plan.eligible;
      const repeatsSkipped = plan.skipped.length;
      // Memories still in this session's context, so extraction can judge them on later turns.
      const carriedIds = [...alreadySent].slice(-30);

      if (fresh.length === 0 && (cardAlreadySent || !cardLines.length)) {
        if (carriedIds.length) {
          recordInjection({
            ts: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            memoryCount: 0,
            estimatedTokens: 0,
            memoryIds: [],
            carriedIds,
            repeatsSkipped,
            budgetTokens,
            ...(sessionId ? { sessionId } : {}),
            semantic: semanticRan,
          }).catch(() => {});
        }
        return;
      }

      const selectionInput = {
        query: resolvedQuery,
        memories: fresh,
        signals: signalsFor(candidates),
        sources,
        card: cardAlreadySent ? [] : cardLines,
        annotate: (memory: Memory) =>
          deliveryMark(plan.actions.get(memory.id)) + (citationDrifted.has(memory.id) ? ' (cited code changed; verify)' : ''),
        budgetTokens,
        enabled: process.env[SELECTOR_ENV] === 'llm',
      };
      const selection = await withoutFailedUpgrades(selectionInput, await runSelection(selectionInput), plan.actions);
      const { block } = selection;
      const outcomeDelivery = recordDelivery(block, plan.actions, fresh, revisionOf);
      // An empty model decision still costs a call, so it is logged for cost and replay.
      const empty = !block.included.length && !block.cardLines;
      if (empty && !selection.outcome) return;
      const included = new Set(block.included);

      if (!empty) {
      // Inspection commands are read-only; only memories actually injected
      // into a model context count as accesses.
      await Promise.allSettled(
        fresh
          .filter((memory) => included.has(memory.id))
          .map((memory) => touchMemory(memory, {
            validated: citationValidated.has(memory.id),
          })),
      );
      const lines = [block.text];

      // Hook mode emits the hookSpecificOutput envelope: Codex rejects plain
      // text that starts with '[' as invalid JSON; Claude Code accepts both.
      process.stdout.write(
        opts.hook
          ? JSON.stringify({
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit',
                additionalContext: lines.join('\n'),
              },
            }) + '\n'
          : lines.join('\n') + '\n',
      );
      }

      const selectionId = newSelectionId();
      const unusedTokens = Math.max(0, budgetTokens - block.tokens);
      const summarizedIds = new Set(block.summarized);
      const record: SelectionRecord = {
        selectionId,
        ts: new Date().toISOString(),
        ...(sessionId ? { sessionId } : {}),
        ...(activeProject ? { project: activeProject } : {}),
        query: resolvedQuery,
        budgetTokens,
        semantic: semanticRan,
        mode: selection.mode,
        ...(selection.fallbackReason ? { fallbackReason: selection.fallbackReason } : {}),
        ...(selection.outcome?.model ? { model: selection.outcome.model } : {}),
        offered: selection.offered.map((c) => ({ id: c.id, revision: c.revision, signals: c.signals })),
        ...(selection.rawPicks ? { rawPicks: selection.rawPicks } : {}),
        delivered: selection.fitted.picks
          .filter((pick) => included.has(pick.id))
          .map((pick) => {
            const offered = selection.offered.find((c) => c.id === pick.id);
            const form = summarizedIds.has(pick.id) ? 'summary' : pick.form;
            return { id: pick.id, form, tokens: (form === 'summary' ? offered?.summaryTokens : offered?.fullTokens) ?? 0 };
          }),
        dropped: selection.fitted.dropped,
        repeatsSkipped: plan.skipped,
        ...(outcomeDelivery.refreshed.length ? { refreshed: outcomeDelivery.refreshed } : {}),
        ...(outcomeDelivery.upgraded.length ? { upgraded: outcomeDelivery.upgraded } : {}),
        tokens: block.tokens,
        unusedTokens,
        estimated: true,
        ...(selection.outcome?.inputTokens !== undefined ? { selectorInputTokens: selection.outcome.inputTokens } : {}),
        ...(selection.outcome?.outputTokens !== undefined ? { selectorOutputTokens: selection.outcome.outputTokens } : {}),
        ...(selection.outcome ? { selectorLatencyMs: selection.outcome.latencyMs } : {}),
      };
      appendSelection(record).catch(() => {});

      if (dedupe && sessionId && !empty) {
        await saveSessionInjections(sessionId, {
          delivered: outcomeDelivery.delivered,
          // A card cut short by the budget is retried next turn.
          cardHash: cardAlreadySent || block.cardLines === cardLines.length ? fullCardHash : prior?.cardHash,
        }).catch(() => {});
      }

      recordInjection({
        ts: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        memoryCount: block.included.length,
        estimatedTokens: block.tokens,
        memoryIds: block.included,
        budgetTokens,
        sectionTokens: block.sectionTokens,
        ...(block.cardLines ? { cardLines: block.cardLines } : {}),
        ...(block.summarized.length ? { summarized: block.summarized } : {}),
        ...(block.omitted.length ? { omitted: block.omitted } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(carriedIds.length ? { carriedIds } : {}),
        ...(repeatsSkipped ? { repeatsSkipped } : {}),
        ...(citationBlocked.length ? { citationBlocked } : {}),
        ...(embedMs !== undefined ? { embedMs } : {}),
        ...(searchMs !== undefined ? { searchMs } : {}),
        semantic: semanticRan,
        selectionId,
        selectorMode: selection.mode,
        ...(selection.fallbackReason ? { selectorFallbackReason: selection.fallbackReason } : {}),
        ...(selection.outcome ? { selectorLatencyMs: selection.outcome.latencyMs } : {}),
        ...(selection.outcome?.inputTokens !== undefined ? { selectorInputTokens: selection.outcome.inputTokens } : {}),
        ...(selection.outcome?.outputTokens !== undefined ? { selectorOutputTokens: selection.outcome.outputTokens } : {}),
        unusedTokens,
      }).catch(() => {});
    });

  program
    .command('inspect-injection [query]')
    .description('Show what would be injected for a query without actually injecting (read-only)')
    .option('--semantic', 'Include vector similarity search')
    .option('--project <project>', 'Include project-scoped memories')
    .option('-n, --limit <n>', 'Max keyword/semantic results', '5')
    .option('--budget <tokens>', `Token budget (default ${DEFAULT_CONTEXT_BUDGET_TOKENS})`)
    .option('--replay <selectionId>', 'Re-render a recorded selection against current memories')
    .option('--simulate', 'Run a fresh simulation with the model selector enabled')
    .action(async (query: string | undefined, opts) => {
      if (opts.replay && opts.simulate) {
        console.error('Use either --replay or --simulate, not both.');
        process.exit(1);
      }
      const cwdProject = deriveProjectFromCwd(process.cwd()).project;

      if (opts.replay) {
        const record = await readSelection(String(opts.replay));
        if (!record) {
          console.error(`No recorded selection "${opts.replay}".`);
          process.exit(1);
        }
        const replayProject = record.project ?? (opts.project ? normalizeProjectId(opts.project) : cwdProject);
        const current = new Map<string, Memory>();
        for (const offer of record.offered) {
          const memory = await getMemory(offer.id);
          if (memory) current.set(offer.id, memory);
        }
        const checker = createCitationChecker();
        const cards = await activeCards(await getVaultPath(), replayProject);
        const replay = await replaySelection(record, {
          memories: current,
          card: cards.flatMap((card) => card.lines),
          annotate: (memory) =>
            (record.refreshed?.includes(memory.id) ? REFRESH_MARK : record.upgraded?.includes(memory.id) ? UPGRADE_MARK : '') +
            (checker(memory).status === 'partial' ? ' (cited code changed; verify)' : ''),
          ...(opts.budget ? { budgetTokens: parsePositiveInt(opts.budget) } : {}),
        });
        const changedIds = new Set(replay.changed);
        const recordedTokens = new Map(record.delivered.map((d) => [d.id, d.tokens]));
        const result: InspectionResult = {
          mode: 'replay',
          selectionId: record.selectionId,
          selectorMode: record.mode,
          ...(record.fallbackReason ? { fallbackReason: record.fallbackReason } : {}),
          query: record.query,
          budgetTokens: replay.budgetTokens,
          actualTokens: replay.tokens,
          unusedTokens: replay.unusedTokens,
          included: replay.delivered.map((d) => ({
            id: d.id,
            form: d.form,
            ...(recordedTokens.has(d.id) ? { tokens: recordedTokens.get(d.id) } : {}),
            ...(changedIds.has(d.id) ? { changed: true } : {}),
          })),
          omitted: replay.omitted,
          changed: replay.changed,
          missing: replay.missing,
          parity: replay.parity,
          recordedTokens: replay.recordedTokens,
          cardLines: replay.block.cardLines,
          cardTokens: replay.block.sectionTokens.card ?? 0,
          keywordMatches: [],
          semanticMatches: [],
          filtered: [],
          sectionTokens: replay.block.sectionTokens,
        };
        console.log(formatInspection(result));
        return;
      }

      const resolvedQuery = (query ?? '').trim();
      if (!resolvedQuery) {
        console.error('A query is required unless --replay is given.');
        process.exit(1);
      }
      const activeProject = opts.project ? normalizeProjectId(opts.project) : cwdProject;

      const limit = parseInt(opts.limit);
      const budgetTokens = parsePositiveInt(
        opts.budget ?? process.env.NEXUS_CONTEXT_BUDGET ?? String(DEFAULT_CONTEXT_BUDGET_TOKENS),
      );

      const candidates = await gatherCandidates({
        query: resolvedQuery,
        project: activeProject,
        limit: opts.simulate || process.env[SELECTOR_ENV] === 'llm' ? Math.max(limit, SELECTOR_CANDIDATE_LIMIT) : limit,
        semantic: Boolean(opts.semantic),
        relaxed: Boolean(opts.simulate) || process.env[SELECTOR_ENV] === 'llm',
      });
      const { sources, filtered, keywordResults: kwResults } = candidates;
      const allMemories = candidates.memories;

      // Core cards
      const cards = await activeCards(await getVaultPath(), activeProject);
      const cardLines = cards.flatMap((card) => card.lines);

      // Citation check
      const {
        kept,
        blocked: citationBlocked,
        drifted: citationDrifted,
      } = filterByCitations(allMemories as Memory[], createCitationChecker());

      for (const id of citationBlocked) {
        const m = allMemories.find((mem) => mem.id === id);
        if (m) {
          filtered.push({
            id,
            summary: m.summary,
            reason: 'all citations failed',
            details: 'cited code no longer exists',
          });
        }
      }

      // Same selection path as delivery. Inspection never writes sessions, access counts, or logs.
      const selection = await runSelection({
        query: resolvedQuery,
        memories: kept,
        signals: signalsFor(candidates),
        sources,
        card: cardLines,
        annotate: (memory) => (citationDrifted.has(memory.id) ? ' (cited code changed; verify)' : ''),
        budgetTokens,
        enabled: opts.simulate ? true : process.env[SELECTOR_ENV] === 'llm',
      });
      const block = selection.block;
      const offeredById = new Map(selection.offered.map((c) => [c.id, c]));
      const summarizedIds = new Set(block.summarized);
      const includedIds = new Set(block.included);

      // Format output
      const result: InspectionResult = {
        mode: opts.simulate ? 'simulation' : 'default',
        selectorMode: selection.mode,
        ...(selection.fallbackReason ? { fallbackReason: selection.fallbackReason } : {}),
        query: resolvedQuery,
        budgetTokens,
        actualTokens: block.tokens,
        unusedTokens: Math.max(0, budgetTokens - block.tokens),
        included: block.included.map((id) => {
          const form = summarizedIds.has(id) ? 'summary' : 'full';
          const offer = offeredById.get(id);
          return {
            id,
            form,
            ...(offer ? { tokens: form === 'summary' ? offer.summaryTokens : offer.fullTokens } : {}),
          };
        }),
        omitted: selection.offered.map((c) => c.id).filter((id) => !includedIds.has(id)),
        cardLines: block.cardLines,
        cardTokens: block.sectionTokens.card ?? 0,
        keywordMatches: kwResults.map((m) => ({
          id: m.id,
          summary: m.summary,
          score: m.score,
          tokens: estimateTokens(m.content),
          included: includedIds.has(m.id),
        })),
        semanticMatches: allMemories
          .filter((m) => sources.get(m.id) === 'semantic')
          .map((m) => ({
            id: m.id,
            summary: m.summary,
            score: m.score,
            tokens: estimateTokens(m.content),
            included: includedIds.has(m.id),
          })),
        filtered,
        sectionTokens: block.sectionTokens,
      };

      console.log(formatInspection(result));
    });

  program
    .command('session-start')
    .description('SessionStart hook: forget what a session was already sent when its context was dropped')
    .action(async () => {
      // Silent on purpose: SessionStart output is injected as context.
      let input: { session_id?: unknown; source?: unknown } = {};
      try {
        input = JSON.parse(await readStdin());
      } catch {
        // No usable payload; nothing to reset.
      }
      // Resuming, starting, or forking keeps the conversation that already
      // holds earlier injections. Anything else (clear, compact, or a source
      // we do not know) may have dropped them, so send everything again.
      const keeps = ['resume', 'startup', 'fork'];
      if (typeof input.session_id === 'string' && !(typeof input.source === 'string' && keeps.includes(input.source))) {
        await resetSessionInjections(input.session_id).catch(() => {});
      }
      await pruneSessionInjections().catch(() => {});
    });

  program
    .command('similar <query>')
    .description('Semantic similarity search using LanceDB vector index')
    .option('-t, --type <type>', 'Filter by type')
    .option('--tier <tier>', 'Filter by tier: global|project')
    .option('--project <project>', 'Filter by project name')
    .option('-n, --limit <n>', 'Max results', '5')
    .option('-v, --verbose', 'Show full content')
    .action(async (query, opts) => {
      const vaultPath = await getVaultPath();
      const [memories, queryVec] = await Promise.all([
        listMemories({
          type: opts.type as MemoryType | undefined,
          tier: opts.tier as Tier | undefined,
          project: opts.project,
          visibility: 'human',
        }),
        embed(query),
      ]);

      const limit = parseInt(opts.limit);
      const hits = await searchSimilar(vaultPath, queryVec, {
        limit: Math.max(limit * 10, 50),
        type: opts.type,
        tier: opts.tier,
        project: opts.project,
        visibility: 'human',
      });

      if (hits.length === 0) {
        console.log('No embeddings indexed yet. Run `nexus index` first.');
        return;
      }

      const memMap = new Map(memories.map((m) => [m.id, m]));
      const results = hits
        .map(({ id, score }) => {
          const m = memMap.get(id);
          return m ? { ...m, score } : null;
        })
        .filter(Boolean)
        .slice(0, limit) as Array<any>;

      console.log(`${results.length} similar memories for "${query}":`);
      for (const m of results) {
        if (opts.verbose) {
          console.log(`\n## ${m.id} (score: ${m.score.toFixed(3)})`);
          console.log(
            `Type: ${m.type} | Tags: ${m.tags.join(', ') || 'none'} | Weight: ${m.weight}`,
          );
          console.log(`\n${m.content}`);
        } else {
          console.log(
            `  ${m.id.padEnd(40)} [${m.type}] score:${m.score.toFixed(3)} ${m.content.split('\n')[0].slice(0, 50)}`,
          );
        }
      }
    });

  program
    .command('migrate')
    .description('Migrate flat vault to tiered structure (global/project)')
    .option('--dry-run', 'Preview repairs without writing')
    .action(async (opts) => {
      const prefix = opts.dryRun ? '[dry-run] ' : '';
      console.log(`${prefix}Migrating flat memories to global/ tier...`);
      const { migrated, skipped, repaired, reindexed } = await migrate({ dryRun: opts.dryRun });
      console.log(`${prefix}${opts.dryRun ? 'Would migrate' : 'Migrated'} ${migrated}, skipped ${skipped}.`);
      console.log(`${prefix}Repairs: ${Object.entries(repaired).map(([field, count]) => `${field}=${count}`).join(', ')}`);
      if (reindexed > 0) console.log(`Rebuilt vector index (${reindexed} memories).`);
      if (opts.dryRun) console.log('Dry run: no files were written.');
    });

  const audit = program
    .command('audit')
    .description('Analyze, review, apply, or roll back a durable memory migration plan');

  // Analyze the vault and save the plan. Shared by `audit analyze` and the review walkthrough.
  const analyzeToPlan = async (opts: { out?: string; semantic?: boolean; threshold?: number; llm?: boolean }): Promise<string> => {
    const vaultPath = await getVaultPath();
    const llmSuggestions = opts.llm
      ? await requestLlmAuditSuggestions(vaultPath)
      : undefined;
    const analysis = await analyzeVault(vaultPath, {
      semantic: opts.semantic,
      semanticThreshold: opts.threshold,
      llmSuggestions,
    });
    const outputPath = resolve(
      opts.out ?? join(auditPlansDir(vaultPath), `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
    );
    await writeAuditPlan(outputPath, analysis.plan);
    console.log(`Scanned ${analysis.scanned} memories (${analysis.malformed} malformed).`);
    console.log(`Proposed ${analysis.plan.actions.length} actions:`);
    for (const [type, count] of Object.entries(analysis.counts).sort()) {
      console.log(`  ${type}: ${count}`);
    }
    console.log(`Plan: ${outputPath}`);
    console.log(`Hash: ${analysis.plan.plan_hash}`);
    console.log('No vault files were changed. Review the plan before applying it.');
    return outputPath;
  };

  // Apply a plan's approved actions and print the artifacts. Shared by `audit apply` and the review walkthrough.
  const applyPlanAndReport = async (resolvedPlan: string, opts: { actions?: string; dryRun?: boolean }): Promise<void> => {
    const vaultPath = await getVaultPath();
    const actionIds = typeof opts.actions === 'string'
      ? opts.actions.split(',').map((id: string) => id.trim()).filter(Boolean)
      : undefined;
    const report = await applyAuditPlan(resolvedPlan, vaultPath, {
      actionIds,
      dryRun: opts.dryRun,
    });
    console.log(`${report.status === 'dry-run' ? 'Validated' : report.no_op ? 'Already applied' : 'Applied'} ${report.selected_action_ids.length} actions.`);
    console.log(`Original vault: ${report.original_vault_fingerprint}`);
    console.log(`Current vault:  ${report.applied_vault_fingerprint}`);
    if (report.status !== 'dry-run') {
      const paths = auditArtifactPaths(vaultPath, report.plan_hash);
      console.log(`Snapshot: ${paths.snapshot}`);
      console.log(`Journal:  ${paths.journal}`);
      console.log(`Report:   ${paths.report}`);
      if (report.retrieval_verification) {
        const verification = report.retrieval_verification;
        console.log(`Historical episode hit rate @${verification.top_k}: ${verification.episode_hit_rate === null ? 'n/a' : `${(verification.episode_hit_rate * 100).toFixed(1)}%`}`);
      }
    }
  };

  // Interactive review: show each pending action with the memories involved, record decisions, then offer to apply.
  const walkReview = async (planPathArg: string | undefined): Promise<void> => {
    if (!process.stdin.isTTY) {
      throw new Error('Interactive review needs a terminal. Pass --approve <ids>, --reject <ids>, or --approve-safe to set decisions directly.');
    }
    const planPath = planPathArg ? resolve(planPathArg) : await analyzeToPlan({ semantic: false });
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const result = await walkAuditPlan(planPath, {
        ask: (question) => rl.question(question).catch(() => 'quit'),
        print: (line) => console.log(line),
      });
      console.log(`\nApproved ${result.approved}, rejected ${result.rejected}, skipped ${result.skipped}.`);
      if (result.manual.length) {
        console.log(`\n${result.manual.length} finding${result.manual.length === 1 ? ' needs' : 's need'} a change by hand, so ${result.manual.length === 1 ? 'it was' : 'they were'} not offered:`);
        for (const action of result.manual) for (const line of describeAction(action)) console.log(`  ${line}`);
      }
      if (result.approved > 0) {
        const answer = (await rl.question(`\nApply the ${result.approved} approved action${result.approved === 1 ? '' : 's'} now? [y/N]: `).catch(() => 'n')).trim().toLowerCase();
        if (answer === 'y' || answer === 'yes') {
          await applyPlanAndReport(planPath, {});
        } else {
          console.log(`Not applied. Apply later with: nexus audit apply ${planPath}`);
        }
      }
    } finally {
      rl.close();
    }
  };

  // A plan given on the command line wins; otherwise list the known plans and choose.
  const planArgument = async (planPath: string | undefined, command: string, all?: boolean): Promise<string> =>
    planPath ? resolve(planPath) : choosePlanPath(await getVaultPath(), { command, all });

  audit
    .command('verify')
    .description('Measure recall of memories linked from historical episodes')
    .option('--top-k <n>', 'Retrieval cutoff (1–100)', parsePositiveInt, 10)
    .option('--episodes <n>', 'Maximum recent episodes to evaluate', parsePositiveInt, 100)
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const verification = await verifyHistoricalRetrieval(vaultPath, {
        topK: opts.topK,
        episodeLimit: opts.episodes,
      });
      console.log(`Evaluated ${verification.episodes_evaluated} of ${verification.episodes_scanned} scanned episodes.`);
      console.log(`Episode hit rate @${verification.top_k}: ${verification.episode_hit_rate === null ? 'n/a' : `${(verification.episode_hit_rate * 100).toFixed(1)}%`}`);
      console.log(`Linked-memory recall @${verification.top_k}: ${verification.linked_memory_recall === null ? 'n/a' : `${(verification.linked_memory_recall * 100).toFixed(1)}%`}`);
      console.log(`Broken historical links: ${verification.broken_links}`);
      if (verification.misses.length) console.log(`Miss samples: ${verification.misses.map((miss) => miss.episode_id).join(', ')}`);
    });

  audit
    .command('analyze')
    .description('Analyze the vault without changing it and write a reviewable plan')
    .option('-o, --out <path>', 'Plan output path')
    .option('--no-semantic', 'Skip semantic near-duplicate analysis')
    .option('--llm', 'Add Claude-assisted review-only proposals')
    .option('--threshold <n>', 'Semantic duplicate threshold (0–1)', parseUnitFloat, 0.88)
    .action(async (opts) => {
      await analyzeToPlan(opts);
    });

  audit
    .command('policy-migration')
    .description('Preview the N4 migration of the retired "never" injection policy to on_request (writes a plan, changes no memory)')
    .option('-o, --out <path>', 'Plan output path')
    .option('--rehearse', 'Run preview, apply, repeat, and rollback on a temporary copy of the vault')
    .option('--keep-rehearsal', 'Keep the rehearsal copy for inspection')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      if (opts.rehearse) {
        const result = await rehearsePolicyMigration(vaultPath, { keep: opts.keepRehearsal });
        for (const line of formatPolicyMigrationPreview(result.preview)) console.log(`[rehearsal] ${line}`);
        console.log(`[rehearsal] Applied ${result.applied}; a second analysis found ${result.remaining_after_apply}; rollback ${result.rollback_restored ? 'restored the copy exactly' : 'DID NOT restore the copy'}.`);
        if (result.rehearsal_path) console.log(`Rehearsal vault kept at ${result.rehearsal_path}`);
        console.log('The live vault was not changed.');
        return;
      }
      const plan = await analyzePolicyMigration(vaultPath);
      for (const line of formatPolicyMigrationPreview(summarizePolicyMigration(plan))) console.log(line);
      if (!plan.actions.length) return;
      const outputPath = resolve(
        opts.out ?? join(auditPlansDir(vaultPath), `policy-migration-${new Date().toISOString().replace(/[:.]/g, '-')}.json`),
      );
      await writeAuditPlan(outputPath, plan);
      console.log(`\nPlan: ${outputPath}`);
      console.log('No vault files were changed. Approve and apply with:');
      console.log(`  nexus audit review ${outputPath} --approve-type policy-migration`);
      console.log(`  nexus audit apply ${outputPath}`);
      console.log('Undo with: nexus audit rollback <report printed by apply>');
    });

  audit
    .command('plan [plan]')
    .description('Show action IDs and review state for an audit plan (lists plans to choose from when none is given)')
    .option('--pending', 'Show only pending actions')
    .option('--all', 'When choosing a plan, include applied plans')
    .action(async (planPath, opts) => {
      const plan = await readAuditPlan(await planArgument(planPath, 'plan', opts.all));
      const actions = opts.pending
        ? plan.actions.filter((action) => action.decision === 'pending')
        : plan.actions;
      console.log(`Plan ${plan.plan_hash}`);
      console.log(`Vault ${plan.vault_fingerprint}`);
      console.log(`${actions.length} actions:`);
      for (const action of actions) {
        console.log(`\n  ${action.action_id} [${action.decision}/${action.risk}] ${action.action_type}`);
        for (const line of describeActionBody(action)) console.log(`    ${line}`);
        if (action.depends_on.length) console.log(`    Requires: ${action.depends_on.join(', ')}`);
      }
    });

  audit
    .command('review [plan]')
    .description('Step through the pending actions of a plan (a fresh one when no plan is given) and approve or reject each; with --approve, --reject, or --approve-safe, set decisions directly')
    .option('--approve <ids>', 'Comma-separated action IDs to approve')
    .option('--reject <ids>', 'Comma-separated action IDs to reject')
    .option('--approve-safe', 'Approve all low-risk actions that do not require review')
    .option('--approve-type <types>', 'Approve every pending action of a type. Only policy-migration is supported')
    .option('--all', 'When choosing a plan, include applied plans')
    .action(async (planPathArg, opts) => {
      if (!opts.approve && !opts.reject && !opts.approveSafe && !opts.approveType) {
        await walkReview(planPathArg);
        return;
      }
      const planPath = await planArgument(planPathArg, 'review', opts.all);
      const ids = (value?: string): string[] => value
        ? value.split(',').map((id) => id.trim()).filter(Boolean)
        : [];
      const updated = await reviewAuditPlan(planPath, {
        approve: ids(opts.approve),
        reject: ids(opts.reject),
        approveSafe: opts.approveSafe,
        approveTypes: ids(opts.approveType),
      });
      const counts = updated.actions.reduce<Record<string, number>>((result, action) => {
        result[action.decision] = (result[action.decision] ?? 0) + 1;
        return result;
      }, {});
      console.log(`Updated plan: ${planPath}`);
      console.log(`Hash: ${updated.plan_hash}`);
      console.log(`Approved: ${counts.approved ?? 0} | Rejected: ${counts.rejected ?? 0} | Pending: ${counts.pending ?? 0}`);
    });

  audit
    .command('apply [plan]')
    .description('Apply approved actions with snapshot, journal, resume, and rollback support (lists plans to choose from when none is given)')
    .option('--actions <ids>', 'Apply only these approved comma-separated action IDs')
    .option('--dry-run', 'Validate the plan and selected actions without writing anything')
    .option('--all', 'When choosing a plan, include applied plans')
    .action(async (planPath, opts) => {
      await applyPlanAndReport(await planArgument(planPath, 'apply', opts.all), opts);
    });

  audit
    .command('clean')
    .description('Delete old audit plans and run plans (never reports, journals, or snapshots)')
    .option('--older-than <age>', 'Delete plans older than this, such as 7d, 12h, or 30m', '7d')
    .option('--dry-run', 'List what would be deleted without deleting anything')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const removed = await cleanAuditPlans(vaultPath, {
        olderThanMs: parseAge(opts.olderThan),
        dryRun: opts.dryRun,
      });
      const verb = opts.dryRun ? 'Would delete' : 'Deleted';
      for (const item of removed) console.log(`  ${item.kind.padEnd(4)} ${relative(vaultPath, item.path)}`);
      const kilobytes = removed.reduce((sum, item) => sum + item.bytes, 0) / 1024;
      console.log(`${verb} ${removed.length} plan${removed.length === 1 ? '' : 's'} older than ${opts.olderThan} (${kilobytes.toFixed(1)} KB).`);
      console.log('Reports, journals, and snapshots were not touched, so rollback still works.');
    });

  audit
    .command('rollback <report>')
    .description('Restore a completed or interrupted apply from its verified snapshot')
    .action(async (applyReportPath) => {
      const vaultPath = await getVaultPath();
      const report = await rollbackAuditApply(resolve(applyReportPath), vaultPath);
      console.log(report.no_op ? 'Migration was already rolled back.' : 'Migration rolled back successfully.');
      console.log(`Restored vault: ${report.original_vault_fingerprint}`);
    });

  audit
    .command('run')
    .description('Bring the whole vault up to date: repeat analyze, approve safe actions, and apply until none remain')
    .option('--apply', 'Write changes (default previews the first pass only)')
    .option('--rehearse', 'Run against a temporary copy of the vault; the live vault is not changed')
    .option('--keep-rehearsal', 'Keep the rehearsal copy for inspection')
    .option('--types <types>', `Only auto-approve these comma-separated action types (${AUDIT_ACTION_TYPES.join(', ')})`)
    .option('--max-passes <n>', 'Maximum analyze/apply passes', parsePositiveInt, 5)
    .option('--no-semantic', 'Skip semantic near-duplicate analysis')
    .option('--threshold <n>', 'Semantic duplicate threshold (0–1)', parseUnitFloat, 0.88)
    .action(async (opts) => {
      const types = typeof opts.types === 'string'
        ? opts.types.split(',').map((type: string) => type.trim()).filter(Boolean)
        : undefined;
      const unknown = (types ?? []).filter((type: string) => !(AUDIT_ACTION_TYPES as readonly string[]).includes(type));
      if (unknown.length) throw new Error(`Unknown audit action types: ${unknown.join(', ')}`);
      const report = await runAudit(await getVaultPath(), {
        apply: opts.apply,
        rehearse: opts.rehearse,
        keepRehearsal: opts.keepRehearsal,
        types,
        maxPasses: opts.maxPasses,
        analyze: { semantic: opts.semantic, semanticThreshold: opts.threshold },
      });
      const prefix = report.rehearsal ? '[rehearsal] ' : '';
      for (const pass of report.passes) {
        const outcome = pass.report_path
          ? `${pass.approved_total} applied`
          : pass.approved_total ? `${pass.approved_total} would apply` : 'nothing safe to apply';
        console.log(`${prefix}Pass ${pass.pass}: ${pass.proposed} proposed, ${outcome}`);
        for (const [type, count] of Object.entries(pass.approved).sort()) {
          console.log(`    ${type}: ${count}`);
        }
        if (pass.report_path) console.log(`    report: ${pass.report_path}`);
      }
      console.log(`${prefix}Left for review: ${report.pending_total}`);
      for (const [type, count] of Object.entries(report.pending).sort()) {
        console.log(`    ${type}: ${count}`);
      }
      if (report.final_plan_path && report.pending_total && (!report.rehearsal || report.rehearsal_path)) {
        console.log(`Review with: nexus audit plan ${report.final_plan_path} --pending`);
      }
      if (report.stopped === 'preview') {
        console.log('Preview only: later passes may find more. Re-run with --apply (or --rehearse --apply first).');
      } else if (report.stopped === 'max-passes') {
        console.log('Stopped at --max-passes; re-run to continue.');
      }
      if (report.rehearsal_path) console.log(`Rehearsal vault kept at ${report.rehearsal_path}`);
      const applied = report.passes.filter((pass) => pass.report_path);
      if (applied.length > 1 && !report.rehearsal) {
        console.log('To undo, roll back the reports above in reverse order.');
      }
    });

  const dream = program
    .command('dream')
    .description('Background curation: apply low-risk audit repairs when idle, queue the rest for review')
    .option('--if-due', 'Run only when the idle, cooldown, and change-threshold gates all pass (for hooks)')
    .option('--background', 'With --if-due, start the run detached and return immediately')
    .option('--trigger <trigger>', 'Recorded trigger: manual or schedule', 'manual')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      if (opts.ifDue) {
        const gate = await checkDreamGate(vaultPath, await resolveDreamConfig());
        // Hook mode stays silent: SessionStart output is injected as context.
        if (!gate.due) return;
        if (opts.background) {
          spawn(process.execPath, [process.argv[1], 'dream', '--trigger', 'schedule'], {
            detached: true,
            stdio: 'ignore',
          }).unref();
          return;
        }
      }
      const run = await runDream(vaultPath, {
        trigger: opts.ifDue || opts.trigger === 'schedule' ? 'schedule' : 'manual',
      });
      if (!run) {
        if (!opts.ifDue) console.log('Another dream run is in progress.');
        return;
      }
      if (opts.trigger === 'schedule') return;
      printDreamRun(run);
    });

  const printDreamRun = (run: DreamRun) => {
    console.log(`${run.id} [${run.trigger}] ${run.status}: ${run.applied} applied, ${run.pending_total} left for review`);
    if (run.error) console.log(`  error: ${run.error}`);
    for (const change of run.changes) {
      console.log(`  ${change.change} ${change.memory_id} (${change.action_type})`);
      for (const field of change.fields) {
        console.log(`    ${field.field}: ${JSON.stringify(field.before)} -> ${JSON.stringify(field.after)}`);
      }
    }
    if (run.review_plan) console.log(`  review: nexus audit plan ${run.review_plan} --pending`);
    if (run.lifecycle) {
      const { reflect: reflected, recovered, purged, conservative } = run.lifecycle;
      console.log(
        `  lifecycle: ${reflected ? `${reflected.merges} merges, ${reflected.deletions} contested, ${reflected.updates} updates, ${reflected.conflicts} conflicts proposed` : 'reflect did not run'}` +
        `${conservative ? ` (first pass: ${reflected?.heldMerges ?? 0} merge(s) and ${run.lifecycle.heldUpdates ?? 0} rewrite(s) held, nothing removed or rewritten; held rewrites count as reviewed and return only when the memory changes or the full rescan runs)` : ''}` +
        `${run.lifecycle.usage ? `; ${run.lifecycle.fullPass === false ? 'incremental' : 'full'} pass, ${run.lifecycle.usage.inputTokens} input / ${run.lifecycle.usage.outputTokens} output tokens` : ''}` +
        `; recovered ${recovered.abandoned + recovered.completed} interrupted delete(s), purged ${purged} before-image(s)`,
      );
      for (const pair of run.lifecycle.conflicts ?? []) {
        console.log(`  conflict, both active: ${pair.ids.join(' <-> ')} (${pair.reason})`);
      }
      if (run.lifecycle.error) console.log(`  lifecycle error: ${run.lifecycle.error}`);
    }
  };

  dream
    .command('log')
    .description('Show recent dream runs with per-memory before/after changes')
    .option('-n, --limit <n>', 'Runs to show', parsePositiveInt, 5)
    .action(async (opts) => {
      const runs = (await readDreamRuns(await getVaultPath())).slice(-opts.limit).reverse();
      if (!runs.length) console.log('No dream runs recorded.');
      for (const run of runs) printDreamRun(run);
    });

  dream
    .command('status')
    .description('Explain whether a scheduled dream run is due')
    .action(async () => {
      const config = await resolveDreamConfig();
      const gate = await checkDreamGate(await getVaultPath(), config);
      console.log(`enabled: ${config.enabled} | threshold: ${config.threshold} | cooldown: ${config.cooldownHours}h | idle: ${config.idleMinutes}m | full rescan: ${config.fullRescanDays ? `${config.fullRescanDays}d` : 'never'}`);
      console.log(`changed since last run: ${gate.changedSinceLastRun}`);
      console.log(`last run: ${gate.lastRun ? `${gate.lastRun.completed_at} (${gate.lastRun.status}, ${gate.lastRun.applied} applied)` : 'never'}`);
      console.log(gate.due ? 'due: yes' : `due: no (${gate.reasons.join('; ')})`);
    });

  const card = program
    .command('card')
    .description('Show, seed, or approve the always-injected core card for a scope');

  const cardScope = (opts: { project?: string }) => (opts.project ? normalizeProjectId(opts.project) : '');
  const printCard = (loaded: Awaited<ReturnType<typeof readCard>>, path: string) => {
    if (!loaded) {
      console.log(`No card at ${path}. Draft one with: nexus card seed${path.includes('/projects/') ? ' --project <id>' : ''} --write`);
      return;
    }
    console.log(`${loaded.scope || 'global'} card (${loaded.status}, ${loaded.lines.length} lines, updated ${loaded.updated})`);
    console.log(path);
    for (const line of loaded.lines) console.log(`  - ${line.prefix}: ${line.text}`);
  };

  card
    .command('show')
    .description('Print a card and its status')
    .option('--project <id>', 'Project card instead of the global card')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const scope = cardScope(opts);
      printCard(await readCard(vaultPath, scope), cardPath(vaultPath, scope));
    });

  card
    .command('seed')
    .description('Draft a card from the strongest preference, pattern, and style memories (never injected until approved)')
    .option('--project <id>', 'Project card instead of the global card')
    .option('--write', 'Save the draft (refuses to replace an active card)')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const scope = cardScope(opts);
      const draft = seedCard(await listMemories({ visibility: 'automatic' }), scope);
      const path = cardPath(vaultPath, scope);
      if (!opts.write) {
        printCard(draft, path);
        console.log('Preview only. Save with --write, edit the file, then run nexus card approve.');
        return;
      }
      const existing = await readCard(vaultPath, scope);
      if (existing?.status === 'active') {
        throw new Error(`An active card already exists at ${path}; edit it directly instead of re-seeding.`);
      }
      await writeCard(vaultPath, draft);
      printCard(draft, path);
      console.log('Draft saved. Review and edit it, then run nexus card approve.');
    });

  card
    .command('approve')
    .description('Activate a reviewed draft card so it is injected first on every prompt')
    .option('--project <id>', 'Project card instead of the global card')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const scope = cardScope(opts);
      const existing = await readCard(vaultPath, scope);
      if (!existing) throw new Error(`No card at ${cardPath(vaultPath, scope)}.`);
      if (!existing.lines.length) throw new Error('The card has no INSTRUCTION/PREFERENCE/TRAIT lines.');
      await writeCard(vaultPath, { ...existing, status: 'active', updated: new Date().toISOString() });
      console.log(`Activated the ${existing.scope || 'global'} card (${existing.lines.length} lines).`);
    });

  program
    .command('prune')
    .description('Age out unused memories and report conflicts')
    .option('--dry-run', 'Preview without deleting')
    .option(
      '--max-age <days>',
      'Max days since last access (default: 90)',
      '90',
    )
    .action(async (opts) => {
      const { removed, conflicts } = await pruneMemories({
        dryRun: opts.dryRun,
        maxAgeDays: parseInt(opts.maxAge),
      });
      if (removed.length > 0) {
        console.log(
          `${opts.dryRun ? '[dry-run] Would remove' : 'Removed'} ${removed.length} memories:`,
        );
        for (const id of removed) console.log(`  - ${id}`);
      } else {
        console.log('No memories to prune.');
      }
      if (conflicts.length > 0) {
        console.log(
          `\n${conflicts.length} conflict(s) detected (same id in global + project):`,
        );
        for (const [a, b] of conflicts) console.log(`  ${a} vs ${b}`);
      }
    });

  program
    .command('decay')
    .description('Apply time-based weight decay to all memories')
    .option('--dry-run', 'Preview without writing changes')
    .action(async (opts) => {
      const { decayed, skipped } = await decayAllMemories({ dryRun: opts.dryRun });
      if (opts.dryRun) {
        console.log(`[dry-run] Would decay ${decayed} memories (${skipped} skipped).`);
      } else if (decayed > 0) {
        console.log(`Decayed ${decayed} memories (${skipped} skipped).`);
      }
    });

  program
    .command('feedback <id> <outcome>')
    .description('Apply feedback to a memory: helpful | wrong | stale')
    .action(async (id, outcome) => {
      if (!['helpful', 'wrong', 'stale'].includes(outcome)) {
        console.error('Outcome must be one of: helpful, wrong, stale');
        process.exit(1);
      }
      const updated = await applyFeedback(id, outcome as 'helpful' | 'wrong' | 'stale');
      if (!updated) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }
      console.log(`${id} (${outcome}) → weight: ${updated.weight.toFixed(3)}, confidence: ${updated.confidence.toFixed(3)}`);
    });

  registerAuthCommands(program);

  program
    .command('status')
    .description('Show vault and extraction health')
    .option('--stale-details', 'List every memory with its stale-handling reason')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const [memories, extraction, pruning, auditing] = await Promise.all([
        listMemories({ visibility: 'audit' }),
        getExtractionHealth(),
        getPruneMaintenanceStatus(),
        getAuditMaintenanceStatus(vaultPath),
      ]);
      const global = memories.filter((m) => m.tier === 'global').length;
      const byProject = new Map<string, number>();
      for (const m of memories.filter((m) => m.tier === 'project')) {
        byProject.set(m.project, (byProject.get(m.project) ?? 0) + 1);
      }
      console.log(`global: ${global} memories`);
      for (const [proj, count] of [...byProject.entries()].sort()) {
        console.log(`project/${proj}: ${count} memories`);
      }
      console.log(`total: ${memories.length}`);
      console.log(`build: ${BUILD_INFO.display}${BUILD_INFO.builtAt ? ` (${BUILD_INFO.builtAt})` : ''}`);
      console.log('');
      console.log('extraction:');
      console.log(`  credentials: ${extraction.credentialsAvailable ? `available (${extraction.credentialSource})` : 'unavailable'}`);
      console.log(`  state: v${extraction.stateVersion}${extraction.stateError ? ' (unhealthy)' : ''}`);
      console.log(`  transcripts: ${extraction.transcriptCount}`);
      console.log(`  last attempt: ${extraction.latestAttemptAt ?? 'never'}`);
      console.log(`  last success: ${extraction.latestSuccessAt ?? 'never'}`);
      console.log(`  backlog: ${extraction.backlogCount}`);
      console.log(`  retrying: ${extraction.retryCount}`);
      console.log(`  locks: ${extraction.activeLocks} active, ${extraction.staleLocks} stale`);
      if (extraction.lastError) {
        console.log(`  last error: ${extraction.lastError.kind} at ${extraction.lastError.at} — ${extraction.lastError.message}`);
      }
      if (extraction.stateError) console.log(`  state error: ${extraction.stateError}`);
      if (extraction.credentialWarning) console.log(`  credential warning: ${extraction.credentialWarning}`);
      console.log('');
      const checkCitations = createCitationChecker();
      const citationCounts = { cited: 0, valid: 0, partial: 0, invalid: 0, unverifiable: 0 };
      for (const memory of memories) {
        if (memory.status !== 'active' || !memory.citations?.length) continue;
        citationCounts.cited++;
        const status = checkCitations(memory).status;
        if (status !== 'uncited') citationCounts[status]++;
      }
      console.log('code citations:');
      console.log(`  active memories with citations: ${citationCounts.cited}`);
      console.log(`  valid: ${citationCounts.valid} | drifted: ${citationCounts.partial} | withheld (all failing): ${citationCounts.invalid} | unverifiable: ${citationCounts.unverifiable}`);
      if (citationCounts.partial || citationCounts.invalid) {
        console.log('  review with: nexus audit run (citation-invalid findings)');
      }
      console.log('');
      console.log('stale-memory maintenance:');
      console.log(`  prune candidates: ${pruning.candidates}`);
      console.log(`  candidates with prior lifetime access: ${pruning.candidatesWithPriorAccess}`);
      if (pruning.lastRun) {
        console.log(`  last prune run: ${pruning.lastRun.ts} — ${pruning.lastRun.removed}/${pruning.lastRun.candidates} removed, ${pruning.lastRun.conflicts} conflicts`);
      } else {
        console.log('  last prune run: never recorded');
      }
      console.log(`  audit apply reports: ${auditing.reportCount}`);
      if (auditing.lastRun) {
        console.log(`  last audit apply: ${auditing.lastRun.completed_at} — ${auditing.lastRun.status}, ${auditing.lastRun.completed_action_ids.length} actions`);
      } else {
        console.log('  last audit apply: never recorded');
      }
      if (opts.staleDetails) {
        console.log('  memory decisions:');
        for (const memory of [...memories].sort((left, right) => left.id.localeCompare(right.id))) {
          console.log(`    ${memory.id}: ${assessPruneEligibility(memory).reason}`);
        }
      }
    });

  program
    .command('metrics')
    .description('Show injection token overhead stats')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      const records = await readMetrics();
      if (records.length === 0) {
        console.log('No injection metrics recorded yet. Metrics are captured each time the context hook fires.');
        return;
      }

      const s = summarize(records);

      if (opts.json) {
        console.log(JSON.stringify(s, null, 2));
        return;
      }

      console.log('\nInjection metrics\n');
      console.log(`  Total turns recorded   : ${s.totalTurns}`);
      console.log(`  Total tokens injected  : ${s.totalTokens.toLocaleString()}`);
      console.log(`  Avg tokens / turn      : ${s.avgTokensPerTurn.toLocaleString()}`);
      console.log(`  Avg memories / turn    : ${s.avgMemoriesPerTurn}`);
      console.log(`  Avg hook duration      : ${s.avgDurationMs}ms`);

      if (s.dailyTokens.length > 0) {
        const spark = sparkline(s.dailyTokens.map((d) => d.tokens));
        const first = s.dailyTokens[0].date;
        const last = s.dailyTokens[s.dailyTokens.length - 1].date;
        console.log(`\nDaily tokens (${first} → ${last})`);
        console.log(`  ${spark}`);
      }

      if (s.sessions.length > 0) {
        console.log('\nRecent sessions (by day)');
        for (const sess of s.sessions) {
          console.log(
            `  ${sess.date}  ${String(sess.turns).padStart(3)} turns  ${sess.totalTokens.toLocaleString().padStart(7)} tokens  (~${sess.avgTokens}/turn)`,
          );
        }
      }

      if (s.topMemories.length > 0) {
        console.log('\nTop injected memories');
        for (const { id, count } of s.topMemories) {
          console.log(`  ${id.padEnd(45)} ${count}×`);
        }
      }

      console.log('');
    });

  program
    .command('history <id>')
    .description('Show git history for a memory file')
    .option('-n, --limit <n>', 'Max commits to show', '10')
    .option('--diff', 'Show full diff for each commit')
    .action(async (id) => {
      const memory = await getMemory(id);
      if (!memory) {
        console.error(`Memory not found: ${id}`);
        process.exit(1);
      }

      const isGit = spawnSync(
        'git',
        [
          '-C',
          memory.filePath.split('/').slice(0, -1).join('/'),
          'rev-parse',
          '--git-dir',
        ],
        {
          encoding: 'utf-8',
        },
      );

      if (isGit.status !== 0) {
        console.log(
          `Vault is not a git repository. No history available for ${id}.`,
        );
        console.log(`File: ${memory.filePath}`);
        return;
      }

      const args = ['log', '--oneline', '--follow', '--', memory.filePath];
      const log = spawnSync('git', args, { encoding: 'utf-8', cwd: '/' });

      if (!log.stdout?.trim()) {
        console.log(`No git history for ${id}.`);
        console.log(`File: ${memory.filePath}`);
        console.log(
          'Tip: track your vault in git to enable history. Run: git init && git add . && git commit -m "init vault"',
        );
        return;
      }

      console.log(`History for ${id} (${memory.filePath}):\n`);
      console.log(log.stdout.trim());
    });

  program
    .command('export <outDir>')
    .description('Export all memories and episodes to a directory')
    .action(async (outDir) => {
      const manifest = await exportVault(outDir);
      console.log(
        `Exported ${manifest.memoryCount} memories + ${manifest.episodeCount} episodes to: ${outDir}`,
      );
      console.log(`Manifest: ${outDir}/_manifest.json`);
    });

  program
    .command('import <srcDir>')
    .description('Import memories and episodes from an export directory')
    .option('--merge', 'Overwrite existing files (default: skip conflicts)')
    .option('--dry-run', 'Preview without writing')
    .action(async (srcDir, opts) => {
      const { imported, skipped, errors } = await importVault(srcDir, {
        merge: opts.merge,
        dryRun: opts.dryRun,
      });
      console.log(
        `${opts.dryRun ? '[dry-run] ' : ''}Imported: ${imported}, Skipped: ${skipped}`,
      );
      if (errors.length) {
        console.log(`Errors (${errors.length}):`);
        for (const e of errors) console.log(`  ${e}`);
      }
    });

  program
    .command('reflect')
    .description(
      'Consolidate memories via Claude — merge duplicates, prune stale, improve clarity',
    )
    .option('--dry-run', 'Preview changes without applying')
    .option('-t, --type <type>', 'Only reflect on a specific memory type')
    .option('-v, --verbose', "Show Claude's raw response")
    .action(async (opts) => {
      await reflect({
        dryRun: opts.dryRun,
        type: opts.type,
        verbose: opts.verbose,
      });
    });

  program
    .command('extract')
    .description('Extract memories and episode from transcript (used by Stop hook)')
    .option('--hook', 'Read Stop event JSON from stdin')
    .option('--transcript <path>', 'Path to transcript JSONL file')
    .option('--session-id <id>', 'Session ID')
    .option('--cwd <path>', 'Working directory for project detection')
    .action(async (opts) => {
      let transcriptPath: string | undefined;
      let sessionId: string | undefined;
      let cwd: string | undefined;

      if (opts.hook) {
        const raw = await new Promise<string>((resolve) => {
          let buf = '';
          process.stdin.setEncoding('utf-8');
          process.stdin.on('data', (chunk: string) => { buf += chunk; });
          process.stdin.on('end', () => resolve(buf));
        });
        try {
          const event = JSON.parse(raw) as { transcript_path?: string; session_id?: string; cwd?: string };
          transcriptPath = event.transcript_path;
          sessionId = event.session_id;
          cwd = event.cwd;
        } catch {
          process.exit(0);
        }
      } else {
        transcriptPath = opts.transcript;
        sessionId = opts.sessionId;
        cwd = opts.cwd;
      }

      // Codex Stop events may omit transcript_path; resolve its rollout by session.
      if (!transcriptPath && sessionId) transcriptPath = await findCodexTranscript(sessionId);
      if (!transcriptPath) process.exit(0);

      await extract({ transcriptPath, sessionId, cwd });
    });

  const episode = program
    .command('episode')
    .description('Work episode subcommands');

  episode
    .command('add <summary>')
    .description('Record a work episode')
    .requiredOption('--title <title>', 'Short title for the episode')
    .option('--project <project>', 'Project name')
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--memories <ids>', 'Comma-separated memory IDs referenced')
    .action(async (summary, opts) => {
      const ep = await saveEpisode({
        title: opts.title,
        summary,
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : [],
        memoryIds: opts.memories
          ? opts.memories.split(',').map((t: string) => t.trim())
          : [],
      });
      console.log(`Saved episode: ${ep.id}`);
    });

  episode
    .command('list')
    .description('List recent episodes')
    .option('--project <project>', 'Filter by project')
    .option('--tags <tags>', 'Filter by tags (comma-separated)')
    .option('-n, --limit <n>', 'Max results', '10')
    .option('--month <ym>', 'Filter to month, e.g. 2026-06')
    .option('-v, --verbose', 'Show full summaries')
    .option(
      '--hook',
      'Output hookSpecificOutput JSON for SessionStart hooks',
    )
    .action(async (opts) => {
      const hookInput = opts.hook ? await readStdin() : '';
      const activeProject = opts.project
        ? normalizeProjectId(opts.project)
        : opts.hook
          ? projectFromHookInput(hookInput)
          : undefined;
      const episodes = await listEpisodes({
        ...(opts.hook
          ? { scopeProject: activeProject ?? '' }
          : { project: opts.project }),
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : undefined,
        limit: parseInt(opts.limit),
        yearMonth: opts.month,
      });

      if (opts.hook) {
        if (episodes.length === 0) return;
        const lines: string[] = ['Recent work episodes:'];
        for (const e of episodes) {
          lines.push(`\n## ${e.title}`);
          lines.push(
            `Date: ${e.created}${e.project ? ` | Project: ${e.project}` : ''}`,
          );
          if (e.tags.length) lines.push(`Tags: ${e.tags.join(', ')}`);
          lines.push(e.summary);
        }
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'SessionStart',
              additionalContext: lines.join('\n'),
            },
          }) + '\n',
        );
        return;
      }

      if (episodes.length === 0) {
        console.log('No episodes found.');
        return;
      }
      console.log(`${episodes.length} episodes:`);
      for (const e of episodes) {
        if (opts.verbose) {
          console.log(`\n## ${e.id}`);
          console.log(
            `Title: ${e.title} | Date: ${e.created}${e.project ? ` | Project: ${e.project}` : ''}`,
          );
          console.log(`Tags: ${e.tags.join(', ') || 'none'}`);
          console.log(`\n${e.summary}`);
        } else {
          console.log(
            `  ${e.id.padEnd(50)} ${e.created}  ${e.title.slice(0, 60)}`,
          );
        }
      }
    });

  episode
    .command('get <id>')
    .description('Fetch an episode by ID')
    .action(async (id) => {
      const ep = await getEpisode(id);
      if (!ep) {
        console.error(`Episode not found: ${id}`);
        process.exit(1);
      }
      console.log(`\n## ${ep.id}`);
      console.log(
        `Title: ${ep.title} | Date: ${ep.created}${ep.project ? ` | Project: ${ep.project}` : ''}`,
      );
      console.log(`Tags: ${ep.tags.join(', ') || 'none'}`);
      if (ep.memoryIds.length)
        console.log(`Memories: ${ep.memoryIds.join(', ')}`);
      console.log(`\n${ep.summary}`);
    });

  const provenance = program
    .command('provenance')
    .description('Provenance subcommands');

  provenance
    .command('backfill')
    .description(
      'Emit synthetic created events for memories that predate provenance tracking. Idempotent — skips memories already in the log.',
    )
    .option('--dry-run', 'Preview without writing anything')
    .action(async (opts) => {
      const { readAllMemories, getVaultPath } = await import('../vault.js');
      const { backfillProvenance } = await import('../provenance.js');

      const vaultPath = await getVaultPath();
      const memories = await readAllMemories(vaultPath);

      console.log(`Vault: ${vaultPath}`);
      console.log(`Memories: ${memories.length}`);
      if (opts.dryRun) console.log('DRY RUN — no events will be written\n');

      const { written, skipped } = await backfillProvenance(vaultPath, memories, {
        dryRun: opts.dryRun,
      });

      console.log(`\nWritten: ${written.length}`);
      console.log(`Skipped (already logged): ${skipped}`);
      if (opts.dryRun) console.log('\n(dry run — nothing written)');
    });

  program
    .command('viz')
    .description('Launch memory visualizer in the browser')
    .option('-p, --port <port>', 'Port to listen on', '7842')
    .option('-t, --threshold <n>', 'Cosine similarity edge threshold (0–1)', '0.72')
    .action(async (opts) => {
      const { startVizServer } = await import('../viz/server.js');
      const port = parseInt(opts.port, 10);
      const threshold = parseUnitFloat(opts.threshold);
      await startVizServer(port, threshold);
    });

  // No args → show banner
  if (process.argv.length <= 2) {
    printBanner();
    return;
  }

  program.parseAsync(process.argv).catch((err) => {
    console.error(`\x1b[31m${err.message}\x1b[0m`);
    process.exit(1);
  });
}

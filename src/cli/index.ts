#!/usr/bin/env node
import { InvalidArgumentError, program } from 'commander';
import { spawnSync, spawn } from 'child_process';
import { existsSync } from 'fs';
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
  loadConfig,
  saveConfig,
  getVaultPath,
  type MemoryType,
  type Tier,
} from '../vault.js';
import {
  embed,
  searchSimilar,
  rebuildIndex,
  memoryEmbedText,
} from '../embeddings.js';
import { migrate } from '../migrate.js';
import { saveEpisode, listEpisodes, getEpisode } from '../episodes.js';
import { reflect } from '../reflect.js';
import { extract } from '../extract.js';
import { exportVault, importVault } from '../export.js';
import { injectClaudeHooks, configureGitHooks, checkTokExtraction } from '../setup.js';
import { recordInjection, readMetrics, summarize, sparkline } from '../metrics.js';
import { mergeSemanticHits } from '../context.js';

const BANNER = `
\x1b[36m __   __     ______     __  __     __  __     ______
/\\ "-.\\ \\   /\\  ___\\   /\\_\\_\\_\\   /\\ \\/\\ \\   /\\  ___\\
\\ \\ \\-.  \\  \\ \\  __\\   \\/_/\\_\\/_  \\ \\ \\_\\ \\  \\ \\___  \\
 \\ \\_\\\\"\\_\\  \\ \\_____\\   /\\_\\/\\_\\  \\ \\_____\\  \\/\\_____\\
  \\/_/ \\/_/   \\/_____/   \\/_/\\/_/   \\/_____/   \\/_____/\x1b[0m
\x1b[2m    cognitive memory vault · v${process.env.npm_package_version || '1.0.0'}\x1b[0m
`;

export function parseUnitFloat(value: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new InvalidArgumentError('must be a number between 0 and 1');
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

function printMemory(m: any, verbose = false) {
  if (verbose) {
    console.log(`\n## ${m.id}`);
    console.log(
      `Type: ${m.type} | Tier: ${m.tier || 'global'}${m.project ? `/${m.project}` : ''} | Tags: ${m.tags.join(', ') || 'none'} | Weight: ${m.weight}`,
    );
    console.log(
      `Created: ${m.created} | Last accessed: ${m.last_accessed || '—'} | Access count: ${m.access_count ?? 0}`,
    );
    console.log(`\n${m.content}`);
  } else {
    const tier =
      m.tier === 'project' && m.project ? `project/${m.project}` : 'global';
    console.log(
      `  ${m.id.padEnd(40)} [${m.type}/${tier}] ${m.content.split('\n')[0].slice(0, 50)}`,
    );
  }
}

/** True if `cmd` is on PATH and runnable. Assumes `cmd --version` succeeds. */
function commandExists(cmd: string): boolean {
  const result = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

/**
 * True if `cmd` resolves on PATH. Unlike commandExists() this does not execute
 * the command — BSD `script`, for one, has no --version and exits non-zero.
 */
function commandOnPath(cmd: string): boolean {
  const result = spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
  return result.status === 0;
}

/**
 * Read a line from the terminal without echoing it. For secrets only.
 *
 * Uses raw stdin rather than readline: readline echoes, so hiding input means
 * monkey-patching process.stdout.write, and that interacts badly with pastes.
 * Raw mode receives a paste as plain data with nothing echoed at all.
 */
function promptHidden(query: string): Promise<string> {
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

/**
 * Platforms whose script(1) takes the BSD argument order. Gating on `darwin`
 * alone sends FreeBSD/OpenBSD/NetBSD down the util-linux path, where the
 * invocation fails and the user is told setup-token was at fault.
 */
const BSD_PLATFORMS = new Set(['darwin', 'freebsd', 'openbsd', 'netbsd']);

/** True if a pty can be allocated for a child process on this system. */
function ptyAvailable(): boolean {
  return process.platform !== 'win32' && commandOnPath('script');
}

/**
 * Run a command under a pseudo-terminal, relaying its output while capturing it.
 *
 * Some CLIs (notably `claude setup-token`) refuse to print secrets when stdout
 * is a plain pipe, so a normal spawn+capture yields nothing and blocks. script(1)
 * gives the child a real TTY that we own: its check passes, the user still sees
 * the session live, and we get the text. Returns null when no pty is available
 * (Windows, or script(1) missing) so the caller can fall back.
 */
function runWithPty(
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
      // relay writes the token verbatim into `nexus auth login | tee log`,
      // CI job logs, and terminal scrollback, defeating every other
      // precaution in this file.
      process.stdout.write(redactTokens(chunk));
    });
    child.on('error', (err) => {
      console.error(`  (could not run script(1): ${err.message})`);
      resolve({ code: 1, output });
    });
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

/** Strip bracketed-paste markers and control characters from raw terminal input. */
function sanitize(input: string): string {
  return input
    .replace(/\u001b\[20[01]~/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
}

export function runCli() {
  program
    .name('nexus')
    .description('Cognitive memory vault CLI')
    .version('1.0.0', '-V, --version');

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
      if (opts.vault) await saveConfig({ vaultPath: opts.vault });
      const { vaultPath, created } = await initVault();
      console.log(
        `${created ? 'Created' : 'Initialized'} vault at: ${vaultPath}`,
      );

      const { injected, skipped } = await injectClaudeHooks();
      for (const label of injected) console.log(`  ✓ Injected hook: ${label}`);
      for (const label of skipped)
        console.log(`  · Skipped (already present): ${label}`);

      const gitResult = configureGitHooks(process.cwd());
      if (gitResult.alreadySet) {
        console.log('  · Skipped (already present): git core.hooksPath → .githooks');
      } else if (gitResult.configured) {
        console.log('  ✓ Configured git core.hooksPath → .githooks (auto-rebuild on merge/checkout)');
      }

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
    .action(async (content, opts) => {
      const memory = await saveMemory({
        content,
        type: opts.type as MemoryType,
        tier: opts.tier as Tier,
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : [],
        title: opts.title,
        weight: opts.weight,
        confidence: opts.confidence,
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
      });

      const seen = new Set<string>(kwResults.map((m) => m.id));
      const results: Array<(typeof kwResults)[number] & { _source?: string }> = kwResults.map(
        (m) => ({ ...m, _source: 'keyword' }),
      );

      // Vector pass — same path the hook uses
      try {
        const vaultPath = await getVaultPath();
        const allMems = await listMemories();
        const queryVec = await embed(query);
        const hits = await searchSimilar(vaultPath, queryVec, { limit });
        const memMap = new Map(allMems.map((m) => [m.id, m]));
        const semanticHits = mergeSemanticHits(hits, memMap, seen);
        for (const m of semanticHits) {
          // Apply the same type/tier/project filters the keyword pass used
          if (typeFilter && m.type !== typeFilter) continue;
          if (tierFilter && m.tier !== tierFilter) continue;
          if (opts.project && m.project !== opts.project) continue;
          results.push({ ...m, score: 0, _source: 'semantic' });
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
        if (opts.why && (m as any).scoreBreakdown) {
          const b = (m as any).scoreBreakdown;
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
    .option('-v, --verbose', 'Show full content')
    .action(async (opts) => {
      const memories = await listMemories({
        type: opts.type as MemoryType | undefined,
        tier: opts.tier as Tier | undefined,
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : undefined,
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
      const memories = await listMemories();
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
          await import('../embeddings.js').then(({ upsertEmbedding }) =>
            upsertEmbedding(vaultPath, m.id, memoryEmbedText(m), {
              type: m.type,
              tier: m.tier,
              project: m.project,
              filePath: m.filePath,
            }),
          );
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
    .option('--high-weight-cap <n>', 'Max always-on high-weight memories to inject', '3')
    .action(async (query: string | undefined, opts) => {
      const startMs = Date.now();
      let resolvedQuery = query?.trim() || '';

      if (opts.hook) {
        const raw = await new Promise<string>((resolve) => {
          let buf = '';
          process.stdin.setEncoding('utf-8');
          process.stdin.on('data', (chunk: string) => {
            buf += chunk;
          });
          process.stdin.on('end', () => resolve(buf));
        });
        try {
          const parsed = JSON.parse(raw);
          resolvedQuery = (parsed.prompt || parsed.message || '').slice(0, 400);
        } catch {
          resolvedQuery = raw.trim().slice(0, 400);
        }
      }

      const limit = parseInt(opts.limit);
      const highWeightCap = parseInt(opts.highWeightCap || '3');

      // Keyword search when query is meaningful
      const allMemories: any[] = [];
      const seen = new Set<string>();
      let embedMs: number | undefined;
      let searchMs: number | undefined;
      let semanticRan = false;

      if (resolvedQuery.length >= 3) {
        const kwResults = await searchMemories(resolvedQuery, { limit });
        for (const m of kwResults) {
          allMemories.push(m);
          seen.add(m.id);
        }

        if (opts.semantic) {
          const vaultPath = await getVaultPath();
          const allMems = await listMemories();

          const embedStart = Date.now();
          const queryVec = await embed(resolvedQuery);
          embedMs = Date.now() - embedStart;

          const searchStart = Date.now();
          const hits = await searchSimilar(vaultPath, queryVec, { limit });
          searchMs = Date.now() - searchStart;

          const memMap = new Map(allMems.map((m) => [m.id, m]));
          const semanticHits = mergeSemanticHits(hits, memMap, seen);
          for (const m of semanticHits) allMemories.push(m);
          semanticRan = true;
        }
      }

      // Always include top N high-weight memories not surfaced by search
      // listMemories() returns sorted by weight DESC, so first N >= threshold = highest weight
      const topMems = await listMemories(
        opts.project ? { project: opts.project } : undefined,
      );
      const globalTopMems = opts.project ? await listMemories() : topMems;
      let hwCount = 0;
      for (const m of globalTopMems) {
        if (hwCount >= highWeightCap) break;
        if (m.weight >= 0.7 && !seen.has(m.id)) {
          allMemories.push(m);
          seen.add(m.id);
          hwCount++;
        }
      }
      if (opts.project) {
        for (const m of topMems.slice(0, highWeightCap)) {
          if (!seen.has(m.id)) {
            allMemories.push(m);
            seen.add(m.id);
          }
        }
      }

      if (allMemories.length === 0) return;

      const typeOrder = [        'preference',
        'pattern',
        'context',
        'style',
        'decision',
      ];
      const typeLabels: Record<string, string> = {
        preference: 'Preferences',
        pattern: 'Patterns',
        context: 'Context',
        style: 'Style',
        decision: 'Decisions',
      };

      function extractFirstLine(content: string): string {
        const firstLine = content.trim().split('\n')[0].trim();
        if (
          firstLine.startsWith('[{"text":') ||
          firstLine.startsWith('[{ "text":')
        ) {
          try {
            const parsed = JSON.parse(firstLine);
            if (Array.isArray(parsed) && parsed[0]?.text) {
              return parsed[0].text.split('\n')[0].trim().slice(0, 100);
            }
          } catch {
            /* fall through */
          }
        }
        return firstLine.slice(0, 100);
      }

      const groups = new Map<string, string[]>();
      for (const type of typeOrder) groups.set(type, []);
      for (const m of allMemories) {
        const type = m.type as string;
        if (!groups.has(type)) groups.set(type, []);
        groups.get(type)!.push(extractFirstLine(m.content));
      }

      const lines: string[] = ['[Nexus context]'];
      for (const [type, items] of groups) {
        if (items.length === 0) continue;
        const label = typeLabels[type] || type;
        lines.push(`\n${label}:`);
        for (const item of items) lines.push(`- ${item}`);
      }
      process.stdout.write(lines.join('\n') + '\n');

      recordInjection({
        ts: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        memoryCount: allMemories.length,
        estimatedTokens: Math.round(lines.join('\n').length / 4),
        memoryIds: allMemories.map((m: any) => m.id),
        ...(embedMs !== undefined ? { embedMs } : {}),
        ...(searchMs !== undefined ? { searchMs } : {}),
        semantic: semanticRan,
      }).catch(() => {});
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
        }),
        embed(query),
      ]);

      const limit = parseInt(opts.limit);
      const hits = await searchSimilar(vaultPath, queryVec, {
        limit,
        type: opts.type,
        tier: opts.tier,
        project: opts.project,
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
        .filter(Boolean) as Array<any>;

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

  const auth = program
    .command('auth')
    .description('Manage Anthropic credentials for extraction and reflection');

  auth
    .command('login')
    .description('Store a Claude subscription token (via `claude setup-token`)')
    .option('--token <token>', 'Use this token instead of running `claude setup-token`')
    .action(async (opts) => {
      let token: string | undefined = opts.token?.trim();

      if (!token) {
        // commandOnPath, not commandExists: the latter runs `claude --version`,
        // which cannot execute npm's claude.cmd shim on Windows and would report
        // a working install as missing.
        if (!commandOnPath('claude')) {
          console.error(
            'The `claude` CLI is not on your PATH, so a subscription token cannot be generated.',
          );
          console.error(
            'Install Claude Code (npm install -g @anthropic-ai/claude-code), or pass a token directly:',
          );
          console.error('  nexus auth login --token <token>');
          process.exitCode = 1;
          return;
        }

        const pty = ptyAvailable();

        // Bail BEFORE spawning. `claude setup-token` asks for confirmation and
        // waits on a browser approval, so it needs a real terminal on stdin —
        // a pty only solves stdout (making it print the token). Spawned without
        // an interactive stdin it launches its TUI and hangs forever, which is
        // exactly the failure this guard exists to prevent.
        if (!process.stdin.isTTY) {
          console.error('`nexus auth login` needs an interactive terminal.');
          console.error('Generate the token in a terminal and pass it in:');
          console.error('  claude setup-token');
          console.error('  nexus auth login --token <token>');
          process.exitCode = 1;
          return;
        }

        console.log('Running `claude setup-token` — approve the request in your browser.\n');

        if (pty) {
          // Preferred path: a pty makes setup-token print the token, which we
          // read directly. No paste needed.
          const { code, output } = await runWithPty('claude', ['setup-token']);
          // Strip control bytes and ANSI before matching: the pty stream carries
          // echo artifacts and any decoration setup-token emits, and a stray byte
          // mid-token would otherwise yield a silently truncated match.
          token = sanitize(output).match(/sk-ant-[A-Za-z0-9_-]{20,}/)?.[0];

          if (!token) {
            console.error(
              code === 0
                ? '\nsetup-token finished but printed no token this version can read.'
                : '\n`claude setup-token` did not complete.',
            );
            console.error('Generate the token manually and pass it in:');
            console.error('  claude setup-token');
            console.error('  nexus auth login --token <token>');
            process.exitCode = 1;
            return;
          }
        } else {
          // No pty (Windows, or script(1) missing): run it visibly and paste.
          const result = spawnSync('claude', ['setup-token'], { stdio: 'inherit' });
          if (result.error || result.status !== 0) {
            console.error('\n`claude setup-token` did not complete.');
            console.error('Re-run `nexus auth login`, or pass the token directly:');
            console.error('  nexus auth login --token <token>');
            process.exitCode = 1;
            return;
          }
          console.log('');
          token = await promptHidden('Paste the token here (input hidden): ');
        }
      }

      const checked = validateToken(token ?? '');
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

      const { callClaude, lastLLMFailure, describeLLMFailure } = await import('../llm.js');
      process.stdout.write('\nVerifying against the API... ');
      const response = await callClaude({
        model: 'claude-haiku-4-5',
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

  program
    .command('status')
    .description('Show vault stats')
    .action(async () => {
      const memories = await listMemories();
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
      'Output JSON {"additional_context":"..."} for SessionStart hooks',
    )
    .action(async (opts) => {
      const episodes = await listEpisodes({
        project: opts.project,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : undefined,
        limit: parseInt(opts.limit),
        yearMonth: opts.month,
      });

      if (opts.hook) {
        if (episodes.length === 0) {
          process.stdout.write('{"additional_context":""}\n');
          return;
        }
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
          JSON.stringify({ additional_context: lines.join('\n') }) + '\n',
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

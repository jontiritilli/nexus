#!/usr/bin/env node
import { program } from 'commander';
import { execSync } from 'child_process';
import {
  initVault,
  saveMemory,
  searchMemories,
  listMemories,
  getMemory,
  deleteMemory,
  pruneMemories,
  loadConfig,
  saveConfig,
  getVaultPath,
  type MemoryType,
  type Tier,
} from '../vault.js';
import {
  embed,
  cosineSim,
  loadEmbeddingIndex,
  saveEmbeddingIndex,
  memoryEmbedText,
} from '../embeddings.js';
import { migrate } from '../migrate.js';

function printMemory(m: any, verbose = false) {
  if (verbose) {
    console.log(`\n## ${m.id}`);
    console.log(
      `Type: ${m.type} | Tier: ${m.tier || 'global'}${m.project ? `/${m.project}` : ''} | Tags: ${m.tags.join(', ') || 'none'} | Weight: ${m.weight}`,
    );
    console.log(`Created: ${m.created} | Last accessed: ${m.last_accessed || '—'} | Access count: ${m.access_count ?? 0}`);
    console.log(`\n${m.content}`);
  } else {
    const tier = m.tier === 'project' && m.project ? `project/${m.project}` : 'global';
    console.log(
      `  ${m.id.padEnd(40)} [${m.type}/${tier}] ${m.content.split('\n')[0].slice(0, 50)}`,
    );
  }
}

export function runCli() {
  program
    .name('nexus')
    .description('Personal memory vault CLI')
    .version('1.0.0');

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
    });

  program
    .command('add <content>')
    .description('Save a new memory')
    .option('-t, --type <type>', 'Memory type: preference|pattern|context|style', 'preference')
    .option('--tier <tier>', 'Tier: global|project', 'global')
    .option('--project <project>', 'Project name (required when tier=project)')
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--title <title>', 'Short title for ID generation')
    .option('--weight <weight>', 'Importance 0-1', '0.5')
    .option('--confidence <confidence>', 'Confidence 0-1', '1.0')
    .action(async (content, opts) => {
      const memory = await saveMemory({
        content,
        type: opts.type as MemoryType,
        tier: opts.tier as Tier,
        project: opts.project,
        tags: opts.tags ? opts.tags.split(',').map((t: string) => t.trim()) : [],
        title: opts.title,
        weight: parseFloat(opts.weight),
        confidence: parseFloat(opts.confidence),
      });
      console.log(`Saved: ${memory.id} [${memory.tier}${memory.project ? `/${memory.project}` : ''}]`);
    });

  program
    .command('search <query>')
    .description('Search memories')
    .option('-t, --type <type>', 'Filter by type')
    .option('--tier <tier>', 'Filter by tier: global|project')
    .option('--project <project>', 'Filter by project name')
    .option('-n, --limit <n>', 'Max results', '5')
    .option('-v, --verbose', 'Show full content')
    .action(async (query, opts) => {
      const results = await searchMemories(query, {
        type: opts.type as MemoryType | undefined,
        tier: opts.tier as Tier | undefined,
        project: opts.project,
        limit: parseInt(opts.limit),
      });
      if (results.length === 0) {
        console.log(`No memories found for: "${query}"`);
        return;
      }
      console.log(`${results.length} results for "${query}":`);
      for (const m of results) printMemory(m, opts.verbose);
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
        tags: opts.tags ? opts.tags.split(',').map((t: string) => t.trim()) : undefined,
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
      execSync(`${editor} ${JSON.stringify(memory.filePath)}`, {
        stdio: 'inherit',
      });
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
    .option('--force', 'Re-embed memories already in the index')
    .action(async (opts) => {
      const vaultPath = await getVaultPath();
      const [memories, index] = await Promise.all([
        listMemories(),
        loadEmbeddingIndex(vaultPath),
      ]);

      const toIndex = opts.force
        ? memories
        : memories.filter((m) => !index[m.id]);
      if (toIndex.length === 0) {
        console.log('All memories are already indexed.');
        return;
      }

      console.log(
        `Indexing ${toIndex.length} memor${toIndex.length === 1 ? 'y' : 'ies'}...`,
      );
      for (let i = 0; i < toIndex.length; i++) {
        const m = toIndex[i];
        index[m.id] = await embed(memoryEmbedText(m));
        process.stdout.write(`\r  ${i + 1}/${toIndex.length} — ${m.id}`);
      }
      await saveEmbeddingIndex(vaultPath, index);
      console.log(
        `\nDone. ${toIndex.length} memor${toIndex.length === 1 ? 'y' : 'ies'} indexed.`,
      );
    });

  program
    .command('similar <query>')
    .description('Semantic similarity search using the embedding index')
    .option('-t, --type <type>', 'Filter by type')
    .option('-n, --limit <n>', 'Max results', '5')
    .option('-v, --verbose', 'Show full content')
    .action(async (query, opts) => {
      const vaultPath = await getVaultPath();
      const [memories, index, queryVec] = await Promise.all([
        listMemories({ type: opts.type as MemoryType | undefined }),
        loadEmbeddingIndex(vaultPath),
        embed(query),
      ]);

      const indexed = memories.filter((m) => index[m.id]);
      if (indexed.length === 0) {
        console.log('No embeddings indexed yet. Run `nexus index` first.');
        return;
      }

      const limit = parseInt(opts.limit);
      const results = indexed
        .map((m) => ({ ...m, score: cosineSim(queryVec, index[m.id]) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);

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
    .action(async () => {
      console.log('Migrating flat memories to global/ tier...');
      const { migrated, skipped } = await migrate();
      console.log(`Done. ${migrated} migrated, ${skipped} skipped.`);
    });

  program
    .command('prune')
    .description('Age out unused memories and report conflicts')
    .option('--dry-run', 'Preview without deleting')
    .option('--max-age <days>', 'Max days since last access (default: 90)', '90')
    .action(async (opts) => {
      const { removed, conflicts } = await pruneMemories({
        dryRun: opts.dryRun,
        maxAgeDays: parseInt(opts.maxAge),
      });
      if (removed.length > 0) {
        console.log(`${opts.dryRun ? '[dry-run] Would remove' : 'Removed'} ${removed.length} memories:`);
        for (const id of removed) console.log(`  - ${id}`);
      } else {
        console.log('No memories to prune.');
      }
      if (conflicts.length > 0) {
        console.log(`\n${conflicts.length} conflict(s) detected (same id in global + project):`);
        for (const [a, b] of conflicts) console.log(`  ${a} vs ${b}`);
      }
    });

  program
    .command('status')
    .description('Show vault stats')
    .action(async () => {
      const memories = await listMemories();
      const global = memories.filter(m => m.tier === 'global').length;
      const byProject = new Map<string, number>();
      for (const m of memories.filter(m => m.tier === 'project')) {
        byProject.set(m.project, (byProject.get(m.project) ?? 0) + 1);
      }
      console.log(`global: ${global} memories`);
      for (const [proj, count] of [...byProject.entries()].sort()) {
        console.log(`project/${proj}: ${count} memories`);
      }
      console.log(`total: ${memories.length}`);
    });

  program.parseAsync(process.argv).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

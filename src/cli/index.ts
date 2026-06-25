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
  loadConfig,
  saveConfig,
  getVaultPath,
  type MemoryType,
} from '../vault.js';
import {
  embed,
  cosineSim,
  loadEmbeddingIndex,
  saveEmbeddingIndex,
  memoryEmbedText,
} from '../embeddings.js';

function printMemory(m: any, verbose = false) {
  if (verbose) {
    console.log(`\n## ${m.id}`);
    console.log(
      `Type: ${m.type} | Tags: ${m.tags.join(', ') || 'none'} | Weight: ${m.weight}`,
    );
    console.log(`Created: ${m.created}`);
    console.log(`\n${m.content}`);
  } else {
    console.log(
      `  ${m.id.padEnd(40)} [${m.type}] ${m.content.split('\n')[0].slice(0, 60)}`,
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
    .option(
      '-t, --type <type>',
      'Memory type: preference|pattern|context|style',
      'preference',
    )
    .option('--tags <tags>', 'Comma-separated tags')
    .option('--title <title>', 'Short title for ID generation')
    .option('--weight <weight>', 'Importance 0-1', '0.5')
    .action(async (content, opts) => {
      const memory = await saveMemory({
        content,
        type: opts.type as MemoryType,
        tags: opts.tags
          ? opts.tags.split(',').map((t: string) => t.trim())
          : [],
        title: opts.title,
        weight: parseFloat(opts.weight),
      });
      console.log(`Saved: ${memory.id}`);
    });

  program
    .command('search <query>')
    .description('Search memories')
    .option('-t, --type <type>', 'Filter by type')
    .option('-n, --limit <n>', 'Max results', '5')
    .option('-v, --verbose', 'Show full content')
    .action(async (query, opts) => {
      const results = await searchMemories(query, {
        type: opts.type as MemoryType | undefined,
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
    .option('--tags <tags>', 'Filter by tags (comma-separated)')
    .option('-v, --verbose', 'Show full content')
    .action(async (opts) => {
      const memories = await listMemories({
        type: opts.type as MemoryType | undefined,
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

  program.parseAsync(process.argv).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

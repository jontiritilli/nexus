#!/usr/bin/env node

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';

const dryRun = process.argv.includes('--dry-run');
const configPath = join(homedir(), '.nexus', 'config.json');
const config = JSON.parse(await readFile(configPath, 'utf-8'));
const vaultPath = config.vaultPath.replace(/^~/, homedir());

async function markdownFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '_lancedb') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await markdownFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
  }

  return files;
}

let scanned = 0;
let cleaned = 0;

for (const filePath of await markdownFiles(vaultPath)) {
  scanned++;
  const raw = await readFile(filePath, 'utf-8');
  const parsed = matter(raw);
  const content = parsed.content.replace(/\n## Related\n[\s\S]*$/, '').trimEnd();
  if (content === parsed.content.trimEnd()) continue;

  cleaned++;
  if (!dryRun) {
    await writeFile(filePath, matter.stringify(content, parsed.data), 'utf-8');
  }
}

console.log(`${dryRun ? 'Would clean' : 'Cleaned'} ${cleaned} of ${scanned} Markdown files.`);

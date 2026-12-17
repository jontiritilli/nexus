import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SelectionRecord } from './selection-types.js';

/**
 * Local log of delivered selections, so inspection can replay them.
 * Records hold IDs, revisions, forms, and token counts only, never memory
 * bodies. The one free-text field is the query. It stays in this local file
 * (mode 600) and is never sent anywhere by this module.
 */
const DEFAULT_PATH = join(homedir(), '.nexus', 'selections.jsonl');
const KEEP = 200;
const PRUNE_AT = 400;

export interface SelectionLogOptions {
  path?: string;
}

export function newSelectionId(): string {
  const bytes = randomBytes(8);
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return `sel-${n.toString(36).padStart(10, '0').slice(0, 10)}`;
}

function parseLines(raw: string): SelectionRecord[] {
  const out: SelectionRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as SelectionRecord;
      if (rec && typeof rec.selectionId === 'string') out.push(rec);
    } catch {
      // Skip corrupt lines.
    }
  }
  return out;
}

async function readAll(path: string): Promise<SelectionRecord[]> {
  try {
    return parseLines(await readFile(path, 'utf-8'));
  } catch {
    return [];
  }
}

export async function appendSelection(record: SelectionRecord, opts?: SelectionLogOptions): Promise<void> {
  const path = opts?.path ?? DEFAULT_PATH;
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, JSON.stringify(record) + '\n', { encoding: 'utf-8', mode: 0o600 });
  await chmod(path, 0o600).catch(() => {});
  const raw = await readFile(path, 'utf-8').catch(() => '');
  // Cheap line count before parsing.
  if (raw.split('\n').length - 1 <= PRUNE_AT) return;
  const kept = parseLines(raw).slice(-KEEP);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + '\n', { encoding: 'utf-8', mode: 0o600 });
  await rename(tmp, path);
}

export async function readSelection(selectionId: string, opts?: SelectionLogOptions): Promise<SelectionRecord | undefined> {
  const all = await readAll(opts?.path ?? DEFAULT_PATH);
  for (let i = all.length - 1; i >= 0; i--) if (all[i]!.selectionId === selectionId) return all[i];
  return undefined;
}

/** Newest first. */
export async function listSelections(limit = 20, opts?: SelectionLogOptions): Promise<SelectionRecord[]> {
  const all = await readAll(opts?.path ?? DEFAULT_PATH);
  return all.reverse().slice(0, limit);
}

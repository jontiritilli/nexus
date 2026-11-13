import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import matter from 'gray-matter';
import { normalizeProjectId } from './project.js';
import type { Memory } from './vault.js';

/**
 * A core card is a short, always-injected list of standing directives for one
 * scope (global, or one project). It lives outside the memory tree, under
 * `{vault}/_cards/`, so it is never retrieved, decayed, or pruned as a memory.
 */
export const CARD_PREFIXES = ['INSTRUCTION', 'PREFERENCE', 'TRAIT'] as const;
export type CardPrefix = (typeof CARD_PREFIXES)[number];
export const MAX_CARD_LINES = 40;
/** Seeded drafts stay well under the cap so the card leaves room for memories. */
export const SEED_CARD_LINES = 20;
const MAX_CARD_LINE_CHARS = 200;

export interface CardLine {
  prefix: CardPrefix;
  text: string;
}

export interface CoreCard {
  /** '' for the global card, otherwise a canonical project ID. */
  scope: string;
  /** Draft cards are never injected; `nexus card approve` activates them. */
  status: 'draft' | 'active';
  updated: string;
  lines: CardLine[];
  /** Memory IDs a seeded card was drafted from, for provenance. */
  sources?: string[];
}

export function cardPath(vaultPath: string, scope: string): string {
  const project = normalizeProjectId(scope);
  return project
    ? join(vaultPath, '_cards', 'projects', `${project}.md`)
    : join(vaultPath, '_cards', 'global.md');
}

const LINE = new RegExp(`^-\\s+(${CARD_PREFIXES.join('|')}):\\s*(.+?)\\s*$`);

export function parseCard(raw: string, scope: string): CoreCard {
  const parsed = matter(raw, {});
  const lines: CardLine[] = [];
  for (const line of parsed.content.split('\n')) {
    const match = LINE.exec(line.trim());
    if (!match) continue;
    lines.push({ prefix: match[1] as CardPrefix, text: match[2].slice(0, MAX_CARD_LINE_CHARS) });
    if (lines.length >= MAX_CARD_LINES) break;
  }
  const sources = Array.isArray(parsed.data.sources)
    ? parsed.data.sources.filter((id: unknown): id is string => typeof id === 'string')
    : undefined;
  return {
    scope: normalizeProjectId(scope),
    status: parsed.data.status === 'active' ? 'active' : 'draft',
    updated: typeof parsed.data.updated === 'string' ? parsed.data.updated : new Date(0).toISOString(),
    lines,
    ...(sources?.length ? { sources } : {}),
  };
}

export function serializeCard(card: CoreCard): string {
  const body = card.lines.slice(0, MAX_CARD_LINES).map((line) => `- ${line.prefix}: ${line.text}`).join('\n');
  return matter.stringify(`\n${body}\n`, {
    scope: card.scope || 'global',
    status: card.status,
    updated: card.updated,
    ...(card.sources?.length ? { sources: card.sources } : {}),
  });
}

export async function readCard(vaultPath: string, scope: string): Promise<CoreCard | null> {
  try {
    return parseCard(await readFile(cardPath(vaultPath, scope), 'utf-8'), scope);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeCard(vaultPath: string, card: CoreCard): Promise<string> {
  const path = cardPath(vaultPath, card.scope);
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, serializeCard(card), 'utf-8');
  await rename(temp, path);
  return path;
}

/** Active cards to inject for a prompt: global first, then the active project. */
export async function activeCards(vaultPath: string, project: string): Promise<CoreCard[]> {
  const scopes = project ? ['', project] : [''];
  const cards = await Promise.all(scopes.map((scope) => readCard(vaultPath, scope).catch(() => null)));
  return cards.filter((card): card is CoreCard => card?.status === 'active' && card.lines.length > 0);
}

const PREFIX_BY_TYPE: Partial<Record<Memory['type'], CardPrefix>> = {
  preference: 'PREFERENCE',
  pattern: 'INSTRUCTION',
  style: 'TRAIT',
};

// Patterns are often facts ("X supports Y"); only directive-shaped ones belong
// on a card. Preferences and style notes are directives by definition.
const DIRECTIVE = /^(always|never|when|whenever|before|after|use|prefer|avoid|keep|don'?t|do not|do|write|run|check|verify|treat|default)\b/i;

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
}

function nearDuplicate(left: Set<string>, right: Set<string>): boolean {
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / Math.max(1, Math.min(left.size, right.size)) >= 0.6;
}

function cardText(memory: Memory): string {
  const text = memory.summary.replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_CARD_LINE_CHARS) return text;
  // Prefer a whole first sentence over a cut-off one.
  const sentence = /^(.+?[.!?])(\s|$)/.exec(text)?.[1];
  return sentence && sentence.length <= MAX_CARD_LINE_CHARS
    ? sentence
    : `${text.slice(0, MAX_CARD_LINE_CHARS - 1).replace(/\s+\S*$/, '')}…`;
}

/**
 * Draft a card for one scope from its strongest directive memories: active,
 * automatically injectable preferences, patterns, and style notes, by weight.
 * Returns a draft; it is injected only after explicit approval.
 */
export function seedCard(memories: Memory[], scope: string, now = new Date()): CoreCard {
  const project = normalizeProjectId(scope);
  const ranked = memories
    .filter((memory) => memory.status === 'active' && memory.injection_policy === 'automatic')
    .filter((memory) => PREFIX_BY_TYPE[memory.type])
    .filter((memory) => memory.type !== 'pattern' || DIRECTIVE.test(memory.summary.trim()))
    .filter((memory) => (project
      ? memory.tier === 'project' && normalizeProjectId(memory.canonical_project_id) === project
      : memory.tier === 'global'))
    .sort((left, right) => right.weight - left.weight || left.id.localeCompare(right.id));
  const picked: Array<{ memory: Memory; text: string; tokens: Set<string> }> = [];
  for (const memory of ranked) {
    const text = cardText(memory);
    const words = tokens(text);
    if (picked.some((entry) => nearDuplicate(entry.tokens, words))) continue;
    picked.push({ memory, text, tokens: words });
    if (picked.length >= SEED_CARD_LINES) break;
  }
  return {
    scope: project,
    status: 'draft',
    updated: now.toISOString(),
    lines: picked.map(({ memory, text }) => ({ prefix: PREFIX_BY_TYPE[memory.type]!, text })),
    sources: picked.map(({ memory }) => memory.id),
  };
}

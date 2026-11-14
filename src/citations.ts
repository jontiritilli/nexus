import { readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join } from 'path';
import { gitRemoteProjectId, normalizeProjectId } from './project.js';
import type { MemoryCitation } from './memory-schema.js';
import type { Memory } from './vault.js';

/**
 * `uncited`: nothing to check. `unverifiable`: no citation could be resolved
 * to a file path (for example an unknown project root). `invalid`: every
 * resolvable citation failed, so the memory no longer matches the code.
 */
export type CitationStatus = 'uncited' | 'unverifiable' | 'valid' | 'partial' | 'invalid';

export interface CitationCheck {
  status: CitationStatus;
  failures: string[];
}

export interface CitationCheckerOptions {
  devRoot?: string;
  /** Larger files are checked for existence only. */
  maxFileBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

/**
 * Build a checker that validates memory citations against the working tree.
 * Project roots and file reads are cached for the checker's lifetime, so one
 * hook invocation stats each file at most once.
 */
export function createCitationChecker(opts: CitationCheckerOptions = {}): (memory: Memory) => CitationCheck {
  const devRoot = opts.devRoot ?? (process.env.NEXUS_DEV_ROOT || join(homedir(), 'dev'));
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  let projectRoots: Map<string, string> | undefined;
  const files = new Map<string, { exists: boolean; text?: string }>();

  function projectRoot(projectId: string): string | undefined {
    if (!projectRoots) {
      projectRoots = new Map();
      try {
        for (const entry of readdirSync(devRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const root = join(devRoot, entry.name);
          for (const id of [normalizeProjectId(entry.name), normalizeProjectId(gitRemoteProjectId(root))]) {
            if (id && !projectRoots.has(id)) projectRoots.set(id, root);
          }
        }
      } catch {
        // No dev root: project-relative citations are unverifiable.
      }
    }
    return projectRoots.get(normalizeProjectId(projectId));
  }

  function readCited(path: string): { exists: boolean; text?: string } {
    const cached = files.get(path);
    if (cached) return cached;
    let result: { exists: boolean; text?: string };
    try {
      const info = statSync(path);
      result = !info.isFile()
        ? { exists: false }
        : info.size > maxFileBytes
          ? { exists: true }
          : { exists: true, text: readFileSync(path, 'utf-8') };
    } catch {
      result = { exists: false };
    }
    files.set(path, result);
    return result;
  }

  function resolvePath(memory: Memory, citation: MemoryCitation): string | undefined {
    const file = expandHome(citation.file);
    if (isAbsolute(file)) return file;
    const root = memory.canonical_project_id ? projectRoot(memory.canonical_project_id) : undefined;
    return root ? join(root, file) : undefined;
  }

  function failure(citation: MemoryCitation, path: string): string | undefined {
    const file = readCited(path);
    if (!file.exists) return `${citation.file}: missing`;
    if (file.text === undefined) return undefined;
    const lastLine = citation.line_end ?? citation.line_start;
    if (lastLine && file.text.split('\n').length < lastLine) {
      return `${citation.file}: has no line ${lastLine}`;
    }
    if (citation.symbol && !file.text.includes(citation.symbol)) {
      return `${citation.file}: no longer mentions ${citation.symbol}`;
    }
    return undefined;
  }

  return (memory) => {
    const citations = memory.citations ?? [];
    if (!citations.length) return { status: 'uncited', failures: [] };
    let checked = 0;
    const failures: string[] = [];
    for (const citation of citations) {
      const path = resolvePath(memory, citation);
      if (!path) continue;
      checked++;
      const reason = failure(citation, path);
      if (reason) failures.push(reason);
    }
    if (!checked) return { status: 'unverifiable', failures };
    if (failures.length === checked) return { status: 'invalid', failures };
    return { status: failures.length ? 'partial' : 'valid', failures };
  };
}

// Build output, dependencies, logs, archives, and env files come and go (or
// carry secrets), so their absence says nothing about whether a memory holds.
const VOLATILE_PATH = [
  /(^|\/)(dist|build|out|coverage|node_modules|target|\.next|\.turbo)\//,
  /(^|\/)logs?\//,
  /(^|\/)\.env(\.[^/]*)?$/,
  /\.(log|zip|tgz|tar|gz|jar|lock)$/,
];

/** Whether a path is stable enough to be cited automatically. */
export function isCitablePath(file: string): boolean {
  return !VOLATILE_PATH.some((pattern) => pattern.test(file));
}

/**
 * Keep only stable citations that resolve against the current working tree,
 * so a model-proposed path or symbol that does not exist is never stored.
 */
export function verifiedCitations(
  citations: MemoryCitation[] | undefined,
  canonicalProjectId: string,
  check: (memory: Memory) => CitationCheck,
): MemoryCitation[] {
  return (citations ?? []).filter((citation) => isCitablePath(citation.file) && check({
    canonical_project_id: canonicalProjectId,
    citations: [citation],
  } as Memory).status === 'valid');
}

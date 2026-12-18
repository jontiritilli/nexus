import { sameProject } from './project.js';
import type { Memory } from './vault.js';

/**
 * A project memory overrides a global memory on the same subject inside that
 * project (N7 D4). It is not a conflict: outside the project the global memory
 * applies unchanged, and neither record changes status.
 *
 * Two records cover the same subject when they have the same type and the same
 * non-empty title. A title is the one subject label the writer chose, so this
 * stays deterministic and cheap; records without a title are never overridden.
 */
function subjectKey(memory: Pick<Memory, 'type' | 'title'>): string | null {
  const title = memory.title?.trim().replace(/\s+/g, ' ').toLowerCase();
  return title ? `${memory.type}\0${title}` : null;
}

/** Map of overridden global memory id to the project memory id that overrides it. */
export function overriddenByProject(memories: readonly Memory[], project: string): Map<string, string> {
  const projectSubjects = new Map<string, string>();
  for (const memory of memories) {
    if (memory.tier !== 'project' || !sameProject(memory.canonical_project_id || memory.project, project)) continue;
    const key = subjectKey(memory);
    if (key && !projectSubjects.has(key)) projectSubjects.set(key, memory.id);
  }
  const overridden = new Map<string, string>();
  if (projectSubjects.size === 0) return overridden;
  for (const memory of memories) {
    if (memory.tier !== 'global') continue;
    const key = subjectKey(memory);
    const by = key ? projectSubjects.get(key) : undefined;
    if (by) overridden.set(memory.id, by);
  }
  return overridden;
}

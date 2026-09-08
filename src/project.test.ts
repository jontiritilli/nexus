import { describe, expect, it } from 'vitest';
import { homedir } from 'os';
import { join } from 'path';
import {
  deriveProjectFromCwd,
  normalizeProjectId,
  projectFromHookInput,
  sameProject,
} from './project.js';

describe('project identity', () => {
  it('derives a canonical project from nested directories under ~/dev', () => {
    expect(deriveProjectFromCwd(join(homedir(), 'dev', 'Nexus', 'src'))).toEqual({
      project: 'nexus',
      tier: 'project',
    });
  });

  it('treats paths, case, and display names as the same canonical project', () => {
    expect(normalizeProjectId('/Users/example/dev/Sorcery')).toBe('sorcery');
    expect(sameProject('Watchie Bingo', 'watchie-bingo')).toBe(true);
  });

  it('uses hook cwd and falls back to global scope outside ~/dev', () => {
    const raw = JSON.stringify({ cwd: join(homedir(), 'dev', 'nexus', 'src') });
    expect(projectFromHookInput(raw, '/tmp')).toBe('nexus');
    expect(projectFromHookInput('{}', '/tmp')).toBe('');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import {
  addProjectAlias,
  deriveProjectFromCwd,
  gitRemoteProjectId,
  loadProjectAliases,
  normalizeProjectId,
  projectFromHookInput,
  projectIdFromRemoteUrl,
  sameProject,
  setProjectAliases,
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

describe('git-remote project identity', () => {
  const roots: string[] = [];
  afterEach(() => {
    setProjectAliases(new Map());
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function makeRepo(remotes: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'nexus-project-'));
    roots.push(root);
    execFileSync('git', ['init', '-q', root]);
    for (const [name, url] of Object.entries(remotes)) {
      execFileSync('git', ['-C', root, 'remote', 'add', name, url]);
    }
    return root;
  }

  it('reduces ssh, https, and .git remote URLs to the repo name', () => {
    expect(projectIdFromRemoteUrl('git@github.com:acme/Nexus.git')).toBe('nexus');
    expect(projectIdFromRemoteUrl('https://github.com/acme/nexus/')).toBe('nexus');
    expect(projectIdFromRemoteUrl('ssh://git@host:2222/team/Watchie Bingo.git')).toBe('watchie-bingo');
  });

  it('prefers origin, else the first remote alphabetically, else nothing', () => {
    expect(gitRemoteProjectId(makeRepo({ upstream: 'git@h:a/up.git', origin: 'git@h:a/mine.git' }))).toBe('mine');
    expect(gitRemoteProjectId(makeRepo({ zeta: 'git@h:a/z.git', beta: 'git@h:a/b.git' }))).toBe('b');
    expect(gitRemoteProjectId(makeRepo({}))).toBe('');
  });

  it('derives the project from the remote for subdirectories and repos outside ~/dev', () => {
    const repo = makeRepo({ origin: 'git@github.com:acme/Renamed-Repo.git' });
    mkdirSync(join(repo, 'src'));
    expect(deriveProjectFromCwd(join(repo, 'src'))).toEqual({ project: 'renamed-repo', tier: 'project' });
  });

  it('falls back to global outside ~/dev when there is no remote', () => {
    expect(deriveProjectFromCwd(makeRepo({}))).toEqual({ project: '', tier: 'global' });
  });

  it('resolves old slugs through the vault alias file and collapses chains', () => {
    const vault = mkdtempSync(join(tmpdir(), 'nexus-aliases-'));
    roots.push(vault);
    addProjectAlias(vault, 'old-dir', 'mid');
    addProjectAlias(vault, 'mid', 'final');
    expect(normalizeProjectId('Old Dir')).toBe('final');
    expect(sameProject('old-dir', 'final')).toBe(true);

    setProjectAliases(new Map());
    expect(normalizeProjectId('old-dir')).toBe('old-dir');
    loadProjectAliases(vault);
    expect(normalizeProjectId('mid')).toBe('final');
  });
});

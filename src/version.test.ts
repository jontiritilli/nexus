import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BUILD_INFO, PACKAGE_VERSION, RUNTIME_VERSION, formatRuntimeVersion } from './version.js';

describe('runtime build identity', () => {
  it('uses package.json as the single release-version source', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(PACKAGE_VERSION).toBe(packageJson.version);
    expect(BUILD_INFO.version).toBe(packageJson.version);
    expect(RUNTIME_VERSION).toBe(BUILD_INFO.display);
  });

  it('formats source revisions as SemVer build metadata', () => {
    expect(formatRuntimeVersion('1.1.0-rc.1', 'abc123', false)).toBe('1.1.0-rc.1+gabc123');
    expect(formatRuntimeVersion('1.1.0-rc.1', 'abc123', true)).toBe('1.1.0-rc.1+gabc123.dirty');
    expect(formatRuntimeVersion('1.1.0-rc.1', '', false)).toBe('1.1.0-rc.1');
  });
});

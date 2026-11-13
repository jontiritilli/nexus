import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    timeout: 30000,
    // Tests must never use the developer's Claude Code gateway, models, or
    // credential helper, even when the suite runs inside a Claude Code session.
    env: {
      NEXUS_CLAUDE_SETTINGS_PATH: '/nonexistent/nexus-test/claude-settings.json',
      NEXUS_DEV_ROOT: '/nonexistent/nexus-test/dev',
      ANTHROPIC_BASE_URL: '',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: '',
      ANTHROPIC_DEFAULT_SONNET_MODEL: '',
    },
  },
});

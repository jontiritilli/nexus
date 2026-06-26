#!/usr/bin/env bash
# Nexus episode injection hook — SessionStart
# Injects the 3 most recent episodes into Claude Code session context.
# Add to ~/.claude/settings.json SessionStart hooks to enable.
#
# Output format: JSON with "additional_context" key (Claude Code SessionStart spec)

set -euo pipefail

if ! command -v nexus &>/dev/null; then
  echo '{"additional_context":""}'
  exit 0
fi

EPISODES=$(nexus episode list -n 3 --verbose 2>/dev/null || echo '')

if [ -z "$EPISODES" ]; then
  echo '{"additional_context":""}'
  exit 0
fi

CONTEXT=$(printf 'Recent work episodes:\n\n%s' "$EPISODES")

# Escape for JSON
python3 -c "
import json, sys
context = sys.argv[1]
print(json.dumps({'additional_context': context}))
" "$CONTEXT"

import { assessPruneEligibility, type Memory } from '../vault.js';
import type { ProvenanceEvent } from '../provenance.js';

function value(value: string | undefined): string {
  return value || 'none';
}

function list(values: string[] | undefined): string {
  return values?.length ? values.join(', ') : 'none';
}

export function formatMemoryMetadata(
  memory: Memory,
  events: ProvenanceEvent[] = [],
): string {
  const latest = events.at(-1);
  const stale = assessPruneEligibility(memory);
  const scope = memory.tier === 'project'
    ? `project/${memory.project || memory.canonical_project_id}`
    : 'global';
  return [
    `Schema: v${memory.schema_version}`,
    `Type: ${memory.type}`,
    `Scope: ${scope}`,
    `Canonical project: ${value(memory.canonical_project_id)}`,
    `Status: ${memory.status}`,
    `Sensitivity: ${memory.sensitivity}`,
    `Injection policy: ${memory.injection_policy}`,
    `Summary: ${memory.summary}`,
    `Title: ${value(memory.title)}`,
    `Tags: ${list(memory.tags)}`,
    `Created: ${memory.created}`,
    `Observed: ${value(memory.observed_at)}`,
    `Valid from: ${value(memory.valid_from)}`,
    `Expires at: ${value(memory.expires_at)}`,
    `Last accessed: ${value(memory.last_accessed)}`,
    `Last decayed: ${value(memory.last_decayed)}`,
    `Access count: ${memory.access_count}`,
    `Weight: ${memory.weight}`,
    `Confidence: ${memory.confidence}`,
    `Evidence: ${list(memory.evidence_refs)}`,
    `Citations: ${list((memory.citations ?? []).map((citation) => [
      citation.file,
      citation.line_start ? `:${citation.line_start}${citation.line_end ? `-${citation.line_end}` : ''}` : '',
      citation.symbol ? ` (${citation.symbol})` : '',
    ].join('')))}`,
    `Supersedes: ${list(memory.supersedes)}`,
    `Level: ${value(memory.level)}`,
    `Derived from: ${list(memory.derived_from)}`,
    `Source: ${value(memory.source)}`,
    `Session: ${value(memory.session_id)}`,
    `Provenance: ${events.length} event${events.length === 1 ? '' : 's'}${latest ? `; latest ${latest.event} at ${latest.ts}` : ''}`,
    `Stale handling: ${stale.reason}`,
  ].join('\n');
}

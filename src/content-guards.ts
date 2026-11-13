/**
 * Write-time content guards shared by every path that stores memory text:
 * MCP, CLI, extraction, reflection, import, and audit repairs. Memories are
 * injected into model context, so a stored credential leaks on every matching
 * prompt and a stored control token can steer the model.
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, 'private-key block'],
  [/\b(?:api[_ -]?key|password|passwd|secret|access[_ -]?token|auth[_ -]?token|client[_ -]?secret)\s*[:=]\s*["']?[^\s"']{6,}/i, 'credential-like assignment'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}/, 'Anthropic key or token'],
  [/\b(?:sk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{20,}\b/, 'API secret key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/, 'GitHub token'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, 'Slack token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JSON Web Token'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/, 'bearer credential'],
];

// Chat-template and harness markers a model may treat as authoritative. A
// memory that needs to discuss one can name it without the delimiters.
const CONTROL_PATTERNS: Array<[RegExp, string]> = [
  [/<\|[a-z_]{2,30}\|>/i, 'chat-template special token'],
  [/\[\/?INST\]|<<\/?SYS>>/, 'instruction-template marker'],
  [/(?:^|\n)\s*(?:Human|Assistant):\s/, 'conversation turn marker'],
  [/<\/?(?:system|system-reminder|function_calls|function_results|invoke|antml:[a-z_]+)(?:\s[^>]*)?>/i, 'harness control tag'],
];

function findings(content: string, patterns: Array<[RegExp, string]>): string[] {
  return patterns.filter(([pattern]) => pattern.test(content)).map(([, label]) => label);
}

export function secretFindings(content: string): string[] {
  return findings(content, SECRET_PATTERNS);
}

export function controlTokenFindings(content: string): string[] {
  return findings(content, CONTROL_PATTERNS);
}

export class MemoryContentRejectedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`Memory content rejected: contains ${reasons.join(', ')}. Remove the value (describe it instead) and save again.`);
    this.name = 'MemoryContentRejectedError';
  }
}

/** Throw when content must never be stored. */
export function assertStorableContent(content: string): void {
  const reasons = [...secretFindings(content), ...controlTokenFindings(content)];
  if (reasons.length) throw new MemoryContentRejectedError(reasons);
}

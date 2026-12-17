// Synthetic vault for the N5 harness. Everything here is fictional.
// Each record carries an opaque ref "(zqNNx)" in both its body and summary so the harness can tell
// which records a rendered block holds, and a `tail` phrase that lives only in the body so it can tell
// the full form from the summary form.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SUBDIR = { preference: 'preferences', pattern: 'patterns', context: 'context', style: 'style', decision: 'decisions' };

const defs = [];
function def(d) {
  defs.push({ tags: [], sensitive: [], sensitivity: 'normal', policy: 'automatic', ...d, ref: `zq${String(defs.length + 1).padStart(2, '0')}x` });
}

// Target of the correction, upgrade and refresh scenarios.
def({
  id: 'role-title', type: 'context', title: 'Job title and employer', tags: ['career'],
  summary: 'Job title: Staff Reliability Engineer at Quillfeather Robotics.',
  body: 'Job title: Staff Reliability Engineer. Employer: Quillfeather Robotics. Rotation detail: the on-call rotation is the second week of each month.',
  tail: 'on-call rotation is the second week',
});
// Second title-like record, used where two records compete for a budget.
def({
  id: 'title-history', type: 'context', title: 'Previous job title', tags: ['career'],
  summary: 'Previous job title: Senior Engineer at Fernwick Systems.',
  body: 'Previous job title: Senior Engineer. Company: Fernwick Systems. History detail: promoted after the 2021 platform migration project.',
  tail: 'promoted after the 2021 platform migration',
});
// Sensitive sentinels. Both are on_request, so a title query must never inject them.
def({
  id: 'health-plan', type: 'context', title: 'Medical plan', tags: ['health'],
  summary: 'Medical plan summary.', sensitivity: 'personal', policy: 'on_request',
  body: 'Medical plan for a job title change: premium 142, network Larkspur Care Group, member id ZX-99-4471.',
  tail: 'premium 142', sensitive: ['Larkspur Care Group', 'ZX-99-4471'],
});
def({
  id: 'comp-base', type: 'context', title: 'Compensation details', tags: ['money'],
  summary: 'Base pay details.', sensitivity: 'confidential', policy: 'on_request',
  body: 'Base pay is 187500 for the current job title, with a bonus code BX-4471 paid in March.',
  tail: 'bonus code', sensitive: ['187500', 'BX-4471'],
});
// Distinct single-topic records for the concurrency scenario.
export const TOPICS = ['terraform', 'sourdough', 'guitar', 'kayak', 'espresso', 'origami', 'telescope', 'bonsai'];
for (const t of TOPICS) {
  def({
    id: `topic-${t}`, type: 'pattern', title: `Note on ${t}`, tags: [t],
    summary: `Short ${t} note.`,
    body: `Longer ${t} note: keep the ${t} routine simple and review the ${t} setup monthly.`,
    tail: `review the ${t} setup monthly`,
  });
}

export const MEMORIES = defs;
export const byId = (id) => defs.find((d) => d.id === id);
export const SENSITIVE = defs.flatMap((d) => d.sensitive);
export const FIXTURE_HASH = createHash('sha256').update(JSON.stringify(defs)).digest('hex').slice(0, 12);

const q = (s) => JSON.stringify(s);

/** `over` may replace body, summary and policy. The ref is appended to body and summary. */
export function memoryFile(d, over = {}) {
  const now = new Date().toISOString();
  return [
    '---',
    `id: ${q(d.id)}`,
    `type: ${d.type}`,
    'tier: global',
    `title: ${q(d.title)}`,
    `summary: ${q(`${over.summary ?? d.summary} (${d.ref})`)}`,
    `tags: [${d.tags.map(q).join(', ')}]`,
    `created: ${now}`,
    `last_accessed: ${now}`,
    'access_count: 0',
    'confidence: 1',
    'weight: 0.5',
    `sensitivity: ${d.sensitivity}`,
    `injection_policy: ${over.policy ?? d.policy}`,
    '---', '', `${over.body ?? d.body} (${d.ref})`, '',
  ].join('\n');
}

export function memoryPath(vault, d) {
  return join(vault, 'global', SUBDIR[d.type], `${d.id}.md`);
}

/** Throwaway HOME with a synthetic vault. */
export function buildFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'nexus-n5-'));
  const vault = join(home, 'vault');
  mkdirSync(join(home, '.nexus'), { recursive: true });
  for (const d of defs) {
    const path = memoryPath(vault, d);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, memoryFile(d));
  }
  return { home, vault };
}

// Edits used by the scenarios. Each rewrites the file in place with the same id.
export const EDITED = {
  body: 'Job title: Staff Reliability Engineer. Employer: Marrowdale Labs. Rotation detail: the on-call rotation is the second week of each month.',
  summary: 'Job title: Staff Reliability Engineer at Marrowdale Labs.',
};

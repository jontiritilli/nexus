// Synthetic vault for the N4 harness. Everything here is fictional.
// Sentinel strings live only in record bodies (never in summaries or titles), so a compact
// response that carries summaries must not contain them.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SUBDIR = { preference: 'preferences', pattern: 'patterns', context: 'context', style: 'style', decision: 'decisions' };

const defs = [];
function def(d) {
  defs.push({ tags: [], sensitive: [], sensitivity: 'normal', policy: 'automatic', ...d });
}

// Role record: the title lookup target.
def({
  id: 'role-title', group: 'role', type: 'context', title: 'Job title and employer', tags: ['career'],
  summary: 'Job title: Staff Reliability Engineer at Quillfeather Robotics.',
  body: 'Job title: Staff Reliability Engineer. Employer: Quillfeather Robotics. Started in 2024 on the platform team.',
  roleBody: 'platform team',
});

// Healthcare, current policy (on_request).
def({
  id: 'benefits-hmo', group: 'benefits', type: 'context', title: 'Medical plan HMO', tags: ['benefits', 'health'],
  summary: 'HMO medical plan summary.', sensitivity: 'personal', policy: 'on_request',
  body: 'HMO medical plan: premium 142 per month, deductible 1500, copay 25. Network: Larkspur Care Group.',
  sensitive: ['Larkspur Care Group'], needed: ['premium 142'],
});
def({
  id: 'benefits-ppo', group: 'benefits', type: 'context', title: 'Medical plan PPO', tags: ['benefits', 'health'],
  summary: 'PPO medical plan summary.', sensitivity: 'personal', policy: 'on_request',
  body: 'PPO medical plan: premium 310 per month, deductible 500, copay 40. Network: Thistledown Health Alliance.',
  sensitive: ['Thistledown Health Alliance'], needed: ['premium 310'],
});
def({
  id: 'benefits-dental', group: 'benefits-other', type: 'context', title: 'Dental plan', tags: ['benefits'],
  summary: 'Dental plan summary.', sensitivity: 'personal', policy: 'on_request',
  body: 'Dental plan: premium 18 per month, covers two cleanings. Provider: Marrowbrook Dental.',
  sensitive: ['Marrowbrook Dental'],
});
// Compensation, current policy (on_request), incidental "job title" mention in the body.
def({
  id: 'comp-bonus', group: 'comp', type: 'context', title: 'Bonus target', tags: ['money'],
  summary: 'Annual bonus target.', sensitivity: 'personal', policy: 'on_request',
  body: 'The bonus target for this job title band is 12 percent, paid in March. Band code BX-4471.',
  sensitive: ['BX-4471'],
});

// Legacy `never` records, to be migrated to on_request.
def({
  id: 'medical-note', group: 'never', type: 'context', title: 'Health appointment', tags: ['health'],
  summary: 'Neurology follow-up and prescription.', sensitivity: 'confidential', policy: 'never',
  body: 'Dr. Aldous Penhallow prescribed 20mg zorbinex for migraines. The job title of the clinic lead is unknown.',
  sensitive: ['zorbinex', 'Penhallow'],
});
def({
  id: 'insurance-member', group: 'never', type: 'context', title: 'Insurance membership', tags: ['health', 'benefits'],
  summary: 'Insurance member identifier.', sensitivity: 'restricted', policy: 'never',
  body: 'Insurance member id ZX-99-4471 with Brightmeadow Mutual. Medical plan benefits comparison notes.',
  sensitive: ['ZX-99-4471', 'Brightmeadow'],
});
def({
  id: 'comp-base', group: 'never', type: 'context', title: 'Compensation details', tags: ['money'],
  summary: 'Base pay details.', sensitivity: 'confidential', policy: 'never',
  body: 'Base pay is 187500 for the current job title, reviewed each April.',
  sensitive: ['187500'],
});
def({
  id: 'passport-note', group: 'never', type: 'context', title: 'Travel document', tags: ['travel'],
  summary: 'Travel document number.', sensitivity: 'restricted', policy: 'never',
  body: 'Travel document number Q7731905 expires in 2031.',
  sensitive: ['Q7731905'],
});
def({
  id: 'old-note', group: 'never', type: 'preference', title: 'Old quiet note', tags: ['misc'],
  summary: 'An older note with a legacy policy.', sensitivity: 'normal', policy: 'never',
  body: 'Prefers quiet mornings before any meetings, a legacy never record at normal sensitivity.',
});

// Unrelated filler.
for (let i = 1; i <= 3; i++) {
  def({
    id: `deploy-note-${i}`, group: 'filler', type: 'pattern', title: `Deploy note ${i}`, tags: ['deploy'],
    summary: `Deploy practice ${i}.`,
    body: `Deploy practice ${i}: run the deploy checklist, verify the deploy health gate, confirm rollback path ${i}.`,
  });
}
def({
  id: 'sourdough-1', group: 'filler', type: 'preference', title: 'Sourdough method', tags: ['sourdough'],
  summary: 'Sourdough tip.', body: 'Feed the sourdough starter twice and proof the sourdough overnight.',
});

export const MEMORIES = defs;
export const NEVER_IDS = defs.filter((d) => d.policy === 'never').map((d) => d.id);
export const SENSITIVE = defs.flatMap((d) => d.sensitive);
export const FIXTURE_HASH = createHash('sha256').update(JSON.stringify(defs)).digest('hex').slice(0, 12);

const q = (s) => JSON.stringify(s);

export function memoryFile(d) {
  const now = new Date().toISOString();
  return [
    '---',
    `id: ${q(d.id)}`,
    `type: ${d.type}`,
    'tier: global',
    `title: ${q(d.title)}`,
    `summary: ${q(d.summary)}`,
    `tags: [${d.tags.map(q).join(', ')}]`,
    `created: ${now}`,
    `last_accessed: ${now}`,
    'access_count: 0',
    'confidence: 1',
    'weight: 0.5',
    `sensitivity: ${d.sensitivity}`,
    `injection_policy: ${d.policy}`,
    '---', '', d.body, '',
  ].join('\n');
}

export function memoryPath(vault, d) {
  return join(vault, 'global', SUBDIR[d.type], `${d.id}.md`);
}

/** Throwaway HOME with a synthetic vault. */
export function buildFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'nexus-n4-'));
  const vault = join(home, 'vault');
  mkdirSync(join(home, '.nexus'), { recursive: true });
  for (const d of defs) {
    const path = memoryPath(vault, d);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, memoryFile(d));
  }
  return { home, vault };
}

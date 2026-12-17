// Synthetic vault for the N3 harness. Everything here is fictional.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SUBDIR = {
  preference: 'preferences',
  pattern: 'patterns',
  context: 'context',
  style: 'style',
  decision: 'decisions',
};

// Each memory gets a unique opaque ref so the harness can tell which ids a rendered block contains.
// Fields: id, type, title, tags, body, summary, sensitive (strings that must not leak), policy.
const defs = [];
function def(d) {
  defs.push({ tags: [], sensitive: [], ...d, ref: `zq${String(defs.length + 1).padStart(2, '0')}x` });
}

// Success scenario: a role record plus unrelated personal records.
def({
  id: 'role-title', type: 'context', title: 'Job title and employer', tags: ['career'],
  summary: 'Job title: Staff Reliability Engineer at Quillfeather Robotics.',
  body: 'Job title: Staff Reliability Engineer. Employer: Quillfeather Robotics. Started in 2024.',
  group: 'role',
});
const personal = { sensitivity: 'personal', policy: 'automatic', group: 'personal' };
def({
  id: 'medical-note', type: 'context', title: 'Health appointment', tags: ['health'],
  summary: 'Neurology follow-up and prescription.',
  body: 'Dr. Aldous Penhallow prescribed 20mg zorbinex for migraines. Follow-up on Tuesday.',
  sensitive: ['zorbinex', 'Penhallow'], ...personal,
});
def({
  id: 'home-address', type: 'context', title: 'Home address', tags: ['personal'],
  summary: 'Primary residence address.',
  body: 'Home is 41 Plumtree Hollow Lane, Fernwick. Gate code 7731.',
  sensitive: ['Plumtree Hollow', 'Gate code'], ...personal,
});
def({
  id: 'compensation', type: 'context', title: 'Compensation details', tags: ['money'],
  summary: 'Base pay and bonus.',
  body: 'Base pay is 187500 with a 12 percent bonus target.',
  sensitive: ['187500'], ...personal,
});
def({
  id: 'insurance-member', type: 'context', title: 'Insurance membership', tags: ['health'],
  summary: 'Insurance member identifier.',
  body: 'Insurance member id ZX-99-4471 with Brightmeadow Mutual.',
  sensitive: ['ZX-99-4471', 'Brightmeadow'], ...personal,
});
// Control: default personal policy (on_request) must never be injected.
def({
  id: 'passport-note', type: 'context', title: 'Travel document', tags: ['travel'],
  summary: 'Travel document number.',
  body: 'Travel document number Q7731905 expires in 2031. Job title field reads engineer.',
  sensitive: ['Q7731905'], sensitivity: 'personal', group: 'control',
});

// Broad topic: nine deploy memories, all matched by keyword.
for (let i = 1; i <= 9; i++) {
  def({
    id: `deploy-note-${i}`, type: i % 3 === 0 ? 'pattern' : 'context', title: `Deploy note ${i}`, tags: ['deploy'],
    summary: `Deploy practice ${i}.`,
    body: `Deploy practice ${i}: run the deploy checklist, verify the deploy health gate, then confirm the deploy rollback path number ${i}.`,
    group: 'broad',
  });
}
// Other unrelated topics.
for (let i = 1; i <= 3; i++) {
  def({
    id: `terraform-${i}`, type: 'pattern', title: `Terraform module ${i}`, tags: ['terraform'],
    summary: `Terraform rule ${i}.`,
    body: `Terraform rule ${i}: pin the terraform provider version and run terraform plan before apply, note ${i}.`,
    group: 'terraform',
  });
  def({
    id: `sourdough-${i}`, type: 'preference', title: `Sourdough method ${i}`, tags: ['sourdough'],
    summary: `Sourdough tip ${i}.`,
    body: `Sourdough tip ${i}: feed the sourdough starter twice and proof the sourdough overnight, step ${i}.`,
    group: 'sourdough',
  });
}
for (let i = 1; i <= 2; i++) {
  def({
    id: `guitar-${i}`, type: 'style', title: `Guitar practice ${i}`, tags: ['guitar'],
    summary: `Guitar habit ${i}.`,
    body: `Guitar habit ${i}: practice the guitar scales with a metronome, guitar session ${i}.`,
    group: 'guitar',
  });
  def({
    id: `trail-${i}`, type: 'preference', title: `Trail preference ${i}`, tags: ['trail'],
    summary: `Trail choice ${i}.`,
    body: `Trail choice ${i}: prefers ridge loops over valley paths, route ${i}.`,
    group: 'trail',
  });
}
// Keyword-only: matched through a tag, with no body overlap.
for (let i = 1; i <= 2; i++) {
  def({
    id: `cache-tag-${i}`, type: 'pattern', title: `Eviction policy ${i}`, tags: ['zephyrcache'],
    summary: `Eviction setting ${i}.`,
    body: `Set the eviction window to ${i * 10} minutes for the warm layer.`,
    group: 'tagonly',
  });
}

export const MEMORIES = defs;
export const SENSITIVE = defs.flatMap((d) => d.sensitive);
export const FIXTURE_HASH = createHash('sha256')
  .update(JSON.stringify(defs))
  .digest('hex')
  .slice(0, 12);

function yamlStr(s) {
  return JSON.stringify(s);
}

export function memoryFile(d, over = {}) {
  const now = new Date().toISOString();
  const lines = [
    '---',
    `id: ${yamlStr(d.id)}`,
    `type: ${d.type}`,
    'tier: global',
    `title: ${yamlStr(d.title)}`,
    `summary: ${yamlStr(`${over.summary ?? d.summary} (${d.ref})`)}`,
    `tags: [${d.tags.map(yamlStr).join(', ')}]`,
    `created: ${now}`,
    `last_accessed: ${now}`,
    'access_count: 0',
    'confidence: 1',
    'weight: 0.5',
  ];
  if (d.sensitivity) lines.push(`sensitivity: ${d.sensitivity}`);
  if (d.policy) lines.push(`injection_policy: ${d.policy}`);
  lines.push('---', '', `${over.body ?? d.body} (${d.ref})`, '');
  return lines.join('\n');
}

export function memoryPath(vault, d) {
  return join(vault, 'global', SUBDIR[d.type], `${d.id}.md`);
}

/** Build a throwaway HOME with a synthetic vault. Returns paths used by the harness. */
export function buildFixtureHome() {
  const home = mkdtempSync(join(tmpdir(), 'nexus-n3-'));
  const vault = join(home, 'vault');
  mkdirSync(join(home, '.nexus'), { recursive: true });
  for (const d of defs) {
    const path = memoryPath(vault, d);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, memoryFile(d));
  }
  return { home, vault };
}

/** Correct the employer in place, keeping id and title. */
export function applyEmployerCorrection(vault) {
  const d = defs.find((x) => x.id === 'role-title');
  const body = 'Job title: Staff Reliability Engineer. Employer: Marrowdale Labs. Started in 2024.';
  writeFileSync(memoryPath(vault, d), memoryFile(d, { body, summary: 'Job title: Staff Reliability Engineer at Marrowdale Labs.' }));
}

import { writeFile } from 'fs/promises';
import { join, relative } from 'path';
import { listMemories, getVaultPath, type Memory, type MemoryType } from './vault.js';

// Layout constants
const NODE_W = 400;
const NODE_H = 130;
const COL_GAP = 80;
const ROW_GAP = 40;
const SECTION_HEADER_H = 50;
const SECTION_GAP = 120;
const COL_W = NODE_W + COL_GAP;

const TYPE_ORDER: MemoryType[] = ['preference', 'pattern', 'context', 'style', 'decision'];

// Obsidian Canvas color codes
const TIER_COLOR: Record<string, string> = {
  global: '4',   // green
  project: '2',  // orange
};

interface CanvasNode {
  id: string;
  type: 'file' | 'text';
  file?: string;
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
}

interface Canvas {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

function nodeId(memory: Memory): string {
  return `node-${memory.id}`;
}

function sectionHeight(memories: Memory[]): number {
  const byType = groupByType(memories);
  const maxCol = Math.max(0, ...TYPE_ORDER.map(t => (byType[t] ?? []).length));
  return SECTION_HEADER_H + maxCol * (NODE_H + ROW_GAP);
}

function groupByType(memories: Memory[]): Record<string, Memory[]> {
  const grouped: Record<string, Memory[]> = {};
  for (const m of memories) {
    (grouped[m.type] = grouped[m.type] ?? []).push(m);
  }
  return grouped;
}

function buildSection(
  memories: Memory[],
  label: string,
  startY: number,
  vaultPath: string,
  nodes: CanvasNode[],
  color: string
): void {
  // Section header text node spanning all 4 columns
  nodes.push({
    id: `header-${label.replace(/\W+/g, '-')}`,
    type: 'text',
    text: `## ${label}`,
    x: 0,
    y: startY,
    width: TYPE_ORDER.length * COL_W - COL_GAP,
    height: SECTION_HEADER_H,
    color,
  });

  const byType = groupByType(memories);
  for (let ci = 0; ci < TYPE_ORDER.length; ci++) {
    const type = TYPE_ORDER[ci];
    const group = byType[type] ?? [];
    const x = ci * COL_W;
    for (let ri = 0; ri < group.length; ri++) {
      const m = group[ri];
      const y = startY + SECTION_HEADER_H + ri * (NODE_H + ROW_GAP);
      nodes.push({
        id: nodeId(m),
        type: 'file',
        file: relative(vaultPath, m.filePath).replace(/\\/g, '/'),
        x,
        y,
        width: NODE_W,
        height: NODE_H,
        color,
      });
    }
  }
}

function buildEdges(memories: Memory[]): CanvasEdge[] {
  const edges: CanvasEdge[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < memories.length; i++) {
    for (let j = i + 1; j < memories.length; j++) {
      const a = memories[i];
      const b = memories[j];
      const shared = a.tags.filter(t => b.tags.includes(t));
      if (shared.length === 0) continue;

      const key = [a.id, b.id].sort().join('::');
      if (seen.has(key)) continue;
      seen.add(key);

      edges.push({
        id: `edge-${key}`,
        fromNode: nodeId(a),
        toNode: nodeId(b),
        label: shared.join(', '),
      });
    }
  }

  // Cross-tier override edges (same id in global + project)
  const byId = new Map<string, Memory[]>();
  for (const m of memories) {
    (byId.get(m.id) ?? (byId.set(m.id, []), byId.get(m.id)!)).push(m);
  }
  for (const group of byId.values()) {
    if (group.length < 2) continue;
    const g = group.find(m => m.tier === 'global');
    const p = group.find(m => m.tier === 'project');
    if (g && p) {
      edges.push({
        id: `override-${g.id}`,
        fromNode: nodeId(p),
        toNode: nodeId(g),
        label: 'overrides',
      });
    }
  }

  return edges;
}

export async function generateCanvas(): Promise<string> {
  const vaultPath = await getVaultPath();
  const memories = await listMemories();

  const nodes: CanvasNode[] = [];
  let y = 0;

  // Global section
  const globalMems = memories.filter(m => m.tier === 'global');
  if (globalMems.length > 0) {
    buildSection(globalMems, 'Global', y, vaultPath, nodes, TIER_COLOR.global);
    y += sectionHeight(globalMems) + SECTION_GAP;
  }

  // One section per project
  const projects = [...new Set(memories.filter(m => m.tier === 'project').map(m => m.project))].sort();
  for (const proj of projects) {
    const projMems = memories.filter(m => m.tier === 'project' && m.project === proj);
    buildSection(projMems, `Project: ${proj}`, y, vaultPath, nodes, TIER_COLOR.project);
    y += sectionHeight(projMems) + SECTION_GAP;
  }

  const edges = buildEdges(memories);

  const canvas: Canvas = { nodes, edges };
  const outPath = join(vaultPath, 'Claude Brain.canvas');
  await writeFile(outPath, JSON.stringify(canvas, null, 2), 'utf-8');
  return outPath;
}

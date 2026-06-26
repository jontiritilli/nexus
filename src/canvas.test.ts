import { describe, it, expect } from 'vitest';

// Canvas layout math tests — pure functions, no vault I/O
const NODE_W = 400;
const NODE_H = 130;
const COL_GAP = 80;
const ROW_GAP = 40;

function nodeX(colIndex: number): number {
  return colIndex * (NODE_W + COL_GAP);
}

function nodeY(rowIndex: number, baseY: number): number {
  return baseY + rowIndex * (NODE_H + ROW_GAP);
}

describe('canvas layout math', () => {
  it('columns are spaced correctly', () => {
    expect(nodeX(0)).toBe(0);
    expect(nodeX(1)).toBe(NODE_W + COL_GAP);
    expect(nodeX(2)).toBe(2 * (NODE_W + COL_GAP));
  });

  it('rows are spaced correctly', () => {
    expect(nodeY(0, 100)).toBe(100);
    expect(nodeY(1, 100)).toBe(100 + NODE_H + ROW_GAP);
    expect(nodeY(2, 100)).toBe(100 + 2 * (NODE_H + ROW_GAP));
  });

  it('node dimensions are positive', () => {
    expect(NODE_W).toBeGreaterThan(0);
    expect(NODE_H).toBeGreaterThan(0);
  });
});

describe('canvas JSON structure', () => {
  it('canvas node has required fields', () => {
    const node = {
      id: 'test-node',
      type: 'file',
      file: 'global/preferences/pref-test.md',
      x: nodeX(0),
      y: nodeY(0, 0),
      width: NODE_W,
      height: NODE_H,
      color: '4',
    };
    expect(node.id).toBeDefined();
    expect(node.type).toBe('file');
    expect(node.width).toBe(400);
    expect(node.color).toBe('4');
  });

  it('canvas edge has required fields', () => {
    const edge = {
      id: 'edge-a-b',
      fromNode: 'node-a',
      toNode: 'node-b',
      fromSide: 'right',
      toSide: 'left',
    };
    expect(edge.fromNode).toBe('node-a');
    expect(edge.toNode).toBe('node-b');
  });

  it('valid canvas JSON serializes without errors', () => {
    const canvas = { nodes: [], edges: [] };
    expect(() => JSON.stringify(canvas)).not.toThrow();
  });
});

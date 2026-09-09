import { describe, expect, it } from 'vitest';
import { canonicalVectorMap } from './compute.js';

describe('canonicalVectorMap', () => {
  it('averages chunk vectors and normalizes one representative per memory', () => {
    const vectors = canonicalVectorMap([
      { id: 'long', vector: [1, 0] },
      { id: 'long', vector: [0, 1] },
      { id: 'short', vector: [0, 2] },
    ]);

    expect([...vectors.keys()].sort()).toEqual(['long', 'short']);
    expect(vectors.get('long')?.[0]).toBeCloseTo(Math.SQRT1_2);
    expect(vectors.get('long')?.[1]).toBeCloseTo(Math.SQRT1_2);
    expect(vectors.get('short')).toEqual([0, 1]);
  });

  it('retains legacy one-row vectors', () => {
    expect(canonicalVectorMap([{ id: 'legacy', vector: [3, 4] }]).get('legacy'))
      .toEqual([0.6, 0.8]);
  });
});

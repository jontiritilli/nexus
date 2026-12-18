// Deterministic stand-in for @xenova/transformers: hashed bag-of-words, 384 dimensions, unit length.
// Loaded through the resolve hook in hooks.mjs so the harness never downloads a model.
import { createHash } from 'node:crypto';

export const env = {};

export async function pipeline() {
  return async (text) => {
    const vec = new Float32Array(384);
    for (const word of String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const h = createHash('sha256').update(word).digest();
      vec[h.readUInt16BE(0) % 384] += 1;
      vec[h.readUInt16BE(2) % 384] += 0.5;
    }
    let norm = 0;
    for (const v of vec) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    return { data: vec };
  };
}

// Module resolve hook: redirect @xenova/transformers to the deterministic stub.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@xenova/transformers') {
    return { url: new URL('./stub-transformers.mjs', import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

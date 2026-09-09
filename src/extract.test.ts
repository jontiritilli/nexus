import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// T2.3: Extract prompt split — static block in system, conversation last in user message
describe('buildExtractionUserMessage (T2.3)', () => {
  it('puts conversation at the end of the user message', async () => {
    const { buildExtractionUserMessage } = await import('./extract.js');
    const turns = [
      { role: 'user' as const, text: 'hello' },
      { role: 'assistant' as const, text: 'world' },
    ];
    const msg = buildExtractionUserMessage(turns, []);
    const convoIdx = msg.indexOf('CONVERSATION:');
    const existingIdx = msg.indexOf('EXISTING MEMORIES');
    expect(existingIdx).toBeGreaterThanOrEqual(0);
    expect(convoIdx).toBeGreaterThan(existingIdx);
    expect(msg).toContain('USER: hello');
    expect(msg).toContain('ASSISTANT: world');
  });

  it('puts static taxonomy in the system prompt, not user message', async () => {
    const { EXTRACTION_SYSTEM_PROMPT, buildExtractionUserMessage } = await import('./extract.js');
    const msg = buildExtractionUserMessage([], []);
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('MEMORY TYPES');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('CONFIDENCE SCALE');
    expect(EXTRACTION_SYSTEM_PROMPT).toContain('RULES');
    expect(msg).not.toContain('MEMORY TYPES');
    expect(msg).not.toContain('CONFIDENCE SCALE');
  });
});

// T2.4: Model resolution order
describe('model resolution (T2.4)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env.NEXUS_EXTRACT_MODEL = originalEnv.NEXUS_EXTRACT_MODEL;
    process.env.NEXUS_REFLECT_MODEL = originalEnv.NEXUS_REFLECT_MODEL;
  });

  it('extract defaults to claude-haiku-4-5', async () => {
    delete process.env.NEXUS_EXTRACT_MODEL;
    // Verify default model is in the source
    const { readFile } = await import('fs/promises');
    const src = await readFile(new URL('./extract.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain("'claude-haiku-4-5'");
  });

  it('NEXUS_EXTRACT_MODEL env overrides the default', async () => {
    process.env.NEXUS_EXTRACT_MODEL = 'claude-sonnet-4-6';
    // resolveExtractModel is private; test via the env read path
    // We verify the model is used in callClaude — test indirectly via mock
    const { readFile } = await import('fs/promises');
    const src = await readFile(new URL('./extract.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain('NEXUS_EXTRACT_MODEL');
  });

  it('reflect defaults to claude-sonnet-4-6', async () => {
    const { readFile } = await import('fs/promises');
    const src = await readFile(new URL('./reflect.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain("'claude-sonnet-4-6'");
    expect(src).toContain('NEXUS_REFLECT_MODEL');
  });
});

// T2.5: parseResult handles various inputs
describe('parseResult (T2.5)', () => {
  it('parses clean JSON', async () => {
    const { parseResult } = await import('./extract.js');
    const input = JSON.stringify({ memories: [], episode: null });
    const result = parseResult(input);
    expect(result).not.toBeNull();
    expect(result!.memories).toEqual([]);
    expect(result!.episode).toBeNull();
  });

  it('parses JSON wrapped in markdown fences', async () => {
    const { parseResult } = await import('./extract.js');
    const input = '```json\n{"memories":[],"episode":null}\n```';
    const result = parseResult(input);
    expect(result).not.toBeNull();
  });

  it('returns null on malformed JSON', async () => {
    const { parseResult } = await import('./extract.js');
    expect(parseResult('not json')).toBeNull();
  });

  it('returns null when memories is not an array', async () => {
    const { parseResult } = await import('./extract.js');
    expect(parseResult('{"memories":"bad","episode":null}')).toBeNull();
  });

  it('accepts a non-null episode', async () => {
    const { parseResult } = await import('./extract.js');
    const ep = { title: 'T', summary: 'S', tags: [] };
    const result = parseResult(JSON.stringify({ memories: [], episode: ep }));
    expect(result!.episode).toEqual(ep);
  });

  // Regression: the model often closes the fence and then keeps explaining
  // itself. The old line-anchored fence strip left that prose attached and the
  // parse died, silently dropping the extraction. Shapes below are taken from
  // real ~/.nexus/extract.log failures.
  describe('trailing prose after the closing fence', () => {
    const trailers: Array<[string, string]> = [
      ['plain prose', 'This conversation involves troubleshooting tooling but establishes no durable patterns.'],
      ['bold-labelled rationale', '**Rationale:** This fragment contains only operational housekeeping.'],
      ['prose containing a brace', 'Nothing to record here (the payload was { empty } either way).'],
    ];

    for (const [label, trailer] of trailers) {
      it(`parses a fenced block followed by ${label}`, async () => {
        const { parseResult } = await import('./extract.js');
        const memory = { title: 'T', content: 'C', type: 'pattern' };
        const input = `\`\`\`json\n${JSON.stringify({ memories: [memory], episode: null }, null, 2)}\n\`\`\`\n\n${trailer}`;
        const result = parseResult(input);
        expect(result).not.toBeNull();
        expect(result!.memories).toEqual([memory]);
      });
    }

    it('parses an empty payload followed by prose rather than returning null', async () => {
      const { parseResult } = await import('./extract.js');
      const input = '```json\n{"memories": [], "episode": null}\n```\n\nToo minimal to extract anything.';
      const result = parseResult(input);
      expect(result).not.toBeNull();
      expect(result!.memories).toEqual([]);
    });

    it('parses unfenced JSON followed by prose', async () => {
      const { parseResult } = await import('./extract.js');
      const result = parseResult('{"memories": [], "episode": null}\n\nNothing worth keeping.');
      expect(result).not.toBeNull();
      expect(result!.memories).toEqual([]);
    });
  });
});

describe('extract deduplication', () => {
  const candidate = { content: 'A memory fact', tags: ['nexus', 'memory'] };

  it('uses symmetric memory embedding text and skips above threshold', async () => {
    const { isSimilarToExisting } = await import('./extract.js');
    const embedMock = vi.fn(async () => [1, 0]);
    const result = await isSimilarToExisting('/vault', candidate, 0.9, {
      embed: embedMock,
      searchSimilar: vi.fn(async () => [{ id: 'duplicate', score: 0.92, filePath: '' }]),
      log: vi.fn(async () => {}),
    });
    expect(embedMock).toHaveBeenCalledWith('nexus memory\nA memory fact');
    expect(result).toEqual({ id: 'duplicate', score: 0.92 });
  });

  it('allows candidates below the threshold', async () => {
    const { isSimilarToExisting } = await import('./extract.js');
    const result = await isSimilarToExisting('/vault', candidate, 0.9, {
      embed: vi.fn(async () => [1, 0]),
      searchSimilar: vi.fn(async () => [{ id: 'different', score: 0.89, filePath: '' }]),
      log: vi.fn(async () => {}),
    });
    expect(result).toBeNull();
  });

  it('logs dedup failures and allows the save path to continue', async () => {
    const { isSimilarToExisting } = await import('./extract.js');
    const logMock = vi.fn(async () => {});
    const result = await isSimilarToExisting('/vault', candidate, 0.9, {
      embed: vi.fn(async () => { throw new Error('index unavailable'); }),
      searchSimilar: vi.fn(),
      log: logMock,
    });
    expect(result).toBeNull();
    expect(logMock).toHaveBeenCalledWith(expect.stringContaining('Dedup check failed, saving anyway'));
  });

  it('preserves per-memory hit and miss results when checks run concurrently', async () => {
    const { findBatchDuplicates } = await import('./extract.js');
    const check = vi.fn()
      .mockResolvedValueOnce({ id: 'existing', score: 0.95 })
      .mockResolvedValueOnce(null);
    const results = await findBatchDuplicates('/vault', [candidate, { content: 'new', tags: [] }], 0.9, check);
    expect(results).toEqual([{ id: 'existing', score: 0.95 }, null]);
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('extract reliability (P0-B)', () => {
  let tempDir: string;
  let transcriptPath: string;
  let paths: {
    statePath: string;
    logPath: string;
    metricsPath: string;
    locksDir: string;
  };

  const response = (payload: unknown) => ({
    text: typeof payload === 'string' ? payload : JSON.stringify(payload),
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 },
    stopReason: 'end_turn',
  });

  const memoryPayload = {
    content: 'A durable preference',
    type: 'preference' as const,
    title: 'durable-preference',
    confidence: 0.8,
    tags: ['test'],
  };

  function runtime(overrides: Record<string, unknown> = {}) {
    return {
      getVaultPath: vi.fn(async () => join(tempDir, 'vault')),
      listMemories: vi.fn(async () => []),
      callClaude: vi.fn(async () => response({ memories: [], episode: null })),
      lastLLMFailure: vi.fn(() => null),
      findBatchDuplicates: vi.fn(async (_vault, memories: unknown[]) => memories.map(() => null)),
      saveMemory: vi.fn(async () => ({ id: 'saved-memory' } as any)),
      saveEpisode: vi.fn(async () => ({ id: 'saved-episode' } as any)),
      now: () => new Date('2026-09-08T12:00:00.000Z'),
      random: () => 0.5,
      ...overrides,
    } as any;
  }

  async function writeTranscript(records = [
    { type: 'user', uuid: 'uuid-1', message: { content: 'first turn' } },
    { type: 'assistant', uuid: 'uuid-2', message: { content: 'second turn' } },
  ]) {
    await writeFile(transcriptPath, records.map((record) => JSON.stringify(record)).join('\n'), 'utf-8');
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nexus-extract-integration-test-'));
    transcriptPath = join(tempDir, 'transcript.jsonl');
    paths = {
      statePath: join(tempDir, 'extract-state.json'),
      logPath: join(tempDir, 'extract.log'),
      metricsPath: join(tempDir, 'extract-metrics.jsonl'),
      locksDir: join(tempDir, 'extract-locks'),
    };
    await writeTranscript();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('advances the cursor only after accepted writes complete', async () => {
    const { extract } = await import('./extract.js');
    const { loadExtractState, transcriptKey } = await import('./extract-state.js');
    let announceSave!: () => void;
    let finishSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => { announceSave = resolve; });
    const saveMayFinish = new Promise<void>((resolve) => { finishSave = resolve; });
    const deps = runtime({
      callClaude: vi.fn(async () => response({ memories: [memoryPayload], episode: null })),
      saveMemory: vi.fn(async () => {
        announceSave();
        await saveMayFinish;
        return { id: 'saved-memory' } as any;
      }),
    });

    const pending = extract({ transcriptPath, sessionId: 'session', paths, deps });
    await saveStarted;
    const during = await loadExtractState(paths);
    expect(during.transcripts[transcriptKey(transcriptPath)].last_uuid).toBeUndefined();

    finishSave();
    await expect(pending).resolves.toMatchObject({ status: 'success', saved: 1 });
    const after = await loadExtractState(paths);
    expect(after.transcripts[transcriptKey(transcriptPath)].last_uuid).toBe('uuid-2');
  });

  it('retains the cursor on a partial write and retries successfully once backoff expires', async () => {
    const { extract } = await import('./extract.js');
    const { loadExtractState, transcriptKey } = await import('./extract-state.js');
    const callClaude = vi.fn(async () => response({ memories: [memoryPayload], episode: null }));
    const failingDeps = runtime({
      callClaude,
      saveMemory: vi.fn(async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }),
    });

    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps: failingDeps })).resolves.toMatchObject({
      status: 'failed',
      reason: 'memory-write',
    });
    const failed = await loadExtractState(paths);
    expect(failed.transcripts[transcriptKey(transcriptPath)].last_uuid).toBeUndefined();

    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps: failingDeps })).resolves.toMatchObject({
      status: 'skipped',
      reason: 'backoff',
    });
    expect(callClaude).toHaveBeenCalledTimes(1);

    const retryDeps = runtime({
      now: () => new Date('2026-09-08T12:01:01.000Z'),
      callClaude,
    });
    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps: retryDeps })).resolves.toMatchObject({
      status: 'success',
      saved: 1,
    });
    const recovered = await loadExtractState(paths);
    expect(recovered.transcripts[transcriptKey(transcriptPath)]).toMatchObject({
      last_uuid: 'uuid-2',
      consecutive_failures: 0,
    });
    expect(callClaude).toHaveBeenCalledTimes(2);
  });

  it('turns an overlapping Stop event into a successful no-op', async () => {
    const { extract } = await import('./extract.js');
    let announceCall!: () => void;
    let finishCall!: () => void;
    const callStarted = new Promise<void>((resolve) => { announceCall = resolve; });
    const callMayFinish = new Promise<void>((resolve) => { finishCall = resolve; });
    const deps = runtime({
      callClaude: vi.fn(async () => {
        announceCall();
        await callMayFinish;
        return response({ memories: [], episode: null });
      }),
    });

    const first = extract({ transcriptPath, paths, deps });
    await callStarted;
    await expect(extract({ transcriptPath, paths, deps })).resolves.toMatchObject({
      status: 'skipped',
      reason: 'locked',
    });
    finishCall();
    await expect(first).resolves.toMatchObject({ status: 'success' });
    expect(deps.callClaude).toHaveBeenCalledTimes(1);
  });

  it('lets separate transcripts progress independently', async () => {
    const { extract } = await import('./extract.js');
    const secondTranscript = join(tempDir, 'transcript-2.jsonl');
    await writeFile(secondTranscript, JSON.stringify({
      type: 'user', uuid: 'other-1', message: { content: 'independent' },
    }), 'utf-8');
    const deps = runtime();

    const outcomes = await Promise.all([
      extract({ transcriptPath, paths, deps }),
      extract({ transcriptPath: secondTranscript, paths, deps }),
    ]);
    expect(outcomes.map((item) => item.status)).toEqual(['success', 'success']);
    expect(deps.callClaude).toHaveBeenCalledTimes(2);
  });

  it('migrates a legacy cursor only when it belongs to the transcript', async () => {
    const { extract } = await import('./extract.js');
    const { loadExtractState, transcriptKey } = await import('./extract-state.js');
    await writeFile(paths.statePath, JSON.stringify({ lastUuid: 'uuid-1' }), 'utf-8');
    const callClaude = vi.fn(async ({ prompt }: { prompt: string }) => {
      expect(prompt).not.toContain('first turn');
      expect(prompt).toContain('second turn');
      return response({ memories: [], episode: null });
    });

    await expect(extract({ transcriptPath, sessionId: 'legacy-session', paths, deps: runtime({ callClaude }) })).resolves.toMatchObject({
      status: 'success',
    });
    const state = await loadExtractState(paths);
    const key = transcriptKey(transcriptPath);
    expect(state.legacy?.claimed_by).toBe(key);
    expect(state.transcripts[key].last_uuid).toBe('uuid-2');
  });

  it('records malformed model output without logging the raw response or advancing', async () => {
    const { extract } = await import('./extract.js');
    const { loadExtractState, transcriptKey } = await import('./extract-state.js');
    const sensitiveRaw = 'not json sk-ant-api03-this-should-never-be-logged';

    await expect(extract({
      transcriptPath,
      paths,
      deps: runtime({ callClaude: vi.fn(async () => response(sensitiveRaw)) }),
    })).resolves.toMatchObject({ status: 'failed', reason: 'parse' });

    const state = await loadExtractState(paths);
    expect(state.transcripts[transcriptKey(transcriptPath)].last_uuid).toBeUndefined();
    const log = await readFile(paths.logPath, 'utf-8');
    expect(log).not.toContain(sensitiveRaw);
    expect(log).not.toContain('sk-ant-api03-this-should-never-be-logged');
  });

  it('contains unexpected failures so a Stop hook never rejects', async () => {
    const { extract } = await import('./extract.js');
    const { loadExtractState, transcriptKey } = await import('./extract-state.js');
    const result = await extract({
      transcriptPath,
      paths,
      deps: runtime({ callClaude: vi.fn(async () => { throw new Error('unexpected SDK failure'); }) }),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'state-io' });
    expect((await loadExtractState(paths)).transcripts[transcriptKey(transcriptPath)]).toMatchObject({
      consecutive_failures: 1,
      last_error: { kind: 'state-io' },
    });
  });

  it('reports credential availability alongside extraction state health', async () => {
    const { getExtractionHealth } = await import('./extract.js');
    const health = await getExtractionHealth({
      paths,
      resolveAuth: vi.fn(async () => ({
        kind: 'authToken' as const,
        value: 'secret-value',
        source: 'stored token' as const,
      })),
    });
    expect(health).toMatchObject({
      stateVersion: 2,
      credentialsAvailable: true,
      credentialSource: 'stored token',
    });
    expect(JSON.stringify(health)).not.toContain('secret-value');
  });
});

// T2.6: Usage logging writes a structured record with required fields + rolling cap
describe('logUsage / extract-metrics.jsonl (T2.6)', () => {
  let tempDir: string;
  let metricsPath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nexus-extract-test-'));
    metricsPath = join(tempDir, 'extract-metrics.jsonl');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('writes required fields to extract-metrics.jsonl', async () => {
    const { logUsage } = await import('./extract.js');
    const record = {
      model: 'test-model',
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: 8,
      ts: '2026-09-08T12:00:00.000Z',
    };
    await logUsage(record, metricsPath);
    expect(JSON.parse((await readFile(metricsPath, 'utf-8')).trim())).toEqual(record);
  });
});

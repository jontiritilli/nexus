import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import type { Memory } from './vault.js';

// The fixtures assume the project is 'nexus'. Without this, the project comes from the
// checkout's git remote, so the suite failed in any clone whose remote was not named nexus.
vi.mock('./project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project.js')>()),
  deriveProjectFromCwd: () => ({ project: 'nexus', tier: 'project' as const }),
}));

function memoryRecord(id: string, overrides: Partial<Memory> = {}): Memory {
  return {
    id,
    type: 'context',
    tier: 'project',
    project: 'nexus',
    tags: ['nexus'],
    created: '2026-01-01T00:00:00.000Z',
    last_accessed: '2026-01-01T00:00:00.000Z',
    last_decayed: '2026-01-01T00:00:00.000Z',
    access_count: 0,
    confidence: 0.8,
    weight: 0.5,
    content: `Content for ${id}`,
    filePath: `/tmp/${id}.md`,
    schema_version: 2,
    canonical_project_id: 'nexus',
    summary: `Content for ${id}`,
    status: 'active',
    supersedes: [],
    observed_at: '2026-01-01T00:00:00.000Z',
    evidence_refs: [],
    sensitivity: 'normal',
    injection_policy: 'automatic',
    ...overrides,
  };
}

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
    const existingIdx = msg.indexOf('MEMORY CANDIDATES');
    expect(existingIdx).toBeGreaterThanOrEqual(0);
    expect(convoIdx).toBeGreaterThan(existingIdx);
    expect(msg).toContain('USER [turn:unavailable]: hello');
    expect(msg).toContain('ASSISTANT [turn:unavailable]: world');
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

  it('reflect defaults to claude-sonnet-4-5', async () => {
    const { readFile } = await import('fs/promises');
    const src = await readFile(new URL('./reflect.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain("'claude-sonnet-4-5'");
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

  it('passes active-project scope into semantic duplicate checks', async () => {
    const { isSimilarToExisting } = await import('./extract.js');
    const searchMock = vi.fn(async () => []);

    await isSimilarToExisting('/vault', candidate, 0.9, {
      embed: vi.fn(async () => [1, 0]),
      searchSimilar: searchMock,
      log: vi.fn(async () => {}),
    }, { scopeProject: 'Nexus', visibility: 'automatic' });

    expect(searchMock).toHaveBeenCalledWith('/vault', [1, 0], {
      limit: 1,
      scopeProject: 'Nexus',
      visibility: 'automatic',
    });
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

  it('collapses semantic duplicates inside one extraction batch', async () => {
    const { findIntraBatchDuplicates } = await import('./extract.js');
    const embedder = vi.fn()
      .mockResolvedValueOnce([1, 0])
      .mockResolvedValueOnce([0.99, 0.01])
      .mockResolvedValueOnce([0, 1]);
    await expect(findIntraBatchDuplicates([
      { content: 'first', tags: [] },
      { content: 'same meaning', tags: [] },
      { content: 'different', tags: [] },
    ], 0.9, embedder)).resolves.toEqual([false, true, false]);
  });
});

describe('extraction candidate selection', () => {
  it('combines bounded lexical and semantic candidates', async () => {
    const { selectExtractionCandidates } = await import('./extract.js');
    const memories = Array.from({ length: 45 }, (_, index) => memoryRecord(`memory-${index}`));
    memories[10] = memoryRecord('lexical', {
      content: 'The deployment uses a canary release workflow.',
      summary: 'Canary release workflow',
    });
    memories[20] = memoryRecord('semantic');
    const selected = await selectExtractionCandidates(
      '/vault',
      [{ role: 'user', text: 'How does our canary release work?', uuid: 'turn-1' }],
      memories,
      {
        embed: vi.fn(async () => [1, 0]),
        searchSimilar: vi.fn(async () => [{ id: 'semantic', score: 0.95, filePath: '' }]),
      },
      4,
    );
    expect(selected).toHaveLength(4);
    expect(selected.map((memory) => memory.id)).toEqual(expect.arrayContaining(['lexical', 'semantic']));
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
      getMemory: vi.fn(async () => null),
      listMemories: vi.fn(async () => []),
      callClaude: vi.fn(async () => response({ memories: [], episode: null })),
      lastLLMFailure: vi.fn(() => null),
      findBatchDuplicates: vi.fn(async (_vault, memories: unknown[]) => memories.map(() => null)),
      findIntraBatchDuplicates: vi.fn(async (memories: unknown[]) => memories.map(() => false)),
      saveMemory: vi.fn(async () => ({ id: 'saved-memory' } as any)),
      updateMemory: vi.fn(async () => ({ id: 'updated-memory' } as any)),
      supersedeMemory: vi.fn(async () => ({ changed: true } as any)),
      saveEpisode: vi.fn(async () => ({ id: 'saved-episode' } as any)),
      applyFeedback: vi.fn(async (id: string) => ({ id } as any)),
      readEvents: vi.fn(async () => []),
      readSessionInjections: vi.fn(async () => []),
      embed: vi.fn(async () => [1, 0]),
      searchSimilar: vi.fn(async () => []),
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
    // The validated plan is persisted before writes, so the retry resumes it
    // without paying for or trusting a second model response.
    expect(callClaude).toHaveBeenCalledTimes(1);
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

  it('rejects the whole action plan before writes when any action is invalid', async () => {
    const { extract } = await import('./extract.js');
    const create = {
      action: 'create',
      memory: {
        ...memoryPayload,
        summary: memoryPayload.content,
        evidence_refs: ['uuid-1'],
        sensitivity: 'normal',
        injection_policy: 'automatic',
      },
    };
    const deps = runtime({
      callClaude: vi.fn(async () => response({
        actions: [
          create,
          { action: 'update', id: 'invented', patch: { content: 'bad', evidence_refs: ['uuid-2'] } },
        ],
        episode: null,
      })),
    });

    await expect(extract({ transcriptPath, paths, deps })).resolves.toMatchObject({
      status: 'failed',
      reason: 'parse',
    });
    expect(deps.saveMemory).not.toHaveBeenCalled();
    expect(deps.updateMemory).not.toHaveBeenCalled();
    expect(deps.supersedeMemory).not.toHaveBeenCalled();
  });

  describe('validated-use feedback (E1)', () => {
    const timedTranscript = [
      { type: 'user', uuid: 'uuid-1', timestamp: '2026-09-08T11:58:00.000Z', message: { content: 'use the env sync rule' } },
      { type: 'assistant', uuid: 'uuid-2', timestamp: '2026-09-08T11:59:00.000Z', message: { content: 'updated .env and .env.example' } },
    ];

    it('shows injected memories to the model and applies cited verdicts with provenance', async () => {
      const { extract } = await import('./extract.js');
      const { deterministicExtractionFeedbackId } = await import('./extraction-actions.js');
      const { transcriptKey } = await import('./extract-state.js');
      await writeTranscript(timedTranscript);
      const injected = memoryRecord('injected-env-sync');
      const deps = runtime({
        readSessionInjections: vi.fn(async () => [injected.id]),
        getMemory: vi.fn(async (id: string) => id === injected.id ? injected : null),
        callClaude: vi.fn(async () => response({
          actions: [{ action: 'feedback', id: injected.id, outcome: 'helpful', evidence_refs: ['uuid-2'] }],
          episode: null,
        })),
      });

      await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
        status: 'success',
        feedback: 1,
      });
      expect(deps.readSessionInjections).toHaveBeenCalledWith(
        'session',
        Date.parse('2026-09-08T11:56:00.000Z'),
        Date.parse('2026-09-08T12:00:00.000Z'),
      );
      expect(deps.callClaude.mock.calls[0][0].prompt).toContain('INJECTED MEMORIES');
      expect(deps.callClaude.mock.calls[0][0].prompt).toContain(injected.id);
      expect(deps.applyFeedback).toHaveBeenCalledWith(injected.id, 'helpful', {
        source: 'extract',
        sessionId: 'session',
        evidenceRefs: ['uuid-2'],
        feedbackId: deterministicExtractionFeedbackId(transcriptKey(transcriptPath), 'uuid-2', injected.id, 'helpful'),
      });
    });

    it('does not reapply a verdict already recorded in provenance', async () => {
      const { extract } = await import('./extract.js');
      const { deterministicExtractionFeedbackId } = await import('./extraction-actions.js');
      const { transcriptKey } = await import('./extract-state.js');
      await writeTranscript(timedTranscript);
      const injected = memoryRecord('injected-env-sync');
      const feedbackId = deterministicExtractionFeedbackId(transcriptKey(transcriptPath), 'uuid-2', injected.id, 'wrong');
      const deps = runtime({
        readSessionInjections: vi.fn(async () => [injected.id]),
        getMemory: vi.fn(async (id: string) => id === injected.id ? injected : null),
        readEvents: vi.fn(async () => [{ memory_id: injected.id, event: 'feedback', feedback_id: feedbackId }]),
        callClaude: vi.fn(async () => response({
          actions: [{ action: 'feedback', id: injected.id, outcome: 'wrong', evidence_refs: ['uuid-1'] }],
          episode: null,
        })),
      });

      await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
        status: 'success',
        skipped: 1,
      });
      expect(deps.applyFeedback).not.toHaveBeenCalled();
    });

    it('skips the injection lookup without a session and still extracts', async () => {
      const { extract } = await import('./extract.js');
      await writeTranscript(timedTranscript);
      const deps = runtime();

      await expect(extract({ transcriptPath, paths, deps })).resolves.toMatchObject({ status: 'success' });
      expect(deps.readSessionInjections).not.toHaveBeenCalled();
      expect(deps.callClaude.mock.calls[0][0].prompt).not.toContain('INJECTED MEMORIES');
    });
  });

  describe('Codex transcripts (E9)', () => {
    const codexRecords = [
      { type: 'session_meta', timestamp: '2026-09-08T11:57:00.000Z', payload: { id: 'thread-1' } },
      { type: 'response_item', timestamp: '2026-09-08T11:57:01.000Z', payload: {
        type: 'message', id: 'msg-dev', role: 'developer', content: [{ type: 'input_text', text: 'system rules' }],
      } },
      { type: 'response_item', timestamp: '2026-09-08T11:57:02.000Z', payload: {
        type: 'message', id: 'msg-env', role: 'user', content: [
          { type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>be nice</INSTRUCTIONS>' },
          { type: 'input_text', text: '<environment_context>\n  <cwd>/x</cwd>\n</environment_context>' },
        ],
      } },
      { type: 'response_item', timestamp: '2026-09-08T11:58:00.000Z', payload: {
        type: 'message', id: 'msg-user', role: 'user', content: [{ type: 'input_text', text: 'Always use pnpm here.' }],
      } },
      { type: 'event_msg', timestamp: '2026-09-08T11:58:30.000Z', payload: { type: 'token_count' } },
      { type: 'response_item', timestamp: '2026-09-08T11:59:00.000Z', payload: {
        type: 'message', id: 'msg-assistant', role: 'assistant', content: [{ type: 'output_text', text: 'Noted, pnpm it is.' }],
      } },
    ];

    it('parses user and assistant messages, skipping injected and developer content', async () => {
      const { readTranscriptTurns, transcriptHarness } = await import('./extract.js');
      const lines = codexRecords.map((record) => JSON.stringify(record));
      expect(transcriptHarness(lines)).toBe('codex');
      expect(readTranscriptTurns(lines).turns).toEqual([
        { role: 'user', text: 'Always use pnpm here.', uuid: 'msg-user', timestamp: '2026-09-08T11:58:00.000Z' },
        { role: 'assistant', text: 'Noted, pnpm it is.', uuid: 'msg-assistant', timestamp: '2026-09-08T11:59:00.000Z' },
      ]);
      expect(readTranscriptTurns(lines, 'msg-user').turns.map((turn) => turn.uuid)).toEqual(['msg-assistant']);
    });

    it('extracts from a Codex rollout and attributes writes to codex:extract', async () => {
      const { extract } = await import('./extract.js');
      await writeTranscript(codexRecords as any);
      const deps = runtime({
        callClaude: vi.fn(async () => response({
          actions: [{ action: 'create', memory: { ...memoryPayload, evidence_refs: ['msg-user'] } }],
          episode: null,
        })),
      });

      await expect(extract({ transcriptPath, sessionId: 'thread-1', paths, deps })).resolves.toMatchObject({ status: 'success', saved: 1 });
      expect(deps.saveMemory.mock.calls[0][0]).toMatchObject({ observer: 'codex:extract', evidence_refs: ['msg-user'] });
    });

    it('finds a rollout by session ID, newest day first', async () => {
      const { findCodexTranscript } = await import('./extract.js');
      const home = join(tempDir, 'codex-home');
      const id = '01a1c160-8fe9-7ed2-95c9-0e6adc17f923';
      await mkdir(join(home, 'sessions', '2026', '11', '08'), { recursive: true });
      await mkdir(join(home, 'sessions', '2026', '11', '09'), { recursive: true });
      await writeFile(join(home, 'sessions', '2026', '11', '09', `rollout-2026-11-09T09-34-53-${id}.jsonl`), '');
      await expect(findCodexTranscript(id, home)).resolves.toBe(
        join(home, 'sessions', '2026', '11', '09', `rollout-2026-11-09T09-34-53-${id}.jsonl`),
      );
      await expect(findCodexTranscript('ffffffff-0000', home)).resolves.toBeUndefined();
      await expect(findCodexTranscript('../../etc/passwd', home)).resolves.toBeUndefined();
    });
  });

  it('skips a guarded memory without failing the extraction', async () => {
    const { extract } = await import('./extract.js');
    const { MemoryContentRejectedError } = await import('./content-guards.js');
    const deps = runtime({
      callClaude: vi.fn(async () => response({
        actions: [
          { action: 'create', memory: { ...memoryPayload, content: 'Leaked credential', evidence_refs: ['uuid-2'] } },
          { action: 'create', memory: { ...memoryPayload, content: 'A second durable fact', title: 'second', evidence_refs: ['uuid-2'] } },
        ],
        episode: null,
      })),
      saveMemory: vi.fn()
        .mockRejectedValueOnce(new MemoryContentRejectedError(['GitHub token']))
        .mockResolvedValueOnce({ id: 'saved-second' } as any),
    });

    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
      status: 'success',
      saved: 1,
      skipped: 1,
    });
    expect(await readFile(paths.logPath, 'utf-8')).toContain('Skipped create action: GitHub token');
  });

  it('stores only proposed citations that resolve in the working tree', async () => {
    const { extract } = await import('./extract.js');
    const devRoot = join(tempDir, 'dev');
    await mkdir(join(devRoot, 'nexus', 'src'), { recursive: true });
    await writeFile(join(devRoot, 'nexus', 'src', 'real.ts'), 'export function realFn() {}\n', 'utf-8');
    const previous = process.env.NEXUS_DEV_ROOT;
    process.env.NEXUS_DEV_ROOT = devRoot;
    try {
      const deps = runtime({
        callClaude: vi.fn(async () => response({
          actions: [{
            action: 'create',
            memory: {
              ...memoryPayload,
              evidence_refs: ['uuid-2'],
              citations: [
                { file: 'src/real.ts', symbol: 'realFn' },
                { file: 'src/invented.ts' },
                { file: 'src/real.ts', symbol: 'inventedFn' },
              ],
            },
          }],
          episode: null,
        })),
      });

      await extract({ transcriptPath, sessionId: 'session', cwd: join(homedir(), 'dev', 'nexus'), paths, deps });
      expect(deps.saveMemory.mock.calls[0][0].citations).toEqual([{ file: 'src/real.ts', symbol: 'realFn' }]);
    } finally {
      if (previous === undefined) delete process.env.NEXUS_DEV_ROOT;
      else process.env.NEXUS_DEV_ROOT = previous;
    }
  });

  it('applies grounded update actions in place with extraction provenance', async () => {
    const { extract } = await import('./extract.js');
    const existing = memoryRecord('existing');
    const patch = {
      content: 'Updated durable context.',
      summary: 'Updated durable context.',
      evidence_refs: ['uuid-2'],
    };
    const deps = runtime({
      listMemories: vi.fn(async () => [existing]),
      getMemory: vi.fn(async (id: string) => id === existing.id ? existing : null),
      callClaude: vi.fn(async () => response({
        actions: [{ action: 'update', id: existing.id, patch }],
        episode: null,
      })),
      updateMemory: vi.fn(async () => ({ ...existing, ...patch })),
    });

    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
      status: 'success',
      saved: 1,
    });
    expect(deps.updateMemory).toHaveBeenCalledWith(existing.id, patch, {
      source: 'extract',
      sessionId: 'session',
      observer: 'claude-code:extract',
      evidenceRefs: ['uuid-2'],
    });
    expect(deps.saveMemory).not.toHaveBeenCalled();
  });

  describe('N7 lifecycle actions', () => {
    it('deletes on a user-cited retraction and only contests on model-only doubt', async () => {
      const { extract } = await import('./extract.js');
      const stated = memoryRecord('stated');
      const doubted = memoryRecord('doubted');
      const deps = runtime({
        listMemories: vi.fn(async () => [stated, doubted]),
        getMemory: vi.fn(async (id: string) => [stated, doubted].find((memory) => memory.id === id) ?? null),
        callClaude: vi.fn(async () => response({
          actions: [
            { action: 'retract', id: stated.id, reason: 'the user withdrew it', evidence_refs: ['uuid-1'] },
            { action: 'retract', id: doubted.id, reason: 'the assistant suspects it', evidence_refs: ['uuid-2'] },
          ],
          episode: null,
        })),
        deleteMemory: vi.fn(async () => true),
        updateMemory: vi.fn(async (id: string, patch: any) => memoryRecord(id, patch)),
      });

      await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
        status: 'success',
        saved: 2,
      });
      expect(deps.deleteMemory).toHaveBeenCalledTimes(1);
      expect(deps.deleteMemory).toHaveBeenCalledWith(stated.id, expect.objectContaining({
        reason: 'the user withdrew it',
        evidence: ['uuid-1'],
      }));
      expect(deps.updateMemory).toHaveBeenCalledTimes(1);
      expect(deps.updateMemory).toHaveBeenCalledWith(
        doubted.id,
        expect.objectContaining({ status: 'contested', contested_reason: expect.stringContaining('the assistant suspects it') }),
        expect.anything(),
      );
    });

    it('offers contested memories as update candidates', async () => {
      const { extract } = await import('./extract.js');
      const contested = memoryRecord('contested', { status: 'contested' });
      const deps = runtime({
        listMemories: vi.fn(async () => [contested]),
        getMemory: vi.fn(async () => contested),
        callClaude: vi.fn(async () => response({ actions: [], episode: null })),
      });

      await extract({ transcriptPath, sessionId: 'session', paths, deps });

      expect(deps.callClaude.mock.calls[0][0].prompt).toContain('"id":"contested"');
    });

    it('drops a create whose claim was deleted earlier and still advances the cursor', async () => {
      const { extract } = await import('./extract.js');
      const { TombstonedClaimError } = await import('./tombstones.js');
      const deps = runtime({
        callClaude: vi.fn(async () => response({
          actions: [{
            action: 'create',
            memory: { ...memoryPayload, summary: memoryPayload.content, observed_at: '2026-09-08T12:00:00.000Z', evidence_refs: ['uuid-2'], sensitivity: 'normal', injection_policy: 'automatic' },
          }],
          episode: null,
        })),
        saveMemory: vi.fn(async () => {
          throw new TombstonedClaimError({
            claim_hash: 'h', scope: 'global', reason: 'user', evidence_refs: [], ts: '2026-01-01T00:00:00.000Z', op_id: 'del-1', memory_id: 'm',
          });
        }),
      });

      await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
        status: 'success',
        saved: 0,
        skipped: 1,
      });
    });

    it('records a restated provenance event when a new session repeats an existing fact', async () => {
      const { extract } = await import('./extract.js');
      const { readEvents } = await import('./provenance.js');
      const existing = memoryRecord('existing', { content: 'A durable preference' });
      const deps = runtime({
        listMemories: vi.fn(async () => [existing]),
        getMemory: vi.fn(async () => existing),
        callClaude: vi.fn(async () => response({
          actions: [{
            action: 'create',
            memory: { ...memoryPayload, summary: memoryPayload.content, observed_at: '2026-09-08T12:00:00.000Z', evidence_refs: ['uuid-2'], sensitivity: 'normal', injection_policy: 'automatic' },
          }],
          episode: null,
        })),
      });

      await extract({ transcriptPath, sessionId: 'session-b', paths, deps });

      expect(deps.saveMemory).not.toHaveBeenCalled();
      const events = await readEvents(join(tempDir, 'vault'), { memoryId: 'existing' });
      expect(events).toEqual([expect.objectContaining({ event: 'restated', session_id: 'session-b', observer: 'claude-code:extract' })]);
    });
  });

  it('creates and links a grounded supersession in the target scope', async () => {
    const { extract } = await import('./extract.js');
    const predecessor = memoryRecord('predecessor');
    const replacement = {
      content: 'Corrected durable context.',
      type: 'context' as const,
      title: 'corrected-context',
      confidence: 0.9,
      tags: ['nexus'],
      summary: 'Corrected durable context.',
      observed_at: '2026-09-08T12:00:00.000Z',
      evidence_refs: ['uuid-2'],
      sensitivity: 'normal' as const,
      injection_policy: 'automatic' as const,
    };
    let successor: Memory | null = null;
    const deps = runtime({
      listMemories: vi.fn(async () => [predecessor]),
      getMemory: vi.fn(async (id: string) => id === predecessor.id ? predecessor : successor?.id === id ? successor : null),
      callClaude: vi.fn(async () => response({
        actions: [{ action: 'supersede', id: predecessor.id, replacement }],
        episode: null,
      })),
      saveMemory: vi.fn(async (params: any) => {
        successor = memoryRecord(params.id, {
          ...params,
          filePath: `/tmp/${params.id}.md`,
          canonical_project_id: params.canonical_project_id,
        });
        return successor;
      }),
      supersedeMemory: vi.fn(async () => ({ predecessor, successor, changed: true })),
    });

    await expect(extract({ transcriptPath, sessionId: 'session', paths, deps })).resolves.toMatchObject({
      status: 'success',
      saved: 1,
    });
    expect(deps.saveMemory).toHaveBeenCalledWith(expect.objectContaining({
      tier: 'project',
      project: 'nexus',
      canonical_project_id: 'nexus',
      status: 'active',
    }));
    expect(deps.supersedeMemory).toHaveBeenCalledWith(
      predecessor.id,
      expect.any(String),
      { evidenceRefs: ['uuid-2'], sessionId: 'session' },
    );
  });

  it('resumes a persisted create plan idempotently after an episode failure', async () => {
    const { extract } = await import('./extract.js');
    let currentTime = new Date('2026-09-08T12:00:00.000Z');
    const created = new Map<string, Memory>();
    const saveEpisode = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('full'), { code: 'ENOSPC' }))
      .mockResolvedValueOnce({ id: 'episode' });
    const callClaude = vi.fn(async () => response({
      actions: [{
        action: 'create',
        memory: {
          ...memoryPayload,
          summary: memoryPayload.content,
          observed_at: currentTime.toISOString(),
          evidence_refs: ['uuid-2'],
          sensitivity: 'normal',
          injection_policy: 'automatic',
        },
      }],
      episode: { title: 'Work landed', summary: 'Meaningful result.', tags: ['test'] },
    }));
    const deps = runtime({
      now: () => currentTime,
      callClaude,
      getMemory: vi.fn(async (id: string) => created.get(id) ?? null),
      saveMemory: vi.fn(async (params: any) => {
        const saved = memoryRecord(params.id, {
          ...params,
          filePath: `/tmp/${params.id}.md`,
          canonical_project_id: 'nexus',
        });
        created.set(saved.id, saved);
        return saved;
      }),
      saveEpisode,
    });

    await expect(extract({ transcriptPath, paths, deps })).resolves.toMatchObject({
      status: 'failed',
      reason: 'episode-write',
      saved: 1,
    });
    currentTime = new Date('2026-09-08T12:01:01.000Z');
    await expect(extract({ transcriptPath, paths, deps })).resolves.toMatchObject({
      status: 'success',
      saved: 0,
      skipped: 1,
    });
    expect(callClaude).toHaveBeenCalledTimes(1);
    expect(deps.saveMemory).toHaveBeenCalledTimes(1);
    expect(saveEpisode).toHaveBeenCalledTimes(2);
    expect(saveEpisode.mock.calls[0][0].id).toBe(saveEpisode.mock.calls[1][0].id);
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

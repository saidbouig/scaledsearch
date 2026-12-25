import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseTaskResponse } from '../../src/engine/task';
import { checkReindexResult, executeOperation } from '../../src/migration/executor';
import { ElasticsearchEngine } from '../../src/engine/elasticsearch';
import { OpenSearchEngine } from '../../src/engine/opensearch';
import type { SearchEngine } from '../../src/engine/interface';

// Shape of GET /_tasks/<id> for a finished reindex where one document was
// rejected by the destination mapping (keyword "N/A" into a float field).
const TASK_WITH_REJECTED_DOC = {
  completed: true,
  task: { status: { total: 6, created: 5, updated: 0, version_conflicts: 0 } },
  response: {
    took: 40,
    timed_out: false,
    total: 6,
    created: 5,
    updated: 0,
    version_conflicts: 0,
    failures: [
      {
        index: 'products_v2',
        id: '6',
        cause: {
          type: 'document_parsing_exception',
          reason: "[1:10] failed to parse field [price] of type [float] in document with id '6'.",
        },
        status: 400,
      },
    ],
  },
};

const CLEAN_TASK = {
  completed: true,
  task: { status: { total: 6, created: 6 } },
  response: { total: 6, created: 6, updated: 0, version_conflicts: 0, timed_out: false, failures: [] },
};

describe('parseTaskResponse', () => {
  it('reads failures, counters and timed_out from the completed response', () => {
    const t = parseTaskResponse(TASK_WITH_REJECTED_DOC);
    expect(t.completed).toBe(true);
    expect(t.total).toBe(6);
    expect(t.created).toBe(5);
    expect(t.failures).toHaveLength(1);
    expect(t.timedOut).toBeUndefined();
    expect(t.canceled).toBeUndefined();
  });

  it('reports no failures for a clean task', () => {
    const t = parseTaskResponse(CLEAN_TASK);
    expect(t.failures).toBeUndefined();
    expect(t.created).toBe(6);
  });

  it('uses task.status counters while the task is still running', () => {
    const t = parseTaskResponse({ completed: false, task: { status: { total: 100, created: 40 } } });
    expect(t.completed).toBe(false);
    expect(t.total).toBe(100);
    expect(t.created).toBe(40);
  });

  it('reads the cancel reason', () => {
    expect(parseTaskResponse({ completed: true, response: { canceled: 'by user request' } }).canceled).toBe('by user request');
    expect(parseTaskResponse({ completed: true, task: { cancelled: true } }).canceled).toBe('cancelled');
  });

  it('flags timed_out', () => {
    expect(parseTaskResponse({ completed: true, response: { timed_out: true } }).timedOut).toBe(true);
  });
});

describe('checkReindexResult', () => {
  it('throws with count, counters and the first reasons when documents were rejected', () => {
    expect(() => checkReindexResult(parseTaskResponse(TASK_WITH_REJECTED_DOC), 'products_v1', 'products_v2'))
      .toThrow(/products_v1 → products_v2 finished with 1 failed document\(s\) \(5 created, 0 updated, of 6\).*doc 6: document_parsing_exception: \[1:10\] failed to parse field \[price\]/s);
  });

  it('lists at most three failures and says how many more there are', () => {
    const failures = [1, 2, 3, 4, 5].map(i => ({ id: String(i), cause: { type: 't', reason: `r${i}` }, status: 400 }));
    let msg = '';
    try {
      checkReindexResult({ completed: true, total: 5, created: 0, failures }, 'a', 'b');
    } catch (e: any) {
      msg = e.message;
    }
    expect(msg).toMatch(/5 failed document/);
    expect(msg).toMatch(/r1/);
    expect(msg).toMatch(/r3/);
    expect(msg).not.toMatch(/r4/);
    expect(msg).toMatch(/and 2 more/);
  });

  it('passes a clean task', () => {
    expect(() => checkReindexResult(parseTaskResponse(CLEAN_TASK), 'a', 'b')).not.toThrow();
  });

  const versionConflict = {
    index: 'b',
    id: '1',
    cause: { type: 'version_conflict_engine_exception', reason: 'version conflict, document already exists' },
    status: 409,
  };

  it('ignores version conflicts under conflicts: proceed', () => {
    expect(() =>
      checkReindexResult({ completed: true, total: 2, created: 1, versionConflicts: 1, failures: [versionConflict] }, 'a', 'b', { conflicts: 'proceed' }),
    ).not.toThrow();
  });

  it('still fails on non-conflict failures under conflicts: proceed', () => {
    const parse = { index: 'b', id: '2', cause: { type: 'document_parsing_exception', reason: 'bad' }, status: 400 };
    expect(() =>
      checkReindexResult({ completed: true, total: 2, created: 0, failures: [versionConflict, parse] }, 'a', 'b', { conflicts: 'proceed' }),
    ).toThrow(/1 failed document.*doc 2: document_parsing_exception/s);
  });

  it('treats a version conflict as a failure under the default conflicts: abort', () => {
    expect(() => checkReindexResult({ completed: true, total: 2, created: 1, failures: [versionConflict] }, 'a', 'b')).toThrow(
      /1 failed document/,
    );
  });

  it('fails a cancelled task', () => {
    expect(() => checkReindexResult({ completed: true, total: 10, created: 3, canceled: 'by user request' }, 'a', 'b')).toThrow(
      /was cancelled \(by user request\)/,
    );
  });

  it('fails a timed-out task', () => {
    expect(() => checkReindexResult({ completed: true, total: 10, created: 9, timedOut: true }, 'a', 'b')).toThrow(/timed out/);
  });
});

describe('executeOperation reindex: rejected documents fail the operation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function run(task: any, extra: Record<string, any> = {}) {
    const engine = { reindexAsync: vi.fn().mockResolvedValue('n:1'), getTask: vi.fn().mockResolvedValue(task) } as unknown as SearchEngine;
    const done = executeOperation(engine, { type: 'reindex', source: 'products_v1', dest: 'products_v2', ...extra } as any);
    const settled = done.then(() => 'ok', (e: Error) => e);
    await vi.runAllTimersAsync();
    return settled;
  }

  it('rejects when the completed task has failures', async () => {
    const res = await run(parseTaskResponse(TASK_WITH_REJECTED_DOC));
    expect(res).toBeInstanceOf(Error);
    expect((res as Error).message).toMatch(/1 failed document/);
  });

  it('resolves for a clean task', async () => {
    expect(await run(parseTaskResponse(CLEAN_TASK))).toBe('ok');
  });

  it('resolves under conflicts: proceed when only version conflicts were skipped', async () => {
    const task = parseTaskResponse({
      completed: true,
      response: { total: 2, created: 1, version_conflicts: 1, failures: [] },
    });
    expect(await run(task, { conflicts: 'proceed' })).toBe('ok');
  });
});

describe('adapters: getTask keeps response.failures', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ElasticsearchEngine.getTask', async () => {
    const es: any = Object.create(ElasticsearchEngine.prototype);
    es.client = { tasks: { get: vi.fn().mockResolvedValue(TASK_WITH_REJECTED_DOC) } };
    const t = await es.getTask('n:1');
    expect(t.completed).toBe(true);
    expect(t.failures).toHaveLength(1);
    expect(t.failures[0].id).toBe('6');
  });

  it('OpenSearchEngine.getTask', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify(TASK_WITH_REJECTED_DOC) }),
    );
    const os = new OpenSearchEngine('http://localhost:9201');
    const t = await os.getTask('n:1');
    expect(t.failures).toHaveLength(1);
    expect(t.created).toBe(5);
  });
});

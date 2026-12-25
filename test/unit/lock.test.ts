import { describe, it, expect, afterEach } from 'vitest';
import { MigrationHistory } from '../../src/migration/history';
import type { DocVersion } from '../../src/engine/interface';

// In-memory document store with Elasticsearch's optimistic-concurrency
// semantics: every write bumps a global seq_no, and if_seq_no writes fail
// with a 409 when the document has moved on.
class Store {
  docs = new Map<string, { source: any; seqNo: number }>();
  seq = 0;
}

function conflict(): Error {
  const e: any = new Error('version_conflict_engine_exception');
  e.statusCode = 409;
  return e;
}

// One process's view of the cluster. `down = true` simulates that process
// losing its connection (or hanging): all its calls fail.
function engineFor(store: Store) {
  const view = {
    down: false,
    check() {
      if (view.down) throw new Error('ECONNREFUSED');
    },
    indexExists: async () => (view.check(), true),
    createIndex: async () => view.check(),
    createDocument: async (_i: string, id: string, doc: any): Promise<DocVersion> => {
      view.check();
      if (store.docs.has(id)) throw conflict();
      const seqNo = ++store.seq;
      store.docs.set(id, { source: structuredClone(doc), seqNo });
      return { seqNo, primaryTerm: 1 };
    },
    getDocumentVersioned: async (_i: string, id: string) => {
      view.check();
      const d = store.docs.get(id);
      return d ? { source: structuredClone(d.source), version: { seqNo: d.seqNo, primaryTerm: 1 } } : null;
    },
    indexDocumentIfMatch: async (_i: string, id: string, doc: any, v: DocVersion): Promise<DocVersion | null> => {
      view.check();
      const d = store.docs.get(id);
      if (!d || d.seqNo !== v.seqNo) return null;
      const seqNo = ++store.seq;
      store.docs.set(id, { source: structuredClone(doc), seqNo });
      return { seqNo, primaryTerm: 1 };
    },
    deleteDocumentIfMatch: async (_i: string, id: string, v: DocVersion): Promise<boolean> => {
      view.check();
      const d = store.docs.get(id);
      if (!d || d.seqNo !== v.seqNo) return false;
      store.docs.delete(id);
      return true;
    },
    deleteDocument: async (_i: string, id: string) => {
      view.check();
      store.docs.delete(id);
    },
  };
  return view;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
// Fast timings so the tests run in well under a second.
const FAST = { renewIntervalMs: 20, staleAfterMs: 150 };

const held: MigrationHistory[] = [];
function history(engine: any, opts = FAST) {
  const h = new MigrationHistory(engine, 'h', opts);
  held.push(h);
  return h;
}

afterEach(async () => {
  for (const h of held.splice(0)) await h.releaseLock();
});

describe('migration lock', () => {
  it('lets only one process hold a fresh lock', async () => {
    const store = new Store();
    const a = history(engineFor(store));
    const b = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    expect(await b.acquireLock()).toBe(false);
  });

  it('is renewed while the holder runs, so a long run is never taken over', async () => {
    const store = new Store();
    const a = history(engineFor(store));
    const b = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    const firstSeq = store.docs.get('_lock')!.seqNo;

    // Run for 3x the stale window: without renewal B would take over.
    await sleep(FAST.staleAfterMs * 3);
    expect(store.docs.get('_lock')!.seqNo).toBeGreaterThan(firstSeq);
    expect(await b.acquireLock()).toBe(false);
    expect(() => a.assertLockHeld()).not.toThrow();
  });

  it('can be taken over only once renewals have stopped, and the old holder then stops', async () => {
    const store = new Store();
    const engA = engineFor(store);
    const a = history(engA);
    const b = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    const ownerA = store.docs.get('_lock')!.source.owner;

    engA.down = true; // A hangs / loses the cluster: no more renewals land
    expect(await b.acquireLock()).toBe(false); // still fresh
    await sleep(FAST.staleAfterMs + 60);
    expect(await b.acquireLock()).toBe(true); // stale now: B takes over
    expect(store.docs.get('_lock')!.source.owner).not.toBe(ownerA);

    // A must not carry on with the next operation.
    expect(() => a.assertLockHeld()).toThrow(/Lost the migration lock/);

    // A comes back: its next renewal sees B's lock and gives up.
    engA.down = false;
    await sleep(FAST.renewIntervalMs * 3);
    expect(() => a.assertLockHeld()).toThrow(/Lost the migration lock/);
    expect(await history(engineFor(store)).acquireLock()).toBe(false); // B still holds it
  });

  it("release never deletes another process's lock", async () => {
    const store = new Store();
    const engA = engineFor(store);
    const a = history(engA);
    const b = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    engA.down = true;
    await sleep(FAST.staleAfterMs + 60);
    expect(await b.acquireLock()).toBe(true);
    const bLock = store.docs.get('_lock')!.source;

    engA.down = false;
    await a.releaseLock(); // A finishes late and releases
    expect(store.docs.get('_lock')?.source.owner).toBe(bLock.owner);

    // A third process still can't get in while B runs.
    expect(await history(engineFor(store)).acquireLock()).toBe(false);
  });

  it('releaseLock on an instance that never held the lock leaves it alone', async () => {
    const store = new Store();
    const a = history(engineFor(store));
    const b = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    expect(await b.acquireLock()).toBe(false);
    await b.releaseLock();
    expect(store.docs.has('_lock')).toBe(true);
    await a.releaseLock();
    expect(store.docs.has('_lock')).toBe(false);
  });

  it('lets exactly one of several racers take over a stale lock', async () => {
    const store = new Store();
    store.docs.set('_lock', {
      source: { owner: 'dead', locked_at: new Date(0).toISOString(), renewed_at: new Date(0).toISOString() },
      seqNo: ++store.seq,
    });
    const racers = [1, 2, 3, 4, 5].map(() => history(engineFor(store)));
    const results = await Promise.all(racers.map(r => r.acquireLock()));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('keeps the 10-minute expiry for locks written by older versions (no renewed_at)', async () => {
    const store = new Store();
    const legacy = (minutesAgo: number) =>
      store.docs.set('_lock', {
        source: { locked_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), pid: 1 },
        seqNo: ++store.seq,
      });
    const real = { renewIntervalMs: 30_000, staleAfterMs: 5 * 60_000 };

    legacy(6); // past the new 5-minute window, but an old CLI may still be running
    expect(await history(engineFor(store), real).acquireLock()).toBe(false);

    legacy(11);
    expect(await history(engineFor(store), real).acquireLock()).toBe(true);
  });

  it('release removes our own lock even after a renewal whose response was lost', async () => {
    const store = new Store();
    const eng = engineFor(store);
    const a = history(eng);
    expect(await a.acquireLock()).toBe(true);
    // Simulate a renewal that landed on the cluster but whose response never
    // reached us: the stored seq_no moves on, ours is now out of date.
    const d = store.docs.get('_lock')!;
    store.docs.set('_lock', { source: { ...d.source, renewed_at: new Date().toISOString() }, seqNo: ++store.seq });
    await a.releaseLock();
    expect(store.docs.has('_lock')).toBe(false);
  });

  it('can be acquired again after release', async () => {
    const store = new Store();
    const a = history(engineFor(store));
    expect(await a.acquireLock()).toBe(true);
    await a.releaseLock();
    expect(await a.acquireLock()).toBe(true);
    expect(() => a.assertLockHeld()).not.toThrow();
  });
});

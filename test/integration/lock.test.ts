/**
 * Migration lock against a real cluster: renewal, takeover only after
 * renewals stop, owner-checked release, and compare-and-swap races.
 *
 * Runs through both adapters: the official ES client, and the HTTP adapter
 * (used for OpenSearch and ES 7/8), pointed at ES_TEST_HOST, and at
 * OS_TEST_HOST when an OpenSearch cluster is reachable.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { ES_HOST, OS_HOST, isReachable, cleanupIndex, uniqueIndexName } from '../helpers/cluster';
import { ElasticsearchEngine } from '../../src/engine/elasticsearch';
import { OpenSearchEngine } from '../../src/engine/opensearch';
import type { SearchEngine } from '../../src/engine/interface';
import { MigrationHistory } from '../../src/migration/history';

const esReachable = await isReachable(ES_HOST);
const osReachable = await isReachable(OS_HOST);

const FAST = { renewIntervalMs: 100, staleAfterMs: 1500 };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Wraps an engine so one process can be cut off from the cluster.
function cuttable(engine: SearchEngine): { engine: SearchEngine; cut: (down: boolean) => void } {
  let down = false;
  const proxy = new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        if (down) return Promise.reject(new Error('ECONNREFUSED (simulated)'));
        return value.apply(target, args);
      };
    },
  });
  return { engine: proxy, cut: d => (down = d) };
}

const targets: Array<[string, boolean, () => SearchEngine]> = [
  [`official ES client @ ${ES_HOST}`, esReachable, () => new ElasticsearchEngine(ES_HOST)],
  [`HTTP adapter @ ${ES_HOST}`, esReachable, () => new OpenSearchEngine(ES_HOST)],
  [`HTTP adapter @ ${OS_HOST} (OpenSearch)`, osReachable, () => new OpenSearchEngine(OS_HOST)],
];

for (const [label, reachable, make] of targets) {
  (reachable ? describe : describe.skip)(`migration lock: ${label}`, () => {
    const engine = make();
    let index = '';
    const instances: MigrationHistory[] = [];
    const history = (e: SearchEngine = engine, opts: any = FAST) => {
      const h = new MigrationHistory(e, index, opts);
      instances.push(h);
      return h;
    };
    const lockDoc = async () => (await engine.getDocumentVersioned(index, '_lock'))?.source;

    afterEach(async () => {
      for (const h of instances.splice(0)) await h.releaseLock();
      await cleanupIndex(engine, index);
    });

    it('is renewed while held, so a long run is never taken over', async () => {
      index = uniqueIndexName('ss_lock');
      const a = history();
      expect(await a.acquireLock()).toBe(true);
      const first = await lockDoc();
      await sleep(FAST.staleAfterMs * 2);
      const later = await lockDoc();
      expect(later.owner).toBe(first.owner);
      expect(new Date(later.renewed_at).getTime()).toBeGreaterThan(new Date(first.renewed_at).getTime());
      expect(await history().acquireLock()).toBe(false);
      expect(() => a.assertLockHeld()).not.toThrow();
    });

    it('is taken over only after renewals stop; the old holder stops and cannot release the new lock', async () => {
      index = uniqueIndexName('ss_lock');
      const { engine: engA, cut } = cuttable(make());
      const a = history(engA);
      const b = history();
      expect(await a.acquireLock()).toBe(true);
      const ownerA = (await lockDoc()).owner;

      cut(true); // A hangs: renewals stop landing
      expect(await b.acquireLock()).toBe(false);
      await sleep(FAST.staleAfterMs + 500);
      expect(await b.acquireLock()).toBe(true);
      const ownerB = (await lockDoc()).owner;
      expect(ownerB).not.toBe(ownerA);
      expect(() => a.assertLockHeld()).toThrow(/Lost the migration lock/);

      cut(false); // A comes back and finishes late
      await a.releaseLock();
      expect((await lockDoc())?.owner).toBe(ownerB);
      expect(await history().acquireLock()).toBe(false);

      await b.releaseLock();
      expect(await lockDoc()).toBeUndefined();
    });

    it('lets exactly one of several racers take over a stale lock', async () => {
      index = uniqueIndexName('ss_lock');
      await history().ensureIndex();
      const old = new Date(Date.now() - 60_000).toISOString();
      await engine.indexDocument(index, '_lock', { owner: 'dead', pid: 1, host: 'x', locked_at: old, renewed_at: old });
      const racers = [1, 2, 3, 4, 5].map(() => history(make()));
      const results = await Promise.all(racers.map(r => r.acquireLock()));
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('keeps the 10-minute expiry for locks from older versions', async () => {
      index = uniqueIndexName('ss_lock');
      await history().ensureIndex();
      const real = { renewIntervalMs: 30_000, staleAfterMs: 5 * 60_000 };
      await engine.indexDocument(index, '_lock', { locked_at: new Date(Date.now() - 6 * 60_000).toISOString(), pid: 1 });
      expect(await history(engine, real).acquireLock()).toBe(false);
      await engine.indexDocument(index, '_lock', { locked_at: new Date(Date.now() - 11 * 60_000).toISOString(), pid: 1 });
      expect(await history(engine, real).acquireLock()).toBe(true);
    });
  });
}

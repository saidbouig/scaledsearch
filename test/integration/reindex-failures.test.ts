/**
 * A reindex where the cluster rejects documents must fail the operation,
 * while version conflicts skipped under `conflicts: proceed` must not.
 * Real cluster, both adapters.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { ES_HOST, OS_HOST, isReachable, cleanupIndex, uniqueIndexName } from '../helpers/cluster';
import { ElasticsearchEngine } from '../../src/engine/elasticsearch';
import { OpenSearchEngine } from '../../src/engine/opensearch';
import type { SearchEngine } from '../../src/engine/interface';
import { executeOperation } from '../../src/migration/executor';

const esReachable = await isReachable(ES_HOST);
const osReachable = await isReachable(OS_HOST);

const targets: Array<[string, boolean, () => SearchEngine]> = [
  [`official ES client @ ${ES_HOST}`, esReachable, () => new ElasticsearchEngine(ES_HOST)],
  [`HTTP adapter @ ${ES_HOST}`, esReachable, () => new OpenSearchEngine(ES_HOST)],
  [`HTTP adapter @ ${OS_HOST} (OpenSearch)`, osReachable, () => new OpenSearchEngine(OS_HOST)],
];

for (const [label, reachable, make] of targets) {
  (reachable ? describe : describe.skip)(`reindex result checks: ${label}`, () => {
    const engine = make();
    const created: string[] = [];
    const name = (p: string) => {
      const n = uniqueIndexName(p);
      created.push(n);
      return n;
    };
    const refresh = (i: string) => engine.apiCall('POST', `/${i}/_refresh`);
    const count = async (i: string) => (await engine.apiCall('GET', `/${i}/_count`)).count;

    afterEach(async () => {
      for (const i of created.splice(0)) await cleanupIndex(engine, i);
    });

    // Elasticsearch 8+ reports document_parsing_exception, OpenSearch mapper_parsing_exception.
    it('fails when a document is rejected by the destination mapping', async () => {
      const src = name('ss_rx_src');
      const dst = name('ss_rx_dst');
      await engine.createIndex(src, { mappings: { properties: { price: { type: 'keyword' } } } });
      for (const [id, price] of [['1', '1.50'], ['2', '2.50'], ['3', 'N/A']]) {
        await engine.indexDocument(src, id, { price });
      }
      await engine.createIndex(dst, { mappings: { properties: { price: { type: 'float' } } } });

      await expect(executeOperation(engine, { type: 'reindex', source: src, dest: dst } as any)).rejects.toThrow(
        /finished with 1 failed document\(s\) \(2 created, 0 updated, of 3\).*doc 3: (document|mapper)_parsing_exception/s,
      );
      await refresh(dst);
      expect(await count(dst)).toBe(2);
    });

    it('succeeds under conflicts: proceed when only version conflicts are skipped', async () => {
      const src = name('ss_rx_src');
      const dst = name('ss_rx_dst');
      for (const id of ['1', '2', '3']) await engine.indexDocument(src, id, { n: Number(id) });
      await engine.indexDocument(dst, '1', { n: 100 }); // written "live" before the backfill

      await executeOperation(engine, { type: 'reindex', source: src, dest: dst, op_type: 'create', conflicts: 'proceed' } as any);
      await refresh(dst);
      expect(await count(dst)).toBe(3);
      const doc = await engine.getDocumentVersioned(dst, '1');
      expect(doc?.source.n).toBe(100); // live write kept
    });

    it('fails on a version conflict under the default conflicts: abort', async () => {
      const src = name('ss_rx_src');
      const dst = name('ss_rx_dst');
      for (const id of ['1', '2']) await engine.indexDocument(src, id, { n: Number(id) });
      await engine.indexDocument(dst, '1', { n: 100 });

      await expect(
        executeOperation(engine, { type: 'reindex', source: src, dest: dst, op_type: 'create' } as any),
      ).rejects.toThrow(/failed document.*version_conflict_engine_exception/s);
    });
  });
}

/**
 * Auth errors must not be reported as "offline".
 *
 * Runs the CLI against small local HTTP servers, no real cluster needed:
 * - 401 everywhere: the cluster rejects the credentials
 * - 403 on the history index: the cluster answers GET / but the user lacks
 *   privileges (checked through both the official ES client and the HTTP
 *   adapter used for OpenSearch and ES 7/8)
 * - nothing listening: a truly unreachable cluster keeps offline mode
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { AddressInfo } from 'net';
import { execFile } from 'child_process';
import { makeTmpDir, cleanupTmpDir } from '../helpers/tmpDir';

const CLI = path.resolve(__dirname, '../../src/index.ts');
const TSX = path.resolve(__dirname, '../../node_modules/.bin/tsx');

// Async on purpose: the fake servers live in this process, so a blocking
// execSync would stop them from answering.
function runCli(cwd: string, args: string[]): Promise<{ out: string; status: number }> {
  return new Promise(resolve => {
    execFile(TSX, [CLI, ...args], { cwd, env: { ...process.env, NODE_ENV: 'test', FORCE_COLOR: '0' } }, (err: any, stdout, stderr) => {
      resolve({ out: `${stdout}${stderr}`, status: err ? (typeof err.code === 'number' ? err.code : 1) : 0 });
    });
  });
}

const ES_HEADERS = { 'content-type': 'application/json', 'x-elastic-product': 'Elasticsearch' };
const ROOT = JSON.stringify({
  name: 'fake',
  cluster_name: 'fake',
  version: { number: '9.0.0', build_flavor: 'default' },
  tagline: 'You Know, for Search',
});

function listen(handler: http.RequestListener): Promise<http.Server> {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
const urlOf = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

let unauthorized: http.Server;
let forbidden: http.Server;
let unreachableUrl: string;

beforeAll(async () => {
  unauthorized = await listen((_req, res) => {
    res.writeHead(401, ES_HEADERS);
    res.end(JSON.stringify({ error: { type: 'security_exception', reason: 'missing authentication credentials' }, status: 401 }));
  });
  forbidden = await listen((req, res) => {
    if (req.url === '/' || req.url === '') {
      res.writeHead(200, ES_HEADERS);
      res.end(req.method === 'HEAD' ? undefined : ROOT);
      return;
    }
    res.writeHead(403, ES_HEADERS);
    res.end(
      req.method === 'HEAD'
        ? undefined
        : JSON.stringify({ error: { type: 'security_exception', reason: 'action [indices:data/read/search] is unauthorized for user [ci]' }, status: 403 }),
    );
  });
  // Grab a free port, then close it so nothing listens there.
  const tmp = await listen(() => {});
  unreachableUrl = urlOf(tmp);
  await new Promise(r => tmp.close(r));
});

afterAll(async () => {
  await Promise.all([unauthorized, forbidden].map(s => new Promise(r => s.close(r))));
});

async function project(host: string, engine: 'elasticsearch' | 'opensearch' = 'elasticsearch'): Promise<string> {
  const dir = makeTmpDir('scaledsearch-auth-');
  await runCli(dir, ['migrate', 'init']);
  const cfgPath = path.join(dir, '.scaledsearch', 'config.yaml');
  const cfg = fs
    .readFileSync(cfgPath, 'utf-8')
    .replace('http://localhost:9200', host)
    .replace(/^engine: elasticsearch$/m, `engine: ${engine}`);
  fs.writeFileSync(cfgPath, cfg, 'utf-8');
  // A self-contained valid migration, so `validate` passes offline.
  fs.writeFileSync(
    path.join(dir, 'migrations', 'V001__first.yaml'),
    'description: first\noperations:\n  - type: create_index\n    index: products\n    mappings:\n      properties:\n        name: { type: text }\n',
    'utf-8',
  );
  return dir;
}

const COMMANDS: string[][] = [
  ['migrate', 'status'],
  ['migrate', 'validate'],
  ['migrate', 'diff'],
  ['migrate', 'apply', '--dry-run'],
];

describe('401: rejected credentials exit non-zero with a clear message', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await project(urlOf(unauthorized));
  });
  afterAll(() => cleanupTmpDir(dir));

  for (const args of COMMANDS) {
    it(`${args.slice(1).join(' ')}`, async () => {
      const { out, status } = await runCli(dir, args);
      expect(status).toBe(1);
      expect(out).toMatch(/Authentication failed \(401\)/);
      expect(out).not.toMatch(/offline/i);
    });
  }
});

describe('403: missing privileges on the history index exit non-zero', () => {
  for (const engine of ['elasticsearch', 'opensearch'] as const) {
    describe(`via the ${engine === 'elasticsearch' ? 'official ES client' : 'HTTP adapter'}`, () => {
      let dir: string;
      beforeAll(async () => {
        dir = await project(urlOf(forbidden), engine);
      });
      afterAll(() => cleanupTmpDir(dir));

      for (const args of COMMANDS) {
        it(`${args.slice(1).join(' ')}`, async () => {
          const { out, status } = await runCli(dir, args);
          expect(status).toBe(1);
          expect(out).toMatch(/\(403\)/);
          expect(out).not.toMatch(/offline/i);
        });
      }
    });
  }
});

describe('unreachable cluster keeps offline behaviour (exit 0)', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await project(unreachableUrl);
  });
  afterAll(() => cleanupTmpDir(dir));

  it('status', async () => {
    const { out, status } = await runCli(dir, ['migrate', 'status']);
    expect(status).toBe(0);
    expect(out).toMatch(/Offline \(cannot reach/);
  });

  it('apply --dry-run', async () => {
    const { out, status } = await runCli(dir, ['migrate', 'apply', '--dry-run']);
    expect(status).toBe(0);
    expect(out).toMatch(/offline — showing all migrations/);
  });

  it('validate', async () => {
    const { out, status } = await runCli(dir, ['migrate', 'validate']);
    expect(status).toBe(0);
    expect(out).toMatch(/All 1 migration\(s\) valid/);
  });

  it('diff', async () => {
    const { status } = await runCli(dir, ['migrate', 'diff']);
    expect(status).toBe(0);
  });
});

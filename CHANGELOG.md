# Changelog

All notable changes to ScaledSearch are documented here.
This project follows [Keep a Changelog](https://keepachangelog.com/) and [Semantic Versioning](https://semver.org/).

## [1.2.2] - 2026-12-25

### Upgrade notes
- `status`, `diff`, `validate` and `apply --dry-run` now exit 1 when the
  cluster answers 401 or 403. Before, they printed "offline" and exited 0.
  Scripts or CI jobs that passed with bad or missing credentials will now
  fail until the credentials are fixed.
- Upgrade every machine and CI runner that runs `apply` or `rollback` against
  the same cluster at the same time. 1.2.1 and older ignore lock renewals:
  they still treat any lock as expired 10 minutes after it was taken, so a
  1.2.1 process can take over the lock of a 1.2.2 run that is still going.
  1.2.1 also deletes the lock on exit without checking who owns it.

### Fixed
- A `reindex` whose task finished with rejected documents (for example a value
  that doesn't fit the new mapping) was reported as a success, so later
  operations such as `swap_alias` ran on an incomplete index. The migration
  now fails with the number of failed documents and the first reasons, before
  any later operation. The same applies to a cancelled or timed-out reindex
  task. Version conflicts skipped under `conflicts: proceed` are still allowed.
- The migration lock expired after 10 minutes and was never renewed, so a
  second `apply` could take it over during a long reindex, and releasing the
  lock deleted it without checking who owned it. The holder now renews the
  lock every 30 seconds while it runs. Another process can take it over only
  after 5 minutes without a renewal (10 minutes for locks written by older
  versions), using a compare-and-swap write so only one process wins. A
  process that lost its lock stops before its next operation, and release
  only removes its own lock. This covers both `apply` and `rollback`.
- `status`, `validate`, `diff` and `apply --dry-run` reported a cluster that
  rejected the credentials (401) or the user's privileges (403) as "offline"
  and exited 0. They now print the authentication error and exit 1. An
  unreachable cluster still falls back to offline mode.

## [1.2.1] - 2026-12-09

### Security
- Updated runtime dependencies: `@elastic/elasticsearch` 9.3.4 → 9.6.0 and
  `undici` 7.25.0 → 7.30.5 (high-severity advisories fixed after 7.30.0).
  The client no longer pulls in `@opentelemetry/core`, which had a moderate
  advisory. `npm audit --omit=dev` now reports 0 vulnerabilities.

### Fixed
- `migrate create` now uses the configured engine when generating migration
  files, so OpenSearch projects get an OpenSearch template. Thanks
  [@nick-kang](https://github.com/nick-kang) ([#22](https://github.com/saidbouig/scaledsearch/pull/22)).
- The OpenSearch template's default `target_version` is `>=2.0`, matching the
  supported OpenSearch 2.x and 3.x range.
- `engines.node` is now `>=22` (was `>=18`). The Elasticsearch client that
  installs today (`@elastic/elasticsearch` 9.6) requires Node 22. On Node 18
  the CLI crashed at startup with `ReferenceError: File is not defined`,
  including in 1.2.0. npm now warns users on older Node versions at install
  time instead. Node 18 and 20 are both end-of-life.
- Aligned the dev dependency `@vitest/coverage-v8` with `vitest` 3.2 so a clean
  `npm ci` works again.

### Docs
- `target_version` is documented as informational: it is read but not yet
  enforced at apply time.
- OpenSearch 1.x is marked as untested and not supported.
- The supported-versions line now reads "Supports Elasticsearch 7.x–9.x and
  OpenSearch 2.x–3.x".

## [1.2.0] - 2026-06-18

### Added
- `reindex` operations accept `op_type`, `conflicts`, `version_type`, and `query`,
  enabling a delta-safe zero-downtime reindex while clients are still writing
  (backfill + delta catch-up) directly in YAML. Omitting these reproduces the
  previous behavior. The [zero-downtime guide](docs/guides/zero-downtime.md)
  documents the full live-writes sequence, including the `_refresh`-before-swap
  step required under a high `refresh_interval`.
  ([#20](https://github.com/saidbouig/scaledsearch/pull/20))

### Fixed
- Resolved TypeScript errors in cluster detection (`version.distribution` reads in
  `getClusterInfo`/`detectEngine`), so `tsc --noEmit` is clean. No behavior change.
  ([#20](https://github.com/saidbouig/scaledsearch/pull/20))

## [1.1.0] - 2026-06-12

### Added
- `migrate validate` now simulates the end-state from your migration files
  (offline), surfacing wildcard and reindex-destination resolution — not just
  file integrity. ([#12](https://github.com/saidbouig/scaledsearch/pull/12))
- `migrate import` captures more of the cluster: index templates, ingest
  pipelines, alias options, and closed-index state.
  ([#14](https://github.com/saidbouig/scaledsearch/pull/14))
- `migrate import` automatically excludes built-in/system-owned templates,
  pipelines, and indices (APM, Fleet, ML, ILM/SLM history, leading-dot system
  indices, and OpenSearch plugin state) so the generated baseline doesn't fight
  the cluster on replay. ([#14](https://github.com/saidbouig/scaledsearch/pull/14))

### Fixed
- Failed migrations are no longer recorded as applied.
  ([#9](https://github.com/saidbouig/scaledsearch/pull/9))
- `migrate init` now derives a per-project history index name, so multiple
  projects on one cluster no longer share history.
  ([#10](https://github.com/saidbouig/scaledsearch/pull/10))
- History index hashing resolves the real path of the cwd first, fixing
  symlink, long-name, and upgrade-path edge cases.
  ([#11](https://github.com/saidbouig/scaledsearch/pull/11))
- `migrate init` self-heals partial setups and reports filesystem errors
  with friendly messages. ([#13](https://github.com/saidbouig/scaledsearch/pull/13))
- `status`, `diff`, and `apply` handle corrupted migration files gracefully
  and surface orphaned history entries instead of crashing.
  ([#15](https://github.com/saidbouig/scaledsearch/pull/15),
  [#16](https://github.com/saidbouig/scaledsearch/pull/16),
  [#17](https://github.com/saidbouig/scaledsearch/pull/17))
- `apply` validates `--target`, honors it in dry-run, and reports friendly
  errors on corrupt files. ([#17](https://github.com/saidbouig/scaledsearch/pull/17))

## [1.0.5] - 2026-05-19

### Fixed
- CLI version is now read from `package.json` instead of a hardcoded string,
  so `--version` always matches the published release.

## [1.0.4] - 2026-05-19

### Fixed
- Race in stale-lock recovery in `acquireLock`.
  ([#8](https://github.com/saidbouig/scaledsearch/pull/8))

### Added
- Expanded test coverage: OpenSearch coverage, engine factory + status tests,
  import/diff/engine-extras, history, rollback, and migrate-apply edge cases.

## [1.0.3] - 2026-05-19

### Fixed
- 1.0.2 shipped with a stale `dist/` that did not include the bug fix below.
  Published with a `prepublishOnly` hook that rebuilds + retests before every
  publish, so this cannot happen again.

## [1.0.2] - 2026-05-19 [DEPRECATED]

Skipped. Tag exists in git but the npm tarball was built before the fix and
behaves identically to 1.0.1. Use 1.0.3 instead.

### Fixed (intended, not actually shipped in 1.0.2)
- `create_index` operations using Flyway-style `body: { mappings: ... }` were
  double-wrapped before being sent to the cluster, causing Elasticsearch to
  reject them with `mapper_parsing_exception: Root mapping definition has
  unsupported parameters`. Both `mappings:` and `body:` shapes now normalize
  correctly. ([#6](https://github.com/saidbouig/scaledsearch/pull/6))

### Added
- Test suite (Vitest): 42 unit tests + 26 integration tests = 68 total.
- Docker Compose harness with Elasticsearch 9.0 + OpenSearch 2.19 for
  integration tests.
- `npm test`, `test:unit`, `test:integration`, `test:all`, `test:watch`,
  `test:coverage`, `docker:up`, `docker:down` scripts.

## [1.0.1] - 2026-05-05

- Initial public release.

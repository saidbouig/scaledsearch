# Supported Engines

| Engine | Versions | Status |
|--------|----------|--------|
| Elasticsearch | 7.x, 8.x, 9.x | ✅ Verified |
| OpenSearch | 2.x, 3.x | ✅ Verified |
| OpenSearch | 1.x | Untested, not supported |
| Solr | 8.x, 9.x | Coming soon |

Supports Elasticsearch 7.x–9.x and OpenSearch 2.x–3.x.

## How it works

ScaledSearch talks to clusters through a single `SearchEngine` interface, with one
adapter per engine. Elasticsearch and OpenSearch both use the official
`@elastic/elasticsearch` client, which is wire-compatible across ES 7–9 and
OpenSearch.

Set the engine in your [config](configuration.md):

```yaml
engine: elasticsearch   # or: opensearch
```

## Version constraints

A migration may declare a `target_version` constraint:

```yaml
target_version: ">=8.0"
```

Today this field is informational only. ScaledSearch reads it but does not compare
it against the connected cluster, so a migration is applied even if the cluster
version does not match. Use it to document which versions a migration was
written for, for example when it relies on `dense_vector`.

## System-object filtering on import

When importing an existing cluster, ScaledSearch excludes engine-owned objects so
your baseline contains only *your* schema, not the cluster's plumbing:

- Leading-dot system indices/templates (universal to ES and OpenSearch)
- Elasticsearch built-ins: APM, Fleet, ML, monitoring, ILM/SLM history, watcher,
  connectors, behavioral analytics, and `@template`/`@pipeline` convention names
- OpenSearch plugin state: `.opensearch-*`, `.opendistro-*`, `.plugins-*`,
  `top_queries-*`, `.tasks`

See the [importing guide](guides/importing.md).

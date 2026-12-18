# @promact/rag-store-pgvector

Postgres + pgvector `VectorStore` for `@promact/rag-core` (private, not yet published). Vector,
full-text and hybrid (RRF) search, with tenant/ACL filtering inside every SQL query.

```ts
import { createRag, markdownExtractor } from '@promact/rag-core';
import { createPgVectorStore } from '@promact/rag-store-pgvector';

const vectorStore = createPgVectorStore({ connectionString: process.env.DATABASE_URL! });
// or share the app's pool: createPgVectorStore({ pool, schema: 'rag', textSearchConfig: 'english' })

const rag = createRag({ collection: 'kb-chunks', vectorStore, embeddings, extractors: [markdownExtractor()],
  chunking: { targetTokens: 400, maxTokens: 600, overlapTokens: 0 } });
// on shutdown
await vectorStore.close();
```

Needs Postgres with the [`vector`](https://github.com/pgvector/pgvector) extension (0.5+ for HNSW;
0.8+ enables iterative index scans). `ensureCollection` runs `CREATE EXTENSION IF NOT EXISTS vector`
unless `createExtension: false` (for roles without that privilege: have an admin create it once).

## Options

| Option | Default | |
|---|---|---|
| `connectionString` / `pool` | — | Exactly one. A given pool is never ended by the store. |
| `schema` | `public` | Must exist. |
| `tablePrefix` | `rag_` | Tables: `<prefix>collections` (registry) and `<prefix>c_<hash>` per collection. |
| `textSearchConfig` | `simple` | Postgres text-search config for **new** collections (e.g. `english` for stemming). Fixed per collection. |
| `rrfK` | 60 | RRF constant. |
| `hybridCandidates` | max(4×topK, 50), ≤ 1000 | Candidates per list before fusion. |
| `iterativeScan` | `relaxed_order` | pgvector ≥ 0.8 `hnsw.iterative_scan`, set per search transaction, so tenant/ACL filters don't starve the HNSW index. `off` to disable. |
| `createExtension` | `true` | |

## Schema and behaviour

- One table per collection, primary key **`(tenant_id, chunk_id)`** (chunk ids are only unique per tenant).
  Columns follow spec §10.1; the chunk's other fields are kept in a `jsonb` column.
- Indexes: HNSW (`vector_cosine_ops`, only for ≤ 2000 dimensions; larger collections use exact search),
  GIN on a generated `tsvector`, `(tenant_id, document_id)`, `(model_id, content_hash)`.
- `search`, `getByIds`: `WHERE tenant_id = $1 AND acl_groups && $2` in the SQL (a principal with no groups
  sees nothing). Parents (`metadata.role = 'parent'`) are stored without a vector and never ranked.
- All values are bound parameters. Identifiers (schema, prefix) and the text-search config are validated
  against strict patterns at construction; the collection name only reaches SQL as a parameter (the table
  name is a hash of it).
- Scores: vector = cosine similarity (`1 − <=>`); keyword = `ts_rank(…, 32)` in [0, 1), matching **any**
  query term (stemmed/stop-worded by the config), like the core store; hybrid = RRF of the two lists in one
  SQL statement, normalised so rank 1 in both lists = 1.0. `minScore` applies to those scores.
- `ensureCollection` is serialised across app instances with an advisory lock and refuses an existing
  collection with a different model or dimension count (§10.2: a new model means a new collection).
- Abort signals are checked before each statement; a statement already sent runs to completion.
- Text or metadata containing NUL (`\u0000`) is rejected: Postgres can't store it.

## Tests

- Unit tests (`index.test.ts`) use a fake pool: no database, 100% line coverage.
- **Integration tests** (`index.integration.test.ts`) run against a real Postgres + pgvector and are
  **skipped unless `RAG_PG_URL` is set**. Each run creates and drops its own schema. Covers round-trips,
  exact float vectors, all three search modes, cross-tenant leakage, ACL trimming, hostile input, and the
  full `createRag` ingest → retrieve → delete flow.

```sh
RAG_PG_URL=postgres://postgres:postgres@localhost:5432/postgres npx jest packages/rag-store-pgvector
```

Moving from the in-memory or file store to pgvector is a re-ingest, not a migration.

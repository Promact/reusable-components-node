import { createHash } from 'crypto';
import { Pool } from 'pg';
import type {
  ChunkRecord, ChunkRef, CollectionDefinition, DocumentChunk, RecordFilter, RetrievalFilter, ScoredChunk, SearchRequest, VectorStore,
} from '@promact/rag-core';

/** The subset of `pg.Pool` this store uses. A `pg.Pool` satisfies it; tests inject a fake. */
export interface PgQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}
export interface PgClientLike extends PgQueryable {
  release(err?: Error | boolean): void;
}
export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export interface PgVectorStoreOptions {
  /** Postgres URL. Give this or `pool`, not both. */
  connectionString?: string;
  /** An existing pool (e.g. shared with the app). The store never ends a pool it did not create. */
  pool?: PgPoolLike;
  /** Schema holding the tables. Must already exist. Default `public`. */
  schema?: string;
  /** Prefix for the store's tables. Default `rag_`. */
  tablePrefix?: string;
  /**
   * Postgres text-search configuration for new collections (keyword + hybrid search). Default `simple`
   * (no stemming, language-neutral). Fixed per collection at creation; later values are ignored.
   */
  textSearchConfig?: string;
  /** RRF constant k for hybrid search. Default 60. */
  rrfK?: number;
  /** Candidates taken from each of the vector and keyword lists before fusion. Default max(4 × topK, 50), capped at 1000. */
  hybridCandidates?: number;
  /** Run `CREATE EXTENSION IF NOT EXISTS vector` in ensureCollection. Default true (needs the privilege). */
  createExtension?: boolean;
  /**
   * pgvector ≥ 0.8 HNSW iterative scan, so tenant/ACL filters don't starve the approximate index of
   * results. Default `relaxed_order` (results are re-sorted here). Ignored on older pgvector.
   */
  iterativeScan?: 'off' | 'strict_order' | 'relaxed_order';
}

export interface PgVectorStore extends VectorStore {
  /** Ends the pool if the store created it (from `connectionString`). */
  close(): Promise<void>;
}

interface CollectionInfo {
  table: string; // fully quoted "schema"."table"
  dimensions: number;
  modelId: string;
  textSearchConfig: string;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const PREFIX = /^[a-z_][a-z0-9_]{0,20}$/;
const TS_CONFIG = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_DIMENSIONS = 16000; // pgvector `vector` limit
const MAX_HNSW_DIMENSIONS = 2000; // pgvector HNSW limit for `vector`
const UPSERT_BATCH = 500; // 11 params/row → 5,500 params, well under Postgres' 65,535
const COLUMNS = 11;

const quote = (ident: string): string => `"${ident}"`;
const isParent = (chunk: DocumentChunk): boolean => chunk.metadata?.role === 'parent';

/** pgvector text format. `String()` of a float32 value is its shortest exact decimal, so this round-trips. */
function toVectorLiteral(v: Float32Array): string {
  const parts: string[] = new Array(v.length);
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i])) throw new Error('vector contains NaN or Infinity, which pgvector cannot store');
    parts[i] = String(v[i]);
  }
  return `[${parts.join(',')}]`;
}

const parseVector = (text: string): Float32Array => Float32Array.from(JSON.parse(text) as number[]);

function assertFilter(filter: RetrievalFilter | undefined, op: string): RetrievalFilter {
  if (!filter || typeof filter.tenantId !== 'string' || !filter.tenantId || !Array.isArray(filter.aclGroups)) {
    throw new Error(`${op} requires a RetrievalFilter with tenantId and aclGroups`);
  }
  return filter;
}

function assertNoNul(value: string, what: string): void {
  if (value.includes('\u0000')) throw new Error(`${what} contains a NUL character, which Postgres cannot store`);
}

/** The chunk without its text (stored in its own column), as jsonb. */
function chunkJson(chunk: DocumentChunk): string {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { text: _text, ...rest } = chunk;
  // jsonb rejects \u0000 too, so check the values (the serialised form escapes NUL).
  return JSON.stringify(rest, (key, value: unknown) => {
    assertNoNul(key, 'chunk metadata');
    if (typeof value === 'string') assertNoNul(value, 'chunk metadata');
    return value;
  });
}

/**
 * A full-text query matching chunks that contain ANY of the query's terms (like the core store's
 * keyword score), ranked by how many match and how often. `websearch_to_tsquery` would AND every
 * word, so a question such as "how many sick days do contractors get" would match nothing. Terms are
 * normalised by the collection's text-search config (stemming, stop words), then written as quoted
 * tsquery lexemes with quotes and backslashes doubled. `cfg` and `text` are parameter placeholders.
 */
const anyTermQuery = (cfg: string, text: string): string =>
  `(SELECT COALESCE(string_agg('''' || replace(replace(l, '\\', '\\\\'), '''', '''''') || '''', ' | '), '')::tsquery AS query
    FROM unnest(tsvector_to_array(to_tsvector(${cfg}::regconfig, ${text}))) l) q`;

interface ChunkRow {
  chunk_id: string;
  text: string;
  chunk: Omit<DocumentChunk, 'text'>;
  embedding?: string | null;
  score?: number | string;
}

const toChunk = (row: ChunkRow): DocumentChunk => ({ ...row.chunk, chunkId: row.chunk_id, text: row.text });

/**
 * Postgres + pgvector `VectorStore` (spec §10.1). One table per collection, keyed by
 * `(tenant_id, chunk_id)`. Every read that can return another principal's data filters by tenant
 * and ACL inside the SQL `WHERE`; all values are bound parameters. Hybrid search fuses a vector
 * list and a full-text list with reciprocal rank fusion in one SQL statement.
 */
export function createPgVectorStore(options: PgVectorStoreOptions): PgVectorStore {
  if (!options || typeof options !== 'object') throw new Error('createPgVectorStore: options are required');
  const { connectionString, pool: givenPool } = options;
  if (!!connectionString === !!givenPool) throw new Error('createPgVectorStore: give exactly one of connectionString or pool');
  if (connectionString !== undefined && typeof connectionString !== 'string') throw new Error('createPgVectorStore: connectionString must be a string');
  const schema = options.schema ?? 'public';
  if (!IDENT.test(schema)) throw new Error(`createPgVectorStore: invalid schema name "${schema}"`);
  const prefix = options.tablePrefix ?? 'rag_';
  if (!PREFIX.test(prefix)) throw new Error(`createPgVectorStore: tablePrefix must match ${PREFIX}`);
  const tsConfig = options.textSearchConfig ?? 'simple';
  if (!TS_CONFIG.test(tsConfig)) throw new Error(`createPgVectorStore: invalid textSearchConfig "${tsConfig}"`);
  const rrfK = options.rrfK ?? 60;
  if (!Number.isFinite(rrfK) || rrfK < 1) throw new Error('createPgVectorStore: rrfK must be a number >= 1');
  if (options.hybridCandidates !== undefined && !(Number.isInteger(options.hybridCandidates) && options.hybridCandidates >= 1)) {
    throw new Error('createPgVectorStore: hybridCandidates must be a positive integer');
  }
  const iterativeScan = options.iterativeScan ?? 'relaxed_order';
  if (!['off', 'strict_order', 'relaxed_order'].includes(iterativeScan)) {
    throw new Error('createPgVectorStore: iterativeScan must be off, strict_order or relaxed_order');
  }
  const createExtension = options.createExtension ?? true;

  let pool: PgPoolLike;
  if (givenPool) {
    pool = givenPool;
  } else {
    const created = new Pool({ connectionString });
    // An idle client losing its connection emits 'error' on the pool; unhandled, that kills the process.
    // pg already drops the broken client, and the next query gets a fresh one.
    created.on('error', () => undefined);
    pool = created as unknown as PgPoolLike;
  }
  const ownsPool = !givenPool;
  const registry = `${quote(schema)}.${quote(`${prefix}collections`)}`;
  const cache = new Map<string, CollectionInfo>();
  let iterativeSupported: Promise<boolean> | undefined;
  let closed = false;

  const open = (): void => {
    if (closed) throw new Error('pgvector store is closed');
  };

  async function inTransaction<T>(fn: (client: PgClientLike) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      client.release();
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
        client.release();
      } catch {
        client.release(true); // connection is unusable; tell the pool to discard it
      }
      throw err;
    }
  }

  const tableFor = (name: string): string => `${prefix}c_${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;

  async function collection(name: string): Promise<CollectionInfo> {
    open();
    const known = cache.get(name);
    if (known) return known;
    const { rows } = await pool.query(
      `SELECT table_name, dimensions, model_id, text_search_config FROM ${registry} WHERE name = $1`,
      [name],
    ).catch((err: { code?: string }) => {
      if (err?.code === '42P01') return { rows: [] }; // registry table not created yet
      throw err;
    });
    if (!rows.length) throw new Error(`collection "${name}" does not exist; call ensureCollection first`);
    const info = { table: `${quote(schema)}.${quote(rows[0].table_name)}`, dimensions: rows[0].dimensions, modelId: rows[0].model_id, textSearchConfig: rows[0].text_search_config };
    cache.set(name, info);
    return info;
  }

  function supportsIterativeScan(): Promise<boolean> {
    iterativeSupported ??= pool
      .query(`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)
      .then(({ rows }) => {
        const [major, minor] = String(rows[0]?.extversion ?? '0.0').split('.').map(Number);
        return major > 0 || minor >= 8;
      })
      .catch((err) => {
        iterativeSupported = undefined; // retry on the next search
        throw err;
      });
    return iterativeSupported;
  }

  /** Runs a search query, with the HNSW iterative scan enabled for this transaction when available. */
  async function runSearch(sql: string, values: unknown[]): Promise<ChunkRow[]> {
    if (iterativeScan === 'off' || !(await supportsIterativeScan())) return (await pool.query(sql, values)).rows;
    return inTransaction(async (client) => {
      await client.query(`SELECT set_config('hnsw.iterative_scan', $1, true)`, [iterativeScan]);
      return (await client.query(sql, values)).rows;
    });
  }

  const toScored = (rows: ChunkRow[], minScore: number | undefined, topK: number): ScoredChunk[] =>
    rows
      .map((row) => ({ chunk: toChunk(row), score: Number(row.score), vector: parseVector(row.embedding as string) }))
      .filter((s) => minScore === undefined || s.score >= minScore)
      .sort((a, b) => b.score - a.score || a.chunk.chunkId.localeCompare(b.chunk.chunkId))
      .slice(0, topK);

  return {
    capabilities: { hybrid: true, keyword: true, returnsVectors: true },

    async ensureCollection(def: CollectionDefinition, signal) {
      open();
      if (!def || typeof def.name !== 'string' || !def.name || def.name.length > 200) {
        throw new Error('ensureCollection: name must be a non-empty string of at most 200 characters');
      }
      if (!Number.isInteger(def.dimensions) || def.dimensions < 1 || def.dimensions > MAX_DIMENSIONS) {
        throw new Error(`ensureCollection: dimensions must be an integer in 1..${MAX_DIMENSIONS}`);
      }
      if (typeof def.modelId !== 'string' || !def.modelId) throw new Error('ensureCollection: modelId is required');
      signal?.throwIfAborted();

      const info = await inTransaction(async (client) => {
        // Serialise creation across app instances sharing this database.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rag-store-pgvector:${schema}.${prefix}`]);
        if (createExtension) await client.query('CREATE EXTENSION IF NOT EXISTS vector');
        await client.query(
          `CREATE TABLE IF NOT EXISTS ${registry} (
            name text PRIMARY KEY,
            table_name text NOT NULL UNIQUE,
            dimensions integer NOT NULL,
            model_id text NOT NULL,
            text_search_config text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now())`,
        );
        const { rows } = await client.query(
          `SELECT table_name, dimensions, model_id, text_search_config FROM ${registry} WHERE name = $1`,
          [def.name],
        );
        if (rows.length) {
          return { table: `${quote(schema)}.${quote(rows[0].table_name)}`, dimensions: rows[0].dimensions, modelId: rows[0].model_id, textSearchConfig: rows[0].text_search_config };
        }
        const tableName = tableFor(def.name);
        const table = `${quote(schema)}.${quote(tableName)}`;
        // Identifiers and the text-search config are validated above (they can't be bound parameters in DDL).
        await client.query(
          `CREATE TABLE ${table} (
            tenant_id text NOT NULL,
            chunk_id text NOT NULL,
            document_id text NOT NULL,
            acl_groups text[] NOT NULL,
            role text NOT NULL,
            content_hash text NOT NULL,
            model_id text NOT NULL,
            document_version double precision NOT NULL,
            text text NOT NULL,
            chunk jsonb NOT NULL,
            tsv tsvector GENERATED ALWAYS AS (to_tsvector('${tsConfig}'::regconfig, text)) STORED,
            embedding vector(${def.dimensions}),
            PRIMARY KEY (tenant_id, chunk_id))`,
        );
        await client.query(`CREATE INDEX ${quote(`${tableName}_doc`)} ON ${table} (tenant_id, document_id)`);
        await client.query(`CREATE INDEX ${quote(`${tableName}_hash`)} ON ${table} (model_id, content_hash)`);
        await client.query(`CREATE INDEX ${quote(`${tableName}_tsv`)} ON ${table} USING gin (tsv)`);
        if (def.dimensions <= MAX_HNSW_DIMENSIONS) {
          await client.query(`CREATE INDEX ${quote(`${tableName}_hnsw`)} ON ${table} USING hnsw (embedding vector_cosine_ops)`);
        }
        await client.query(
          `INSERT INTO ${registry} (name, table_name, dimensions, model_id, text_search_config) VALUES ($1, $2, $3, $4, $5)`,
          [def.name, tableName, def.dimensions, def.modelId, tsConfig],
        );
        return { table, dimensions: def.dimensions, modelId: def.modelId, textSearchConfig: tsConfig };
      });

      if (info.dimensions !== def.dimensions || info.modelId !== def.modelId) {
        throw new Error(
          `collection "${def.name}" exists with model ${info.modelId}/${info.dimensions}d; use a new collection for ${def.modelId}/${def.dimensions}d`,
        );
      }
      cache.set(def.name, info);
    },

    async upsert(name, records: ChunkRecord[], signal) {
      const c = await collection(name);
      // Last write wins for repeated keys, as in the in-memory store (Postgres rejects a key twice per INSERT).
      const byKey = new Map<string, unknown[]>();
      for (const r of records) {
        if (!r.tenantId) throw new Error('record without tenantId');
        if (!r.chunk?.chunkId) throw new Error('record without chunkId');
        if (typeof r.documentVersion !== 'number' || !Number.isFinite(r.documentVersion)) throw new Error('record documentVersion must be a finite number');
        const parent = isParent(r.chunk);
        if (!parent && r.vector.length !== c.dimensions) {
          throw new Error(`vector has ${r.vector.length} dimensions, collection expects ${c.dimensions}`);
        }
        assertNoNul(r.chunk.text, 'chunk text');
        const json = chunkJson(r.chunk);
        byKey.set(`${r.tenantId}\u0000${r.chunk.chunkId}`, [
          r.tenantId, r.chunk.chunkId, r.chunk.documentId, [...r.aclGroups], parent ? 'parent' : 'leaf', r.chunk.contentHash,
          r.modelId, r.documentVersion, r.chunk.text, json, parent ? null : toVectorLiteral(r.vector),
        ]);
      }
      const rows = [...byKey.values()];
      if (!rows.length) return;
      signal?.throwIfAborted();
      await inTransaction(async (client) => {
        for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
          signal?.throwIfAborted();
          const batch = rows.slice(i, i + UPSERT_BATCH);
          const tuples = batch.map((_, j) => {
            const p = (k: number): string => `$${j * COLUMNS + k}`;
            return `(${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}::text[], ${p(5)}, ${p(6)}, ${p(7)}, ${p(8)}, ${p(9)}, ${p(10)}::jsonb, ${p(11)}::vector)`;
          });
          await client.query(
            `INSERT INTO ${c.table} (tenant_id, chunk_id, document_id, acl_groups, role, content_hash, model_id, document_version, text, chunk, embedding)
             VALUES ${tuples.join(', ')}
             ON CONFLICT (tenant_id, chunk_id) DO UPDATE SET
               document_id = EXCLUDED.document_id, acl_groups = EXCLUDED.acl_groups, role = EXCLUDED.role,
               content_hash = EXCLUDED.content_hash, model_id = EXCLUDED.model_id, document_version = EXCLUDED.document_version,
               text = EXCLUDED.text, chunk = EXCLUDED.chunk, embedding = EXCLUDED.embedding`,
            batch.flat(),
          );
        }
      });
    },

    async delete(name, filter: RecordFilter, signal) {
      if (!filter?.tenantId) throw new Error('delete requires tenantId');
      const c = await collection(name);
      const values: unknown[] = [filter.tenantId];
      let where = 'tenant_id = $1';
      if (filter.documentId !== undefined) {
        values.push(filter.documentId);
        where += ` AND document_id = $${values.length}`;
      }
      if (filter.chunkIds) {
        if (!filter.chunkIds.length) return; // an empty id list matches nothing
        values.push(filter.chunkIds);
        where += ` AND chunk_id = ANY($${values.length}::text[])`;
      }
      signal?.throwIfAborted();
      await pool.query(`DELETE FROM ${c.table} WHERE ${where}`, values);
    },

    async findByContentHash(name, hashes, modelId, signal) {
      const c = await collection(name);
      const out = new Map<string, Float32Array>();
      if (!hashes.length) return out;
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT DISTINCT ON (content_hash) content_hash, embedding::text AS embedding FROM ${c.table}
         WHERE model_id = $1 AND content_hash = ANY($2::text[]) AND role <> 'parent' AND embedding IS NOT NULL
         ORDER BY content_hash`,
        [modelId, [...new Set(hashes)]],
      );
      for (const row of rows) out.set(row.content_hash, parseVector(row.embedding));
      return out;
    },

    async listDocument(name, filter, signal): Promise<ChunkRef[]> {
      if (!filter?.tenantId) throw new Error('listDocument requires tenantId');
      const c = await collection(name);
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT chunk_id, content_hash, model_id, document_version, acl_groups, chunk -> 'metadata' AS metadata FROM ${c.table}
         WHERE tenant_id = $1 AND document_id = $2 ORDER BY chunk_id`,
        [filter.tenantId, filter.documentId],
      );
      return rows.map((row) => ({
        chunkId: row.chunk_id,
        contentHash: row.content_hash,
        modelId: row.model_id,
        documentVersion: Number(row.document_version),
        aclGroups: row.acl_groups,
        ...(row.metadata ? { metadata: row.metadata } : {}),
      }));
    },

    async getByIds(name, filter, chunkIds, signal) {
      const f = assertFilter(filter, 'getByIds');
      const c = await collection(name);
      if (!chunkIds.length) return [];
      signal?.throwIfAborted();
      const { rows } = await pool.query(
        `SELECT chunk_id, text, chunk FROM ${c.table}
         WHERE tenant_id = $1 AND acl_groups && $2::text[] AND chunk_id = ANY($3::text[])`,
        [f.tenantId, [...f.aclGroups], [...new Set(chunkIds)]],
      );
      const byId = new Map(rows.map((row: ChunkRow) => [row.chunk_id, toChunk(row)]));
      return [...new Set(chunkIds)].flatMap((id) => (byId.has(id) ? [byId.get(id) as DocumentChunk] : []));
    },

    async search(name, request: SearchRequest, signal) {
      const f = assertFilter(request?.filter, 'search');
      if (!Number.isInteger(request.topK) || request.topK < 1) throw new Error('search: topK must be a positive integer');
      const c = await collection(name);
      const { mode, topK, minScore } = request;
      const acl = [...f.aclGroups];
      // Shared security predicate: tenant and at least one shared ACL group, inside the query.
      const visible = 'tenant_id = $1 AND acl_groups && $2::text[] AND role <> \'parent\'';
      const columns = 'chunk_id, text, chunk, embedding::text AS embedding';

      const vectorParam = (): string => {
        if (!request.vector) throw new Error(`search: mode "${mode}" requires request.vector`);
        if (request.vector.length !== c.dimensions) throw new Error(`search: vector has ${request.vector.length} dimensions, collection expects ${c.dimensions}`);
        return toVectorLiteral(request.vector);
      };

      let rows: ChunkRow[];
      if (mode === 'vector') {
        const vec = vectorParam();
        signal?.throwIfAborted();
        rows = await runSearch(
          `SELECT ${columns}, 1 - (embedding <=> $3::vector) AS score FROM ${c.table}
           WHERE ${visible} AND embedding IS NOT NULL
           ORDER BY embedding <=> $3::vector LIMIT $4`,
          [f.tenantId, acl, vec, topK],
        );
      } else if (mode === 'keyword') {
        if (typeof request.text !== 'string') throw new Error('search: mode "keyword" requires request.text');
        signal?.throwIfAborted();
        rows = (await pool.query(
          `SELECT ${columns}, ts_rank(tsv, q.query, 32) AS score
           FROM ${c.table}, ${anyTermQuery('$3', '$4')}
           WHERE ${visible} AND tsv @@ q.query
           ORDER BY score DESC, chunk_id LIMIT $5`,
          [f.tenantId, acl, c.textSearchConfig, request.text, topK],
        )).rows;
      } else if (mode === 'hybrid') {
        const vec = vectorParam();
        const candidates = options.hybridCandidates ?? Math.min(Math.max(topK * 4, 50), 1000);
        signal?.throwIfAborted();
        // Reciprocal rank fusion; the score is normalised so rank 1 in both lists = 1.0 (comparable with minScore).
        rows = await runSearch(
          `WITH v AS (
             SELECT chunk_id, row_number() OVER (ORDER BY d, chunk_id) AS r FROM (
               SELECT chunk_id, embedding <=> $3::vector AS d FROM ${c.table}
               WHERE ${visible} AND embedding IS NOT NULL
               ORDER BY d LIMIT $6) s),
           k AS (
             SELECT chunk_id, row_number() OVER (ORDER BY rank DESC, chunk_id) AS r FROM (
               SELECT chunk_id, ts_rank(tsv, q.query, 32) AS rank
               FROM ${c.table}, ${anyTermQuery('$4', '$5')}
               WHERE ${visible} AND tsv @@ q.query
               ORDER BY rank DESC LIMIT $6) s),
           f AS (
             SELECT chunk_id, SUM(1.0 / ($7::double precision + r)) AS rrf FROM (SELECT * FROM v UNION ALL SELECT * FROM k) u
             GROUP BY chunk_id)
           SELECT t.chunk_id, t.text, t.chunk, t.embedding::text AS embedding, f.rrf * ($7::double precision + 1) / 2 AS score
           FROM f JOIN ${c.table} t ON t.tenant_id = $1 AND t.chunk_id = f.chunk_id AND t.acl_groups && $2::text[]
           ORDER BY score DESC, t.chunk_id LIMIT $8`,
          [f.tenantId, acl, vec, c.textSearchConfig, request.text ?? '', candidates, rrfK, topK],
        );
      } else {
        throw new Error(`search: unknown mode "${String(mode)}"`);
      }
      return toScored(rows, minScore, topK);
    },

    async close() {
      if (closed) return;
      closed = true;
      if (ownsPool) await pool.end();
    },
  };
}

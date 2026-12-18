import type { ChunkRecord, DocumentChunk, SearchRequest } from '@promact/rag-core';
import { createPgVectorStore, PgClientLike, PgPoolLike } from './index';

jest.mock('pg', () => {
  const instances: Array<{ options: unknown; handlers: Record<string, (e: Error) => void>; ended: boolean }> = [];
  class Pool {
    options: unknown;
    handlers: Record<string, (e: Error) => void> = {};
    ended = false;
    constructor(options: unknown) {
      this.options = options;
      instances.push(this);
    }
    on(event: string, fn: (e: Error) => void) {
      this.handlers[event] = fn;
      return this;
    }
    async end() {
      this.ended = true;
    }
  }
  return { Pool, __instances: instances };
});

interface Call { sql: string; values?: unknown[]; via: 'pool' | 'client' }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Responder = (sql: string, values: unknown[] | undefined) => any[] | Error | undefined;

const REGISTRY_ROW = { table_name: 'rag_c_abc', dimensions: 3, model_id: 'm1', text_search_config: 'simple' };

/** A fake pg pool: records every statement and answers from `respond` (default: no rows). */
function fakePool(respond: Responder = () => undefined) {
  const calls: Call[] = [];
  const released: Array<Error | boolean | undefined> = [];
  const answer = async (sql: string, values: unknown[] | undefined, via: Call['via']) => {
    calls.push({ sql, values, via });
    const r = respond(sql, values);
    if (r instanceof Error) throw r;
    return { rows: r ?? [] };
  };
  let ended = false;
  const pool: PgPoolLike = {
    query: (sql, values) => answer(sql, values, 'pool'),
    connect: async (): Promise<PgClientLike> => ({
      query: (sql, values) => answer(sql, values, 'client'),
      release: (err) => released.push(err),
    }),
    end: async () => {
      ended = true;
    },
  };
  return { pool, calls, released, isEnded: () => ended };
}

/** Responds like a database where collection "kb" already exists (3 dims, model m1, pgvector 0.8.0). */
function existing(extra: Responder = () => undefined, extversion = '0.8.0'): Responder {
  return (sql, values) => {
    const r = extra(sql, values);
    if (r !== undefined) return r;
    if (sql.includes('FROM "public"."rag_collections"')) return [REGISTRY_ROW];
    if (sql.includes('pg_extension')) return [{ extversion }];
    return undefined;
  };
}

const chunk = (id: string, extra: Partial<DocumentChunk> = {}): DocumentChunk => ({
  chunkId: id, documentId: 'doc', ordinal: 0, text: `text ${id}`, tokenCount: 2, headingPath: ['H'], contentHash: `h-${id}`,
  metadata: { role: 'leaf' }, ...extra,
});
const record = (id: string, extra: Partial<ChunkRecord> = {}): ChunkRecord => ({
  chunk: chunk(id), vector: Float32Array.from([0.1, 0.2, 0.3]), modelId: 'm1', tenantId: 't1', aclGroups: ['g'], documentVersion: 1, ...extra,
});
const filter = { tenantId: 't1', aclGroups: ['g', 'all'] };
const searchRow = (id: string, score: number | string, extra: Partial<DocumentChunk> = {}) => ({
  chunk_id: id, text: `text ${id}`, chunk: { documentId: 'doc', ordinal: 0, tokenCount: 2, headingPath: [], contentHash: `h-${id}`, ...extra },
  embedding: '[1,0,0.5]', score,
});
const last = (calls: Call[], re: RegExp): Call => {
  const found = [...calls].reverse().find((c) => re.test(c.sql));
  if (!found) throw new Error(`no call matching ${re}`);
  return found;
};

describe('createPgVectorStore options', () => {
  const { pool } = fakePool();
  it.each([
    [undefined, /options are required/],
    [{}, /exactly one of connectionString or pool/],
    [{ connectionString: 'postgres://x', pool }, /exactly one/],
    [{ connectionString: 42 }, /connectionString must be a string/],
    [{ pool, schema: 'bad;drop' }, /invalid schema name/],
    [{ pool, tablePrefix: 'Bad-' }, /tablePrefix must match/],
    [{ pool, textSearchConfig: "english'); drop" }, /invalid textSearchConfig/],
    [{ pool, rrfK: 0 }, /rrfK must be a number >= 1/],
    [{ pool, hybridCandidates: 1.5 }, /hybridCandidates must be a positive integer/],
    [{ pool, iterativeScan: 'sideways' }, /iterativeScan must be/],
  ])('rejects %j eagerly', (opts, message) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => createPgVectorStore(opts as any)).toThrow(message);
  });

  it('creates and owns a pg pool from a connection string, handles idle-client errors, and ends it once on close', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { __instances } = jest.requireMock('pg');
    const store = createPgVectorStore({ connectionString: 'postgres://u@h/db' });
    const created = __instances[__instances.length - 1];
    expect(created.options).toEqual({ connectionString: 'postgres://u@h/db' });
    expect(() => created.handlers.error(new Error('idle client lost'))).not.toThrow();
    await store.close();
    await store.close();
    expect(created.ended).toBe(true);
    await expect(store.search('kb', { filter, topK: 1, mode: 'keyword', text: 'x' })).rejects.toThrow(/closed/);
  });

  it('never ends a pool it was given', async () => {
    const f = fakePool();
    await createPgVectorStore({ pool: f.pool }).close();
    expect(f.isEnded()).toBe(false);
  });
});

describe('ensureCollection', () => {
  it('validates the definition', async () => {
    const store = createPgVectorStore({ pool: fakePool().pool });
    await expect(store.ensureCollection({ name: '', dimensions: 3, modelId: 'm' })).rejects.toThrow(/name must be/);
    await expect(store.ensureCollection({ name: 'x'.repeat(201), dimensions: 3, modelId: 'm' })).rejects.toThrow(/name must be/);
    await expect(store.ensureCollection({ name: 'kb', dimensions: 0, modelId: 'm' })).rejects.toThrow(/dimensions must be/);
    await expect(store.ensureCollection({ name: 'kb', dimensions: 16001, modelId: 'm' })).rejects.toThrow(/dimensions must be/);
    await expect(store.ensureCollection({ name: 'kb', dimensions: 3, modelId: '' })).rejects.toThrow(/modelId is required/);
    const aborted = AbortSignal.abort();
    await expect(store.ensureCollection({ name: 'kb', dimensions: 3, modelId: 'm' }, aborted)).rejects.toThrow();
  });

  it('creates the extension, registry, table and indexes in one locked transaction', async () => {
    const f = fakePool();
    const store = createPgVectorStore({ pool: f.pool, schema: 'rag', tablePrefix: 'kb_', textSearchConfig: 'english' });
    await store.ensureCollection({ name: "kb'; DROP TABLE x; --", dimensions: 384, modelId: 'mini' });
    const sql = f.calls.map((c) => c.sql);
    expect(f.calls.every((c) => c.via === 'client')).toBe(true);
    expect(sql[0]).toBe('BEGIN');
    expect(sql[1]).toMatch(/pg_advisory_xact_lock/);
    expect(sql[2]).toBe('CREATE EXTENSION IF NOT EXISTS vector');
    expect(sql[3]).toMatch(/CREATE TABLE IF NOT EXISTS "rag"\."kb_collections"/);
    const create = sql.find((s) => /^CREATE TABLE "rag"\."kb_c_[0-9a-f]{16}"/.test(s)) as string;
    expect(create).toMatch(/PRIMARY KEY \(tenant_id, chunk_id\)/);
    expect(create).toMatch(/to_tsvector\('english'::regconfig, text\)/);
    expect(create).toMatch(/embedding vector\(384\)/);
    expect(sql.some((s) => /USING hnsw \(embedding vector_cosine_ops\)/.test(s))).toBe(true);
    expect(sql.some((s) => /USING gin \(tsv\)/.test(s))).toBe(true);
    // The collection name only ever travels as a bound parameter.
    expect(sql.some((s) => s.includes('DROP TABLE'))).toBe(false);
    const insert = last(f.calls, /^INSERT INTO "rag"\."kb_collections"/);
    expect(insert.values).toEqual(["kb'; DROP TABLE x; --", expect.stringMatching(/^kb_c_[0-9a-f]{16}$/), 384, 'mini', 'english']);
    expect(sql[sql.length - 1]).toBe('COMMIT');
    expect(f.released).toEqual([undefined]);
  });

  it('skips the HNSW index above 2000 dimensions and CREATE EXTENSION when disabled', async () => {
    const f = fakePool();
    const store = createPgVectorStore({ pool: f.pool, createExtension: false });
    await store.ensureCollection({ name: 'big', dimensions: 3072, modelId: 'large' });
    expect(f.calls.some((c) => /hnsw/.test(c.sql))).toBe(false);
    expect(f.calls.some((c) => /CREATE EXTENSION/.test(c.sql))).toBe(false);
  });

  it('accepts a matching existing collection and refuses a different model or size', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await store.ensureCollection({ name: 'kb', dimensions: 3, modelId: 'm1' });
    expect(f.calls.some((c) => /^CREATE TABLE "public"/.test(c.sql))).toBe(false);
    await expect(store.ensureCollection({ name: 'kb', dimensions: 4, modelId: 'm1' })).rejects.toThrow(/exists with model m1\/3d/);
    await expect(store.ensureCollection({ name: 'kb', dimensions: 3, modelId: 'm2' })).rejects.toThrow(/use a new collection for m2\/3d/);
  });

  it('rolls back and releases the client when a statement fails', async () => {
    const f = fakePool((sql) => (sql.startsWith('CREATE EXTENSION') ? new Error('permission denied to create extension') : undefined));
    const store = createPgVectorStore({ pool: f.pool });
    await expect(store.ensureCollection({ name: 'kb', dimensions: 3, modelId: 'm' })).rejects.toThrow(/permission denied/);
    expect(f.calls[f.calls.length - 1].sql).toBe('ROLLBACK');
    expect(f.released).toEqual([undefined]);
  });

  it('discards the connection if ROLLBACK itself fails', async () => {
    const f = fakePool((sql) => (sql.startsWith('CREATE EXTENSION') || sql === 'ROLLBACK' ? new Error('connection lost') : undefined));
    const store = createPgVectorStore({ pool: f.pool });
    await expect(store.ensureCollection({ name: 'kb', dimensions: 3, modelId: 'm' })).rejects.toThrow(/connection lost/);
    expect(f.released).toEqual([true]);
  });
});

describe('collection lookup', () => {
  it('reads the registry once and caches it', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await store.delete('kb', { tenantId: 't1' });
    await store.delete('kb', { tenantId: 't1' });
    expect(f.calls.filter((c) => c.sql.includes('rag_collections')).length).toBe(1);
    expect(last(f.calls, /rag_collections/).values).toEqual(['kb']);
  });

  it('reports a missing collection, including before the registry table exists', async () => {
    const noTable = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    const store = createPgVectorStore({ pool: fakePool(() => noTable).pool });
    await expect(store.delete('kb', { tenantId: 't' })).rejects.toThrow(/collection "kb" does not exist; call ensureCollection first/);
    const empty = createPgVectorStore({ pool: fakePool().pool });
    await expect(empty.delete('kb', { tenantId: 't' })).rejects.toThrow(/does not exist/);
  });

  it('surfaces other registry errors', async () => {
    const store = createPgVectorStore({ pool: fakePool(() => new Error('boom')).pool });
    await expect(store.delete('kb', { tenantId: 't' })).rejects.toThrow('boom');
  });
});

describe('upsert', () => {
  it('writes records in a transaction, keyed by (tenant_id, chunk_id), with bound parameters only', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    const evil = record('c1', { chunk: chunk('c1', { text: "Robert'); DROP TABLE students;--" }) });
    const parent = record('p1', { chunk: chunk('p1', { metadata: { role: 'parent' } }), vector: new Float32Array(0) });
    await store.upsert('kb', [evil, parent]);
    const insert = last(f.calls, /^INSERT INTO "public"\."rag_c_abc"/);
    expect(insert.via).toBe('client');
    expect(insert.sql).toMatch(/ON CONFLICT \(tenant_id, chunk_id\) DO UPDATE/);
    expect(insert.sql).not.toContain('DROP TABLE');
    expect(insert.values).toHaveLength(22);
    expect(insert.values?.slice(0, 11)).toEqual([
      't1', 'c1', 'doc', ['g'], 'leaf', 'h-c1', 'm1', 1, "Robert'); DROP TABLE students;--",
      expect.any(String), `[${[0.1, 0.2, 0.3].map((x) => String(Math.fround(x))).join(',')}]`,
    ]);
    expect(JSON.parse(insert.values?.[9] as string)).not.toHaveProperty('text');
    expect(insert.values?.slice(11)).toEqual(['t1', 'p1', 'doc', ['g'], 'parent', 'h-p1', 'm1', 1, 'text p1', expect.any(String), null]);
    expect(f.calls.map((c) => c.sql).slice(-1)).toEqual(['COMMIT']);
  });

  it('round-trips float32 values exactly through the pgvector text format', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    const v = Float32Array.from([Math.PI, -1e-30, 123456.789]);
    await store.upsert('kb', [record('c1', { vector: v })]);
    const literal = last(f.calls, /^INSERT/).values?.[10] as string;
    expect(Float32Array.from(JSON.parse(literal))).toEqual(v);
  });

  it('keeps the last of repeated keys (Postgres rejects a key twice in one INSERT) but not across tenants', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await store.upsert('kb', [record('c1', { documentVersion: 1 }), record('c1', { documentVersion: 2 }), record('c1', { tenantId: 't2' })]);
    const values = last(f.calls, /^INSERT/).values as unknown[];
    expect(values).toHaveLength(22);
    expect(values[0]).toBe('t1');
    expect(values[7]).toBe(2);
    expect(values[11]).toBe('t2');
  });

  it('splits large writes into batches inside one transaction', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await store.upsert('kb', Array.from({ length: 1001 }, (_, i) => record(`c${i}`)));
    const inserts = f.calls.filter((c) => c.sql.startsWith('INSERT'));
    expect(inserts.map((c) => (c.values as unknown[]).length)).toEqual([5500, 5500, 11]);
    expect(inserts[0].sql).toContain('$5500::vector');
    expect(f.calls.filter((c) => c.sql === 'BEGIN')).toHaveLength(1);
  });

  it('does nothing for an empty list', async () => {
    const f = fakePool(existing());
    await createPgVectorStore({ pool: f.pool }).upsert('kb', []);
    expect(f.calls.some((c) => /INSERT|BEGIN/.test(c.sql))).toBe(false);
  });

  it.each([
    [record('c1', { tenantId: '' }), /record without tenantId/],
    [record('c1', { chunk: chunk('') }), /record without chunkId/],
    [record('c1', { documentVersion: NaN }), /documentVersion must be a finite number/],
    [record('c1', { vector: Float32Array.from([1, 2]) }), /vector has 2 dimensions, collection expects 3/],
    [record('c1', { vector: Float32Array.from([1, NaN, 2]) }), /NaN or Infinity/],
    [record('c1', { chunk: chunk('c1', { text: 'a\u0000b' }) }), /chunk text contains a NUL/],
    [record('c1', { chunk: chunk('c1', { headingPath: ['a\u0000'] }) }), /chunk metadata contains a NUL/],
    [record('c1', { chunk: chunk('c1', { metadata: { role: 'leaf', ['k\u0000']: 'v' } }) }), /chunk metadata contains a NUL/],
  ])('rejects an invalid record before writing (%#)', async (bad, message) => {
    const f = fakePool(existing());
    await expect(createPgVectorStore({ pool: f.pool }).upsert('kb', [bad])).rejects.toThrow(message);
    expect(f.calls.some((c) => c.sql.startsWith('INSERT'))).toBe(false);
  });

  it('stops between batches when aborted, rolling back', async () => {
    const controller = new AbortController();
    const f = fakePool(existing((sql) => {
      if (sql.startsWith('INSERT')) controller.abort();
      return undefined;
    }));
    const store = createPgVectorStore({ pool: f.pool });
    await expect(store.upsert('kb', Array.from({ length: 600 }, (_, i) => record(`c${i}`)), controller.signal)).rejects.toThrow();
    expect(f.calls.filter((c) => c.sql.startsWith('INSERT'))).toHaveLength(1);
    expect(f.calls[f.calls.length - 1].sql).toBe('ROLLBACK');
  });
});

describe('delete', () => {
  it('always scopes by tenant and narrows by document and chunk ids', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await store.delete('kb', { tenantId: 't1', documentId: 'd', chunkIds: ['a', 'b'] });
    expect(last(f.calls, /^DELETE/)).toMatchObject({
      sql: 'DELETE FROM "public"."rag_c_abc" WHERE tenant_id = $1 AND document_id = $2 AND chunk_id = ANY($3::text[])',
      values: ['t1', 'd', ['a', 'b']],
    });
    await store.delete('kb', { tenantId: 't1', chunkIds: ['a'] });
    expect(last(f.calls, /^DELETE/)).toMatchObject({ sql: expect.stringMatching(/WHERE tenant_id = \$1 AND chunk_id = ANY\(\$2::text\[\]\)$/), values: ['t1', ['a']] });
  });

  it('requires a tenant and treats an empty id list as matching nothing', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    await expect(store.delete('kb', { tenantId: '' })).rejects.toThrow(/requires tenantId/);
    await store.delete('kb', { tenantId: 't1', chunkIds: [] });
    expect(f.calls.some((c) => c.sql.startsWith('DELETE'))).toBe(false);
  });
});

describe('findByContentHash and listDocument', () => {
  it('returns stored vectors for leaves of the same model', async () => {
    const f = fakePool(existing((sql) => (sql.includes('DISTINCT ON') ? [{ content_hash: 'h1', embedding: '[0.5,0.25,1]' }] : undefined)));
    const store = createPgVectorStore({ pool: f.pool });
    const found = await store.findByContentHash('kb', ['h1', 'h1', 'h2'], 'm1');
    expect([...found]).toEqual([['h1', Float32Array.from([0.5, 0.25, 1])]]);
    const call = last(f.calls, /DISTINCT ON/);
    expect(call.sql).toMatch(/model_id = \$1 AND content_hash = ANY\(\$2::text\[\]\) AND role <> 'parent'/);
    expect(call.values).toEqual(['m1', ['h1', 'h2']]);
    expect((await store.findByContentHash('kb', [], 'm1')).size).toBe(0);
  });

  it('lists one document of one tenant', async () => {
    const rows = [
      { chunk_id: 'a', content_hash: 'ha', model_id: 'm1', document_version: '3', acl_groups: ['g'], metadata: { role: 'leaf' } },
      { chunk_id: 'b', content_hash: 'hb', model_id: 'm1', document_version: 3, acl_groups: ['g'], metadata: null },
    ];
    const f = fakePool(existing((sql) => (sql.includes('document_version, acl_groups') ? rows : undefined)));
    const store = createPgVectorStore({ pool: f.pool });
    expect(await store.listDocument('kb', { tenantId: 't1', documentId: 'd' })).toEqual([
      { chunkId: 'a', contentHash: 'ha', modelId: 'm1', documentVersion: 3, aclGroups: ['g'], metadata: { role: 'leaf' } },
      { chunkId: 'b', contentHash: 'hb', modelId: 'm1', documentVersion: 3, aclGroups: ['g'] },
    ]);
    const call = last(f.calls, /document_version, acl_groups/);
    expect(call.sql).toMatch(/WHERE tenant_id = \$1 AND document_id = \$2/);
    expect(call.values).toEqual(['t1', 'd']);
    await expect(store.listDocument('kb', { tenantId: '', documentId: 'd' })).rejects.toThrow(/requires tenantId/);
  });
});

describe('getByIds', () => {
  it('filters by tenant and ACL in SQL and keeps the requested order', async () => {
    const f = fakePool(existing((sql) => (sql.includes('chunk_id = ANY($3') ? [searchRow('b', 0), searchRow('a', 0)] : undefined)));
    const store = createPgVectorStore({ pool: f.pool });
    const got = await store.getByIds('kb', filter, ['a', 'missing', 'b', 'a']);
    expect(got.map((c) => [c.chunkId, c.text])).toEqual([['a', 'text a'], ['b', 'text b']]);
    const call = last(f.calls, /chunk_id = ANY\(\$3/);
    expect(call.sql).toMatch(/WHERE tenant_id = \$1 AND acl_groups && \$2::text\[\] AND chunk_id = ANY/);
    expect(call.values).toEqual(['t1', ['g', 'all'], ['a', 'missing', 'b']]);
    expect(await store.getByIds('kb', filter, [])).toEqual([]);
  });

  it('refuses a missing or malformed filter', async () => {
    const store = createPgVectorStore({ pool: fakePool(existing()).pool });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(store.getByIds('kb', undefined as any, ['a'])).rejects.toThrow(/requires a RetrievalFilter/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(store.getByIds('kb', { tenantId: 't1' } as any, ['a'])).rejects.toThrow(/requires a RetrievalFilter/);
  });
});

describe('search', () => {
  const vector = Float32Array.from([1, 0, 0]);
  const base: SearchRequest = { filter, vector, text: 'sick days', topK: 2, mode: 'vector' };

  it.each(['vector', 'keyword', 'hybrid'] as const)('%s mode puts the tenant/ACL filter inside the SQL WHERE', async (mode) => {
    const f = fakePool(existing());
    await createPgVectorStore({ pool: f.pool }).search('kb', { ...base, mode });
    const call = last(f.calls, /FROM "public"\."rag_c_abc"/);
    const wheres = call.sql.match(/WHERE tenant_id = \$1 AND acl_groups && \$2::text\[\] AND role <> 'parent'/g) ?? [];
    expect(wheres.length).toBe(mode === 'hybrid' ? 2 : 1);
    expect(call.values?.slice(0, 2)).toEqual(['t1', ['g', 'all']]);
    expect(call.sql).not.toContain('sick days');
  });

  it('vector mode orders by cosine distance and maps rows to scored chunks', async () => {
    const f = fakePool(existing((sql) => (sql.includes('1 - (embedding <=>') ? [searchRow('b', 0.5), searchRow('a', 0.9, { headingPath: ['H'] })] : undefined)));
    const res = await createPgVectorStore({ pool: f.pool }).search('kb', { ...base, minScore: 0.6 });
    expect(res).toEqual([{ chunk: { chunkId: 'a', text: 'text a', documentId: 'doc', ordinal: 0, tokenCount: 2, headingPath: ['H'], contentHash: 'h-a' }, score: 0.9, vector: Float32Array.from([1, 0, 0.5]) }]);
    const call = last(f.calls, /1 - \(embedding <=>/);
    expect(call.sql).toMatch(/ORDER BY embedding <=> \$3::vector LIMIT \$4/);
    expect(call.values).toEqual(['t1', ['g', 'all'], '[1,0,0]', 2]);
  });

  it('enables the HNSW iterative scan per transaction on pgvector >= 0.8 and checks the version once', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool, iterativeScan: 'strict_order' });
    await store.search('kb', base);
    await store.search('kb', { ...base, mode: 'hybrid' });
    const sets = f.calls.filter((c) => c.sql.includes("set_config('hnsw.iterative_scan'"));
    expect(sets.map((c) => [c.via, c.values])).toEqual([['client', ['strict_order']], ['client', ['strict_order']]]);
    expect(f.calls.filter((c) => c.sql.includes('pg_extension'))).toHaveLength(1);
    expect(last(f.calls, /1 - \(embedding <=>/).via).toBe('client');
  });

  it.each([['0.7.4', undefined], ['1.0.0', 'relaxed_order']])('pgvector %s → iterative scan %s', async (extversion, expected) => {
    const f = fakePool(existing(() => undefined, extversion));
    await createPgVectorStore({ pool: f.pool }).search('kb', base);
    expect(f.calls.find((c) => c.sql.includes('set_config'))?.values?.[0]).toBe(expected);
  });

  it('treats a missing vector extension as old and skips iterative scan when turned off', async () => {
    const f = fakePool(existing((sql) => (sql.includes('pg_extension') ? [] : undefined)));
    await createPgVectorStore({ pool: f.pool }).search('kb', base);
    expect(f.calls.some((c) => c.sql.includes('set_config'))).toBe(false);
    const off = fakePool(existing());
    await createPgVectorStore({ pool: off.pool, iterativeScan: 'off' }).search('kb', base);
    expect(off.calls.some((c) => c.sql.includes('pg_extension'))).toBe(false);
  });

  it('retries the version check after it fails', async () => {
    let fail = true;
    const f = fakePool(existing((sql) => {
      if (sql.includes('pg_extension') && fail) {
        fail = false;
        return new Error('transient');
      }
      return undefined;
    }));
    const store = createPgVectorStore({ pool: f.pool });
    await expect(store.search('kb', base)).rejects.toThrow('transient');
    await store.search('kb', base);
    expect(f.calls.filter((c) => c.sql.includes('pg_extension'))).toHaveLength(2);
  });

  it('keyword mode matches any normalised query term, using the collection text-search config', async () => {
    const f = fakePool(existing((sql) => (sql.includes('ts_rank(') ? [searchRow('a', 0.4)] : undefined)));
    const res = await createPgVectorStore({ pool: f.pool, textSearchConfig: 'english' }).search('kb', { ...base, mode: 'keyword', vector: undefined });
    expect(res.map((r) => [r.chunk.chunkId, r.score])).toEqual([['a', 0.4]]);
    const call = last(f.calls, /ts_rank\(/);
    expect(call.sql).toMatch(/tsvector_to_array\(to_tsvector\(\$3::regconfig, \$4\)\)/);
    expect(call.sql).toContain("string_agg('''' || replace(replace(l, '\\', '\\\\'), '''', '''''') || '''', ' | ')");
    expect(call.sql).toMatch(/tsv @@ q\.query/);
    expect(call.values).toEqual(['t1', ['g', 'all'], 'simple', 'sick days', 2]); // the collection's config wins over the option
    expect(call.via).toBe('pool');
  });

  it('hybrid mode fuses both lists with RRF in SQL and normalises the score', async () => {
    const f = fakePool(existing((sql) => (sql.startsWith('WITH v AS') ? [searchRow('a', '1'), searchRow('b', 0.5)] : undefined)));
    const store = createPgVectorStore({ pool: f.pool, rrfK: 10 });
    const res = await store.search('kb', { ...base, mode: 'hybrid', topK: 5, minScore: 0.5 });
    expect(res.map((r) => [r.chunk.chunkId, r.score])).toEqual([['a', 1], ['b', 0.5]]);
    const call = last(f.calls, /^WITH v AS/);
    expect(call.sql).toMatch(/SUM\(1\.0 \/ \(\$7::double precision \+ r\)\)/);
    expect(call.sql).toMatch(/f\.rrf \* \(\$7::double precision \+ 1\) \/ 2 AS score/);
    expect(call.sql).toMatch(/JOIN "public"\."rag_c_abc" t ON t\.tenant_id = \$1 AND t\.chunk_id = f\.chunk_id AND t\.acl_groups && \$2::text\[\]/);
    expect(call.values).toEqual(['t1', ['g', 'all'], '[1,0,0]', 'simple', 'sick days', 50, 10, 5]);
    await createPgVectorStore({ pool: f.pool, hybridCandidates: 7 }).search('kb', { ...base, mode: 'hybrid', text: undefined, topK: 300 });
    expect(last(f.calls, /^WITH v AS/).values?.slice(4, 6)).toEqual(['', 7]);
    await store.search('kb', { ...base, mode: 'hybrid', topK: 300 });
    expect(last(f.calls, /^WITH v AS/).values?.[5]).toBe(1000);
  });

  it('breaks score ties by chunk id and applies topK after sorting', async () => {
    const f = fakePool(existing((sql) => (sql.includes('1 - (embedding <=>') ? [searchRow('c', 0.5), searchRow('b', 0.5), searchRow('a', 0.7)] : undefined)));
    const res = await createPgVectorStore({ pool: f.pool }).search('kb', base);
    expect(res.map((r) => r.chunk.chunkId)).toEqual(['a', 'b']);
  });

  it.each([
    [{ ...base, filter: undefined }, /requires a RetrievalFilter/],
    [{ ...base, filter: { tenantId: '', aclGroups: [] } }, /requires a RetrievalFilter/],
    [{ ...base, topK: 0 }, /topK must be a positive integer/],
    [{ ...base, vector: undefined }, /mode "vector" requires request.vector/],
    [{ ...base, mode: 'hybrid', vector: undefined }, /mode "hybrid" requires request.vector/],
    [{ ...base, vector: Float32Array.from([1, 0]) }, /vector has 2 dimensions/],
    [{ ...base, mode: 'keyword', text: undefined }, /mode "keyword" requires request.text/],
    [{ ...base, mode: 'graph' }, /unknown mode "graph"/],
  ])('rejects an invalid request (%#) without querying chunks', async (req, message) => {
    const f = fakePool(existing());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(createPgVectorStore({ pool: f.pool }).search('kb', req as any)).rejects.toThrow(message);
    expect(f.calls.some((c) => c.sql.includes('rag_c_abc'))).toBe(false);
  });

  it('honours an aborted signal before querying', async () => {
    const f = fakePool(existing());
    const store = createPgVectorStore({ pool: f.pool });
    const aborted = AbortSignal.abort();
    for (const mode of ['vector', 'keyword', 'hybrid'] as const) {
      await expect(store.search('kb', { ...base, mode }, aborted)).rejects.toThrow();
    }
    await expect(store.delete('kb', { tenantId: 't1' }, aborted)).rejects.toThrow();
    await expect(store.findByContentHash('kb', ['h'], 'm1', aborted)).rejects.toThrow();
    await expect(store.listDocument('kb', { tenantId: 't1', documentId: 'd' }, aborted)).rejects.toThrow();
    await expect(store.getByIds('kb', filter, ['a'], aborted)).rejects.toThrow();
    await expect(store.upsert('kb', [record('c1')], aborted)).rejects.toThrow();
    expect(f.calls.some((c) => c.sql.includes('rag_c_abc'))).toBe(false);
  });
});

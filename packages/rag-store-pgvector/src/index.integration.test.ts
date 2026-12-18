/**
 * Integration tests against a real Postgres with the `vector` extension. Skipped unless RAG_PG_URL
 * is set, e.g. `RAG_PG_URL=postgres://postgres:postgres@localhost:5432/postgres npx jest rag-store-pgvector`.
 * Each run works in its own schema and drops it afterwards.
 */
import { randomBytes } from 'crypto';
import { Pool } from 'pg';
import { ChunkRecord, createRag, DocumentChunk, DocumentSource, EmbeddingModel, markdownExtractor } from '@promact/rag-core';
import { createPgVectorStore, PgPoolLike, PgVectorStore } from './index';

const url = process.env.RAG_PG_URL;
const describePg = url ? describe : describe.skip;

const DIMS = 16;
/** Deterministic bag-of-words hashing embedder (no network). */
const fakeEmbeddings: EmbeddingModel = {
  modelId: 'fake-1', dimensions: DIMS,
  async embed(texts) {
    return texts.map((t) => {
      const v = new Float32Array(DIMS);
      for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 0;
        for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        v[h % DIMS] += 1;
      }
      return v;
    });
  },
};

const chunk = (id: string, text: string, over: Partial<DocumentChunk> = {}): DocumentChunk => ({
  chunkId: id, documentId: 'doc', ordinal: 0, text, tokenCount: 5, headingPath: ['H'], contentHash: `h-${text}`,
  metadata: { role: 'leaf' }, ...over,
});
const vec = (...xs: number[]): Float32Array => Float32Array.from({ length: DIMS }, (_, i) => xs[i] ?? 0);
const rec = (c: DocumentChunk, vector: Float32Array, over: Partial<ChunkRecord> = {}): ChunkRecord => ({
  chunk: c, vector, modelId: 'fake-1', tenantId: 'acme', aclGroups: ['hr'], documentVersion: 1, ...over,
});

describePg('createPgVectorStore against Postgres (RAG_PG_URL)', () => {
  let pool: Pool;
  let schema: string;
  let store: PgVectorStore;
  const filter = { tenantId: 'acme', aclGroups: ['hr'] };

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    schema = `rag_it_${randomBytes(4).toString('hex')}`;
    await pool.query(`CREATE SCHEMA ${schema}`);
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  });
  beforeEach(async () => {
    store = createPgVectorStore({ pool: pool as unknown as PgPoolLike, schema });
  });

  const fresh = async (name: string) => {
    await store.ensureCollection({ name, dimensions: DIMS, modelId: 'fake-1' });
    return name;
  };

  it('creates a collection once and refuses a different model, also from a second store instance', async () => {
    const kb = await fresh('kb-create');
    await store.ensureCollection({ name: kb, dimensions: DIMS, modelId: 'fake-1' });
    const other = createPgVectorStore({ pool: pool as unknown as PgPoolLike, schema });
    await expect(other.ensureCollection({ name: kb, dimensions: DIMS + 1, modelId: 'fake-1' })).rejects.toThrow(/exists with model/);
    await other.upsert(kb, [rec(chunk('a', 'alpha'), vec(1))]); // sees the collection via the registry
    expect(await store.getByIds(kb, filter, ['a'])).toHaveLength(1);
  });

  it('round-trips chunks, vectors and parents; parents are fetchable but never ranked', async () => {
    const kb = await fresh('kb-roundtrip');
    const v = Float32Array.from({ length: DIMS }, (_, i) => Math.PI / (i + 1) - 0.5);
    const leaf = chunk('leaf', 'leaf text', { parentChunkId: 'parent', pageStart: 2, pageEnd: 3, metadata: { role: 'leaf', contentType: 'text/markdown' } });
    const parent = chunk('parent', 'parent text', { metadata: { role: 'parent' } });
    await store.upsert(kb, [rec(leaf, v), rec(parent, new Float32Array(0))]);

    const hits = await store.search(kb, { filter, vector: v, topK: 10, mode: 'vector' });
    expect(hits.map((h) => h.chunk.chunkId)).toEqual(['leaf']);
    expect(hits[0].chunk).toEqual(leaf);
    expect(hits[0].vector).toEqual(v);
    expect(hits[0].score).toBeCloseTo(1, 5);
    expect((await store.getByIds(kb, filter, ['parent', 'leaf'])).map((c) => c.chunkId)).toEqual(['parent', 'leaf']);
    expect((await store.findByContentHash(kb, [leaf.contentHash, parent.contentHash], 'fake-1')).get(leaf.contentHash)).toEqual(v);
    expect((await store.findByContentHash(kb, [leaf.contentHash], 'other-model')).size).toBe(0);
    expect(await store.listDocument(kb, { tenantId: 'acme', documentId: 'doc' })).toEqual([
      { chunkId: 'leaf', contentHash: leaf.contentHash, modelId: 'fake-1', documentVersion: 1, aclGroups: ['hr'], metadata: leaf.metadata },
      { chunkId: 'parent', contentHash: parent.contentHash, modelId: 'fake-1', documentVersion: 1, aclGroups: ['hr'], metadata: parent.metadata },
    ]);
  });

  it('keyword and hybrid search rank real matches, and hybrid scores are normalised to <= 1', async () => {
    const kb = await fresh('kb-hybrid');
    const texts = ['contractors get five sick days', 'employees get ten vacation days', 'the cafeteria opens at noon'];
    const vectors = await fakeEmbeddings.embed(texts);
    await store.upsert(kb, texts.map((t, i) => rec(chunk(`c${i}`, t), vectors[i])));
    // Any-term matching: a natural-language question still finds chunks (websearch_to_tsquery would AND every word).
    const kw = await store.search(kb, { filter, text: 'How many sick days do contractors get?', topK: 5, mode: 'keyword' });
    expect(kw.map((h) => h.chunk.chunkId)).toEqual(['c0', 'c1']);
    expect(kw[0].score).toBeGreaterThan(kw[1].score);
    expect(await store.search(kb, { filter, text: '', topK: 5, mode: 'keyword' })).toEqual([]);
    const [q] = await fakeEmbeddings.embed(['how many sick days do contractors get']);
    const hy = await store.search(kb, { filter, vector: q, text: 'how many sick days do contractors get', topK: 3, mode: 'hybrid' });
    expect(hy[0].chunk.chunkId).toBe('c0');
    expect(hy[0].score).toBeCloseTo(1, 10);
    expect(hy.every((h) => h.score <= 1 && h.score > 0)).toBe(true);
    const strict = await store.search(kb, { filter, vector: q, text: 'sick', topK: 3, mode: 'hybrid', minScore: 0.99 });
    expect(strict.map((h) => h.chunk.chunkId)).toEqual(['c0']);
  });

  it('keeps tenants apart even with the same documentId, chunk ids and wording', async () => {
    const kb = await fresh('kb-tenants');
    const same = chunk('same-id', 'salary band secret');
    await store.upsert(kb, [rec(same, vec(1)), rec({ ...same, text: 'salary band secret globex' }, vec(1), { tenantId: 'globex' })]);
    for (const mode of ['vector', 'keyword', 'hybrid'] as const) {
      const hits = await store.search(kb, { filter, vector: vec(1), text: 'salary globex', topK: 10, mode });
      expect(hits.map((h) => h.chunk.text)).toEqual(['salary band secret']);
    }
    expect((await store.getByIds(kb, { tenantId: 'globex', aclGroups: ['hr'] }, ['same-id']))[0].text).toContain('globex');
    await store.delete(kb, { tenantId: 'globex', documentId: 'doc' });
    expect(await store.getByIds(kb, filter, ['same-id'])).toHaveLength(1);
    expect(await store.getByIds(kb, { tenantId: 'globex', aclGroups: ['hr'] }, ['same-id'])).toEqual([]);
  });

  it('trims by ACL group in every read path; no groups means nothing', async () => {
    const kb = await fresh('kb-acl');
    await store.upsert(kb, [rec(chunk('pay', 'payroll details'), vec(1)), rec(chunk('wiki', 'payroll how-to'), vec(1), { aclGroups: ['all'] })]);
    const all = { tenantId: 'acme', aclGroups: ['all'] };
    for (const mode of ['vector', 'keyword', 'hybrid'] as const) {
      expect((await store.search(kb, { filter: all, vector: vec(1), text: 'payroll', topK: 10, mode })).map((h) => h.chunk.chunkId)).toEqual(['wiki']);
      expect(await store.search(kb, { filter: { tenantId: 'acme', aclGroups: [] }, vector: vec(1), text: 'payroll', topK: 10, mode })).toEqual([]);
    }
    expect((await store.getByIds(kb, all, ['pay', 'wiki'])).map((c) => c.chunkId)).toEqual(['wiki']);
  });

  it('treats hostile text, ids and collection names as data', async () => {
    const kb = await fresh(`kb"; DROP TABLE x; --`);
    const evil = `'); DROP SCHEMA ${'public'} CASCADE; --`;
    await store.upsert(kb, [rec(chunk(evil, evil, { headingPath: [evil] }), vec(1), { tenantId: evil, aclGroups: [evil] })]);
    for (const text of [`${evil} OR "drop" -x`, `it's a\\b 'q' & | ! <-> :* \\'`]) {
      const hits = await store.search(kb, { filter: { tenantId: evil, aclGroups: [evil] }, text, vector: vec(1), topK: 5, mode: 'hybrid' });
      expect(hits[0].chunk.chunkId).toBe(evil);
      await store.search(kb, { filter: { tenantId: evil, aclGroups: [evil] }, text, topK: 5, mode: 'keyword' });
    }
  });

  it('upserts replace by (tenant, chunk) and delete narrows by chunk ids', async () => {
    const kb = await fresh('kb-upsert');
    await store.upsert(kb, [rec(chunk('a', 'one'), vec(1)), rec(chunk('b', 'two'), vec(0, 1))]);
    await store.upsert(kb, [rec(chunk('a', 'one v2'), vec(1), { documentVersion: 2 })]);
    expect((await store.listDocument(kb, { tenantId: 'acme', documentId: 'doc' })).map((r) => [r.chunkId, r.documentVersion])).toEqual([['a', 2], ['b', 1]]);
    await store.delete(kb, { tenantId: 'acme', documentId: 'doc', chunkIds: ['b'] });
    expect((await store.listDocument(kb, { tenantId: 'acme', documentId: 'doc' })).map((r) => r.chunkId)).toEqual(['a']);
  });

  it('backs the full ingestion + retrieval pipeline, incremental re-ingest included', async () => {
    const rag = createRag({
      collection: 'kb-e2e', chunking: { targetTokens: 40, maxTokens: 80, overlapTokens: 0 }, extractors: [markdownExtractor()],
      embeddings: fakeEmbeddings, vectorStore: store,
    });
    const src = (text: string, over: Partial<DocumentSource> = {}): DocumentSource => ({
      documentId: 'hr-001', content: Buffer.from(text), contentType: 'text/markdown', documentVersion: 1, tenantId: 'acme', aclGroups: ['hr'], ...over,
    });
    const doc = '# Leave\n\nContractors get five sick days per year.\n\n## Vacation\n\nEmployees get twenty vacation days.\n';
    expect((await rag.ingest(src(doc))).outcome).toBe('indexed');
    expect((await rag.ingest(src(doc))).outcome).toBe('unchanged');
    await rag.ingest(src('# Leave\n\nGlobex secret.\n', { tenantId: 'globex' }));
    for (const mode of ['vector', 'keyword', 'hybrid'] as const) {
      const ctx = await rag.getContext({ text: 'How many sick days do contractors get?', filter, mode }, { maxTokens: 1000 });
      expect(ctx.text).toContain('five sick days');
      expect(ctx.text).not.toContain('Globex');
    }
    await rag.deleteDocument('hr-001', 'acme');
    expect((await rag.getContext({ text: 'sick days', filter }, { maxTokens: 1000 })).chunksIncluded).toBe(0);
  });
});

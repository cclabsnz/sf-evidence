import { jest } from '@jest/globals';
import { MemoryObjectStore } from '@cclabsnz/sf-core/storage/testing';
import { parseS3Uri } from '@cclabsnz/sf-core/storage';
import type { ObjectStore, S3Endpoint } from '@cclabsnz/sf-core/storage';
import { S3Sink } from '../../../src/sinks/s3.js';
import { LocalSink } from '../../../src/sinks/local.js';
import { buildBatch, manifestHash } from '../../../src/chain/manifestBuilder.js';
import { GENESIS_PREV } from '../../../src/types/manifest.js';
import { sha256Hex } from '../../../src/chain/hash.js';
import { RECORD_0, RECORD_1, ORG_ID, SPEC_VECTORS } from '../../../src/testing/specVectors.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalisedRecord } from '../../../src/types/record.js';
import type { Manifest } from '../../../src/types/manifest.js';
import type { PutOutcome } from '../../../src/types/sink.js';

const records = [RECORD_0, RECORD_1] as unknown as NormalisedRecord[];

const R2: S3Endpoint = { endpoint: 'https://acct123.r2.cloudflarestorage.com', region: 'auto', custom: true };
const AWS: S3Endpoint = { endpoint: 'https://s3.ap-southeast-2.amazonaws.com', region: 'ap-southeast-2', custom: false };

function batch(seq: number, prev: string) {
  return buildBatch({
    orgId: ORG_ID,
    runId: '01K3QF8H2N0000000000000000',
    createdAt: '2026-08-15T09:00:12.482Z',
    collectedAt: `2026-08-15T09:0${seq}:12.482Z`,
    prevManifestHash: prev,
    seq,
    outcomes: [
      {
        source: 'audit-trail',
        status: 'complete',
        window: { from: '2026-02-16T00:00:00.000Z', to: '2026-08-15T09:00:00.000Z' },
        achieved: [{ from: '2026-02-16T00:00:00.000Z', to: '2026-08-15T09:00:00.000Z' }],
        records,
      },
    ],
    degradations: [],
  });
}

const manifestKey = `evidence/org_id=${ORG_ID}/_chain/00000001.manifest.json`;

describe('S3Sink', () => {
  let store: MemoryObjectStore;
  let sink: S3Sink;

  beforeEach(() => {
    store = new MemoryObjectStore({ pageSize: 2 });
    sink = new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, store);
  });

  it('declares itself canonical and readable, not queryable, with no anchors', () => {
    expect(sink.id).toBe('s3');
    expect(sink.capabilities.canonical).toBe(true);
    expect(sink.capabilities.readable).toBe(true);
    expect(sink.capabilities.queryable).toBe(false);
    expect(sink.capabilities.anchors).toEqual([]);
  });

  it('init succeeds when the bucket exists', async () => {
    await expect(sink.init()).resolves.toBeUndefined();
  });

  describe('a missing bucket', () => {
    it('init refuses and says how to create it on R2, creating nothing', async () => {
      const missing = new MemoryObjectStore({ bucketExists: false });
      await expect(new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, missing).init()).rejects.toThrow(
        /does not exist.*npx wrangler r2 bucket create bucket/is,
      );
      expect(missing.objects.size).toBe(0);
    });

    it('init refuses and says how to create it on AWS, creating nothing', async () => {
      const missing = new MemoryObjectStore({ bucketExists: false });
      await expect(new S3Sink(parseS3Uri('s3://bucket/evidence'), AWS, missing).init()).rejects.toThrow(
        /aws s3 mb s3:\/\/bucket/,
      );
      expect(missing.objects.size).toBe(0);
    });

      it('does not mistake a lookalike host for R2', async () => {
      const missing = new MemoryObjectStore({ bucketExists: false });
      const ep: S3Endpoint = { endpoint: 'https://x.r2.cloudflarestorage.com.example.com', region: 'auto', custom: true };
      await expect(new S3Sink(parseS3Uri('s3://bucket'), ep, missing).init()).rejects.toThrow(/aws s3 mb s3:\/\/bucket/);
    });

    it('checkReadable refuses the same way', async () => {
      const missing = new MemoryObjectStore({ bucketExists: false });
      await expect(new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, missing).checkReadable()).rejects.toThrow(
        /does not exist.*npx wrangler r2 bucket create bucket/is,
      );
      expect(missing.objects.size).toBe(0);
    });
  });

  it('treats a missing prefix as fine: S3 has no directories', async () => {
    await expect(sink.checkReadable()).resolves.toBeUndefined();
  });

  it('head returns null for an org with no chain yet', async () => {
    await expect(sink.head(ORG_ID)).resolves.toBeNull();
  });

  it('writes record files, the manifest and head under the prefix, and reports the sequence', async () => {
    await sink.init();
    const out = await sink.putBatch(batch(1, GENESIS_PREV));

    expect(out.written).toBe(true);
    expect(out.manifestSeq).toBe(1);
    expect(out.manifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const keys = [...store.objects.keys()];
    expect(keys).toContain(manifestKey);
    expect(keys).toContain(`evidence/org_id=${ORG_ID}/_chain/head.json`);
    expect(keys.some((k) => k.endsWith('.ndjson') && k.startsWith('evidence/org_id='))).toBe(true);

    await expect(sink.head(ORG_ID)).resolves.toEqual({
      seq: 1,
      manifest_hash: out.manifestHash,
      updated_at: expect.any(String),
    });
  });

  it('writes the record file at the Hive path with the exact spec bytes', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    const rel =
      'org_id=00D5j000000AbCdEAK/source=audit-trail/year=2026/month=08/part-20260815T090112Z-01K3QF8H.ndjson';
    const content = store.objects.get(`evidence/${rel}`)!;
    expect(content.length).toBe(SPEC_VECTORS.fileBytes);
    expect(sha256Hex(content)).toBe(SPEC_VECTORS.fileSha256);
    await expect(sink.readFile(rel)).resolves.toEqual(content);
  });

  it('readFile throws ENOENT for a missing object, which the verifier reads as deletion', async () => {
    await expect(sink.readFile('org_id=x/missing.ndjson')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('round-trips a manifest, byte-identical to what LocalSink writes', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    const m = await sink.readManifest(ORG_ID, 1);
    expect(m?.seq).toBe(1);
    expect(m?.prev_manifest_hash).toBe(GENESIS_PREV);

    const root = await mkdtemp(join(tmpdir(), 'sf-evidence-'));
    try {
      await new LocalSink(root).putBatch(batch(1, GENESIS_PREV));
      const local = await readFile(join(root, `org_id=${ORG_ID}`, '_chain', '00000001.manifest.json'));
      expect(store.objects.get(manifestKey)).toEqual(local);
      expect(local.toString('utf8')).toBe(JSON.stringify(m, null, 2) + '\n');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists manifest sequences in ascending order across pages', async () => {
    const first = await sink.putBatch(batch(1, GENESIS_PREV));
    const second = await sink.putBatch(batch(2, first.manifestHash));
    await sink.putBatch(batch(3, second.manifestHash));
    // pageSize 2 with head.json alongside forces more than one page.
    await expect(sink.listManifests(ORG_ID)).resolves.toEqual([1, 2, 3]);
  });

  it('refuses to overwrite an existing manifest sequence', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    await expect(sink.putBatch(batch(1, `sha256:${'1'.repeat(64)}`))).rejects.toThrow(/already exists/i);
  });

  it('lets exactly one of two concurrent putBatch calls for the same seq win, and leaves head consistent with the manifest', async () => {
    const otherPrev = `sha256:${'1'.repeat(64)}`;
    const results = await Promise.allSettled([
      sink.putBatch(batch(1, GENESIS_PREV)),
      sink.putBatch(batch(1, otherPrev)),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<PutOutcome> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as Error).message).toMatch(/already exists/i);

    const winnerHash = fulfilled[0]!.value.manifestHash;
    const head = await sink.head(ORG_ID);
    expect(head?.manifest_hash).toBe(winnerHash);
    const onStore = await sink.readManifest(ORG_ID, 1);
    expect(manifestHash(onStore as Manifest)).toBe(winnerHash);
  });

  it('resolves a retry after a committed-but-timed-out manifest PUT (identical bytes already there)', async () => {
    const b = batch(1, GENESIS_PREV);
    store.objects.set(manifestKey, Buffer.from(JSON.stringify(b.manifest, null, 2) + '\n', 'utf8'));
    const out = await sink.putBatch(b);
    expect(out.written).toBe(true);
    await expect(sink.head(ORG_ID)).resolves.toMatchObject({ seq: 1, manifest_hash: out.manifestHash });
  });

  it('refuses when the sequence already holds different bytes', async () => {
    store.objects.set(manifestKey, Buffer.from('{"someone":"else"}\n'));
    await expect(sink.putBatch(batch(1, GENESIS_PREV))).rejects.toThrow(/already exists/i);
    await expect(sink.head(ORG_ID)).resolves.toBeNull();
  });

  it('leaves orphan records but no manifest and no head when the manifest write fails (invariant S1)', async () => {
    store.failNextPut = (key) => (key.endsWith('.manifest.json') ? new Error('simulated interruption') : undefined);
    await expect(sink.putBatch(batch(1, GENESIS_PREV))).rejects.toThrow(/simulated interruption/);
    store.failNextPut = undefined;

    await expect(sink.listManifests(ORG_ID)).resolves.toEqual([]);
    await expect(sink.head(ORG_ID)).resolves.toBeNull();
    const orphans = await sink.listOrphans(ORG_ID);
    expect(orphans).toHaveLength(1);
    expect(orphans[0]!.relPath).toMatch(/\.ndjson$/);
  });

  it('says so when the manifest was refused but cannot be read back', async () => {
    const flaky = new MemoryObjectStore();
    flaky.putIfAbsent = async () => false;
    const s = new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, flaky);
    await expect(s.putBatch(batch(1, GENESIS_PREV))).rejects.toThrow(/could not be read back.*Re-run collect/);
  });

  it('propagates a conflict error on the manifest PUT as a write failure', async () => {
    store.failNextPut = (key) =>
      key.endsWith('.manifest.json')
        ? Object.assign(new Error('ConditionalRequestConflict'), { name: 'ConditionalRequestConflict', status: 409 })
        : undefined;
    await expect(sink.putBatch(batch(1, GENESIS_PREV))).rejects.toThrow(/ConditionalRequestConflict/);
    await expect(sink.head(ORG_ID)).resolves.toBeNull();
  });

  it('reports an unreferenced record file as an orphan, across pages', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    const dir = `evidence/org_id=${ORG_ID}/source=audit-trail/year=2026/month=08`;
    store.objects.set(`${dir}/part-20260901T000000Z-ZZZZZZZZ.ndjson`, Buffer.from('orphan\n'));
    store.objects.set(`${dir}/part-20260902T000000Z-YYYYYYYY.ndjson`, Buffer.from('orphan2\n'));

    const orphans = await sink.listOrphans(ORG_ID);
    expect(orphans.map((o) => o.relPath)).toEqual([
      `org_id=${ORG_ID}/source=audit-trail/year=2026/month=08/part-20260901T000000Z-ZZZZZZZZ.ndjson`,
      `org_id=${ORG_ID}/source=audit-trail/year=2026/month=08/part-20260902T000000Z-YYYYYYYY.ndjson`,
    ]);
    expect(orphans[0]!.bytes).toBe(7);
  });

  it('skips underscore-prefixed directories at any depth below the org', async () => {
    store.objects.set(`evidence/org_id=${ORG_ID}/source=a/_tmp/x.ndjson`, Buffer.from('x'));
    store.objects.set(`evidence/org_id=${ORG_ID}/_state/y.ndjson`, Buffer.from('y'));
    await expect(sink.listOrphans(ORG_ID)).resolves.toEqual([]);
  });

  it('reports no orphans when every file is referenced', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    await expect(sink.listOrphans(ORG_ID)).resolves.toEqual([]);
  });

  it('does not report a state file as an orphan', async () => {
    await sink.putBatch(batch(1, GENESIS_PREV));
    await sink.writeState(ORG_ID, 'coverage.ndjson', '{}');
    await expect(sink.listOrphans(ORG_ID)).resolves.toEqual([]);
  });

  it('describes its destination without disclosing a credential', () => {
    const prev = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = 'SUPERSECRETVALUE';
    try {
      const d = sink.describe();
      expect(d.id).toBe('s3');
      expect(d.location).toBe('s3://bucket/evidence');
      expect(d.endpoint).toBe(R2.endpoint);
      expect(d.credentialSource).toBe('AWS SDK default chain');
      expect(JSON.stringify(d)).not.toContain('SUPERSECRETVALUE');
    } finally {
      if (prev === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prev;
    }
  });

  it('returns null for a state file that does not exist', async () => {
    await expect(sink.readState(ORG_ID, 'coverage.json')).resolves.toBeNull();
  });

  it('writes a state file under the org _state directory and reads it back', async () => {
    await sink.writeState(ORG_ID, 'coverage.json', '{"version":1}');
    await expect(sink.readState(ORG_ID, 'coverage.json')).resolves.toBe('{"version":1}');
    expect(store.objects.get(`evidence/org_id=${ORG_ID}/_state/coverage.json`)?.toString('utf8')).toBe('{"version":1}');
  });

  it.each(['../escape.json', 'a/b.json', '', '.hidden', '..'])('refuses the state name %j', async (name) => {
    await expect(sink.writeState(ORG_ID, name, '{}')).rejects.toThrow(/state file name/i);
    await expect(sink.readState(ORG_ID, name)).rejects.toThrow(/state file name/i);
  });

  it('queryRoot returns null', () => {
    expect(sink.queryRoot()).toBeNull();
  });

  it('listOrgs lists org partitions only, across pages', async () => {
    for (const k of [
      'evidence/org_id=00D5j000000AbCdEAK/a',
      'evidence/org_id=00D5j000000ZzZzEAK/a',
      'evidence/org_id=bad/a',
      'evidence/_tmp/a',
      'evidence/archive.json',
      'other/org_id=00D5j000000QqQqEAK/a',
    ]) {
      store.objects.set(k, Buffer.from('x'));
    }
    await expect(sink.listOrgs()).resolves.toEqual(['00D5j000000AbCdEAK', '00D5j000000ZzZzEAK']);
  });

  it('listOrgs on an empty bucket returns []', async () => {
    await expect(sink.listOrgs()).resolves.toEqual([]);
  });

  it.each([
    ['s3://bucket', ''],
    ['s3://bucket/', ''],
    ['s3://bucket/p', 'p/'],
    ['s3://bucket/p/', 'p/'],
    ['s3://bucket//p', 'p/'],
  ])('builds clean keys for %s', async (uri, expectedPrefix) => {
    const s = new MemoryObjectStore();
    const sk = new S3Sink(parseS3Uri(uri), R2, s);
    await sk.putBatch(batch(1, GENESIS_PREV));
    await sk.writeState(ORG_ID, 'coverage.json', '{}');
    const keys = [...s.objects.keys()];
    expect(keys.length).toBeGreaterThan(3);
    for (const k of keys) {
      expect(k).not.toContain('//');
      expect(k.startsWith('/')).toBe(false);
      expect(k.startsWith(`${expectedPrefix}org_id=`)).toBe(true);
    }
  });

  it('also cleans a hand-built prefix with stray slashes', async () => {
    const s = new MemoryObjectStore();
    await new S3Sink({ bucket: 'bucket', prefix: '/a//b/' }, R2, s).writeState(ORG_ID, 'x.json', '{}');
    expect([...s.objects.keys()]).toEqual([`a/b/org_id=${ORG_ID}/_state/x.json`]);
  });

  it('uses application/x-ndjson for .ndjson and application/json otherwise', async () => {
    const types = new Map<string, string>();
    const inner = new MemoryObjectStore();
    const spy: ObjectStore = {
      get: (k) => inner.get(k),
      list: (a) => inner.list(a),
      put: (k, b, ct) => (types.set(k, ct), inner.put(k, b, ct)),
      putIfAbsent: (k, b, ct) => (types.set(k, ct), inner.putIfAbsent(k, b, ct)),
    };
    await new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, spy).putBatch(batch(1, GENESIS_PREV));
    for (const [k, ct] of types) {
      expect(ct).toBe(k.endsWith('.ndjson') ? 'application/x-ndjson' : 'application/json');
    }
    expect([...types.values()]).toContain('application/x-ndjson');
    expect([...types.values()]).toContain('application/json');
  });

  it('retries a factory that rejected once', async () => {
    const inner = new MemoryObjectStore();
    const factory = jest.fn<() => Promise<ObjectStore>>().mockRejectedValueOnce(new Error('no creds')).mockResolvedValue(inner);
    const s = new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, factory);
    await expect(s.init()).rejects.toThrow(/no creds/);
    await expect(s.init()).resolves.toBeUndefined();
    await s.head(ORG_ID);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('creates a factory store once across many calls, even concurrent ones', async () => {
    const inner = new MemoryObjectStore();
    const factory = jest.fn(async () => inner);
    const s = new S3Sink(parseS3Uri('s3://bucket/evidence'), R2, factory);
    expect(factory).not.toHaveBeenCalled();
    await Promise.all([s.init(), s.head(ORG_ID), s.listOrgs()]);
    await s.putBatch(batch(1, GENESIS_PREV));
    await s.listManifests(ORG_ID);
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

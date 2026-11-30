// collect → verify → status over the s3 sink, end to end, against sf-core's in-memory object
// store. No SDK is loaded and no network is touched: S3Sink is built directly with the store.
import type { ObjectStore } from '@cclabsnz/sf-core/storage';
import { MemoryObjectStore } from '@cclabsnz/sf-core/storage/testing';
import type { SoqlClient } from '@cclabsnz/sf-core';
import { ArchiveReader } from '../../../src/archive/reader.js';
import { verifyChain } from '../../../src/chain/verifier.js';
import { runCollect } from '../../../src/pipeline/runCollect.js';
import { S3Sink } from '../../../src/sinks/s3.js';
import { ORG_ID } from '../../../src/testing/specVectors.js';

const R2 = { endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', custom: true };
const PREFIX = 'evidence';

const ROW = {
  Id: '0Ym5j00000XyZ01CAA',
  Action: 'PermSetAssign',
  Section: 'Manage Users',
  Display: 'change',
  CreatedDate: '2026-08-14T02:11:09.000+0000',
  CreatedById: '0055j00000AaBbCcAAG',
  DelegateUser: 'support.admin@example.govt.nz',
  CreatedByContext: null,
  CreatedByIssuer: null,
  CreatedBy: { Name: 'Jo Taylor', Username: 'jo.taylor@example.govt.nz' },
};

/** The org lookups answer with one Organization row; every collector query returns ROW. */
function fakeSoql(): SoqlClient {
  return {
    query: async () => ({
      totalSize: 1,
      done: true,
      records: [{ Id: ORG_ID, Name: 'Acme', OrganizationType: 'Developer Edition', IsSandbox: false, InstanceName: 'NA1' }],
    }),
    queryAll: (async () => [ROW]) as SoqlClient['queryAll'],
  } as SoqlClient;
}

const run = (sink: S3Sink, now: string) =>
  runCollect({ orgId: ORG_ID, sources: ['audit-trail'], sinks: [sink], soql: fakeSoql(), now: new Date(now) });

describe('s3 sink end to end', () => {
  it('two collects, then a deep verify, status, orphans and orgs all agree', async () => {
    // A small page size so every list the sink makes has to follow continuation tokens.
    const store = new MemoryObjectStore({ pageSize: 3 });
    const sink = new S3Sink({ bucket: 'b', prefix: PREFIX }, R2, store);
    await sink.init();

    await run(sink, '2026-08-15T09:00:00.000Z');
    const afterFirst = await sink.listManifests(ORG_ID);
    expect(afterFirst.length).toBeGreaterThan(1);

    const second = await run(sink, '2026-08-16T09:00:00.000Z');
    const afterSecond = await sink.listManifests(ORG_ID);
    expect(afterSecond).toHaveLength(afterFirst.length + 1);
    expect(second.manifest.seq).toBe(afterSecond.at(-1));

    const v = await verifyChain(sink, ORG_ID, { anchor: 'none', deep: true });
    expect(v.breaks).toEqual([]);
    expect(v.chain).toMatchObject({ valid: true, state: 'verified' });
    expect(v.manifestsChecked).toBe(afterSecond.length);
    expect(v.recordsChecked).toBeGreaterThan(0);

    const summaries = await new ArchiveReader(sink).summarise(ORG_ID);
    const audit = summaries.find((s) => s.source === 'audit-trail');
    expect(audit?.recordCount).toBe(1);

    expect(await sink.listOrphans(ORG_ID)).toEqual([]);
    expect(await sink.listOrgs()).toEqual([ORG_ID]);

    const keys = [...store.objects.keys()];
    for (const k of keys) expect(k.startsWith(`${PREFIX}/`)).toBe(true);
    for (const k of [
      `${PREFIX}/archive.json`,
      `${PREFIX}/org_id=${ORG_ID}/org.json`,
      `${PREFIX}/org_id=${ORG_ID}/_state/coverage.json`,
      `${PREFIX}/org_id=${ORG_ID}/_chain/head.json`,
    ]) {
      expect(keys).toContain(k);
    }
  });

  it('a read-only store still verifies and reports status; every write attempt is refused', async () => {
    const store = new MemoryObjectStore({ pageSize: 3 });
    await run(new S3Sink({ bucket: 'b', prefix: PREFIX }, R2, store), '2026-08-15T09:00:00.000Z');
    // Without the cache, summarise has to fold the chain and then tries to persist the result,
    // which is the write a read-only credential must refuse without breaking status.
    store.objects.delete(`${PREFIX}/org_id=${ORG_ID}/_state/coverage.json`);

    const attempted: string[] = [];
    const denied = (key: string): never => {
      attempted.push(key);
      throw Object.assign(new Error(`Access denied to bucket "b"`), { name: 'StorageAccessDeniedError' });
    };
    const readOnly: ObjectStore = {
      get: (k) => store.get(k),
      list: (a) => store.list(a),
      put: async (k) => denied(k),
      putIfAbsent: async (k) => denied(k),
    };
    const sink = new S3Sink({ bucket: 'b', prefix: PREFIX }, R2, readOnly);
    await sink.init();
    await sink.checkReadable();

    const v = await verifyChain(sink, ORG_ID, { anchor: 'none', deep: true });
    expect(v.breaks).toEqual([]);
    expect(v.chain.state).toBe('verified');

    const summaries = await new ArchiveReader(sink).summarise(ORG_ID);
    expect(summaries.find((s) => s.source === 'audit-trail')?.recordCount).toBe(1);
    // The only write attempted was the coverage cache, and its refusal was swallowed.
    expect(attempted).toEqual([`${PREFIX}/org_id=${ORG_ID}/_state/coverage.json`]);
  });

  it('a failed run names the bucket, not the disk, and the s3 verify command', async () => {
    const store = new MemoryObjectStore();
    store.failNextPut = (key) => (key.endsWith('.manifest.json') ? new Error('boom') : undefined);
    const sink = new S3Sink({ bucket: 'b', prefix: PREFIX }, R2, store);
    const err = await run(sink, '2026-08-15T09:00:00.000Z').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/^No canonical sink completed this run\. Objects may already be in the bucket/);
    expect(msg).not.toMatch(/on disk/);
    expect(msg).toContain(`sf evidence verify --org-id ${ORG_ID} --sink s3 --archive s3://b/${PREFIX}`);
  });
});

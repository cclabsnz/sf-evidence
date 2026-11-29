import { BucketMissingError, s3Host } from '@cclabsnz/sf-core/storage';
import type { ObjectStore, S3Endpoint, S3Location } from '@cclabsnz/sf-core/storage';
import { manifestHash } from '../chain/manifestBuilder.js';
import { manifestPath, headPath, orgPrefix, parseOrgDir, stateFilePath, CHAIN_DIR } from './layout.js';
import { MANIFEST_FILE_RE, buildHead, seqClaimedError, serializeManifest } from './artifacts.js';
import type { ChainHead, Manifest } from '../types/manifest.js';
import type {
  OrphanFile,
  PreparedBatch,
  PutOutcome,
  Sink,
  SinkCapabilities,
  SinkDescription,
  SinkId,
} from '../types/sink.js';

/**
 * Object-store sink for AWS S3 and S3-compatible services (R2, MinIO). The archive lives under
 * `s3://<bucket>/<prefix>/`, laid out exactly as `LocalSink` lays it out on disk.
 *
 * The write ordering is LocalSink's (SPEC.md §7.3): record files, then the manifest, then head,
 * so an interruption leaves orphan records and never a manifest naming a missing file. The
 * manifest is published with a create-only PUT, which is what stops two runs both claiming one
 * sequence number. Head is a plain overwrite, as it is on disk.
 *
 * The sink owns the key layout; `ObjectStore` only moves bytes. It never imports an SDK: the
 * store comes from sf-core, so this module stays testable against an in-memory store.
 */
export class S3Sink implements Sink {
  public readonly id: SinkId = 's3';

  public readonly capabilities: SinkCapabilities = {
    canonical: true,
    readable: true,
    queryable: false,
    supportsObjectLock: false,
    anchors: [],
  };

  private readonly keyPrefix: string;
  private readonly factory: (() => Promise<ObjectStore>) | undefined;
  private store: Promise<ObjectStore> | undefined;

  /** A factory is awaited once, on first use, so resolveSink can stay synchronous. */
  public constructor(
    private readonly location: S3Location,
    private readonly endpoint: S3Endpoint,
    store: ObjectStore | (() => Promise<ObjectStore>),
    /** What describe() reports as the credential's origin; never a key value. */
    private readonly credentialSource: () => string = () => 'AWS SDK default chain',
  ) {
    // Empty segments dropped, so a hand-built prefix with stray slashes can never put `//` or a
    // leading `/` in a key.
    this.keyPrefix = location.prefix.split('/').filter((s) => s !== '').join('/');
    if (typeof store === 'function') this.factory = store;
    else this.store = Promise.resolve(store);
  }

  public describe(): SinkDescription {
    return {
      id: this.id,
      location: this.keyPrefix === '' ? `s3://${this.location.bucket}` : `s3://${this.location.bucket}/${this.keyPrefix}`,
      note: 'S3-compatible object storage',
      endpoint: this.endpoint.endpoint,
      ...this.contactedHost(),
      credentialSource: this.credentialSource(),
      anchors: this.capabilities.anchors,
    };
  }

  /**
   * The host the client connects to (sf-core `s3Host`): `<bucket>.s3.<region>.amazonaws.com` for
   * AWS, the endpoint's own host for a custom, path-style endpoint. Omitted rather than thrown
   * when the endpoint cannot be parsed, because describe() feeds explain, doctor and collect.
   */
  private contactedHost(): { host?: string } {
    try {
      return { host: s3Host(this.location.bucket, this.endpoint) };
    } catch {
      return {};
    }
  }

  /** Not on local disk, so not exposed to DuckDB in place. */
  public queryRoot(): null {
    return null;
  }

  public async listOrgs(): Promise<string[]> {
    const root = this.keyPrefix === '' ? '' : `${this.keyPrefix}/`;
    const orgs: string[] = [];
    let token: string | undefined;
    const store = await this.objects();
    do {
      const page = await store.list({ prefix: root, delimiter: '/', ...(token ? { token } : {}) });
      for (const p of page.prefixes) {
        const id = parseOrgDir(p.slice(root.length).replace(/\/$/, ''));
        if (id !== null) orgs.push(id);
      }
      token = page.next;
    } while (token !== undefined);
    return orgs.sort();
  }

  public async init(): Promise<void> {
    await this.assertBucket();
  }

  /** Same check as `init`: S3 has no read-only probe that is cheaper than one list call. */
  public async checkReadable(): Promise<void> {
    await this.assertBucket();
  }

  /**
   * One list call. A missing bucket is the only failure that means "create it yourself" (C5); a
   * missing prefix is fine, because S3 has no directories and the first write brings it into
   * being. Access-denied and everything else propagate unchanged.
   */
  private async assertBucket(): Promise<void> {
    const store = await this.objects();
    try {
      await store.list({ prefix: this.key(''), maxKeys: 1 });
    } catch (err) {
      if (err instanceof BucketMissingError) {
        const b = this.location.bucket;
        const create = this.isR2()
          ? `npx wrangler r2 bucket create ${b}`
          : `aws s3 mb s3://${b}`;
        // C5: we verify and instruct; we never provision.
        throw new Error(`Bucket does not exist: ${b}\nCreate it yourself and re-run:  ${create}`);
      }
      throw err;
    }
  }

  /** By parsed hostname, so `x.r2.cloudflarestorage.com.example.com` is not mistaken for R2. */
  private isR2(): boolean {
    try {
      return new URL(this.endpoint.endpoint).hostname.endsWith('.r2.cloudflarestorage.com');
    } catch {
      return false;
    }
  }

  public async head(orgId: string): Promise<ChainHead | null> {
    return this.readJson<ChainHead>(headPath(orgId));
  }

  public async readManifest(orgId: string, seq: number): Promise<Manifest | null> {
    return this.readJson<Manifest>(manifestPath(orgId, seq));
  }

  public async listManifests(orgId: string): Promise<number[]> {
    const dir = `${orgPrefix(orgId)}/${CHAIN_DIR}/`;
    const seqs: number[] = [];
    for (const { key } of await this.listAll(this.key(dir))) {
      const name = key.slice(this.key(dir).length);
      if (MANIFEST_FILE_RE.test(name)) seqs.push(Number.parseInt(name.slice(0, 8), 10));
    }
    return seqs.sort((a, b) => a - b);
  }

  /** Throws an `ENOENT` error for a missing object, as LocalSink does; the verifier relies on it. */
  public async readFile(relPath: string): Promise<Buffer> {
    const bytes = await (await this.objects()).get(this.key(relPath));
    if (bytes === null) {
      throw Object.assign(new Error(`ENOENT: no such object: ${relPath}`), { code: 'ENOENT' });
    }
    return bytes;
  }

  public async listOrphans(orgId: string): Promise<OrphanFile[]> {
    const referenced = new Set<string>();
    for (const seq of await this.listManifests(orgId)) {
      const m = await this.readManifest(orgId, seq);
      for (const source of m?.sources ?? []) {
        for (const f of source.files) referenced.add(f.path);
      }
    }

    const base = this.key(`${orgPrefix(orgId)}/`);
    const orphans: OrphanFile[] = [];
    for (const { key, size } of await this.listAll(base)) {
      const relPath = key.slice(this.key('').length);
      // `_chain` and `_state` are underscore-prefixed, so this skip is trivial (as in LocalSink).
      if (relPath.split('/').slice(1, -1).some((seg) => seg.startsWith('_'))) continue;
      if (!relPath.endsWith('.ndjson') || referenced.has(relPath)) continue;
      orphans.push({ relPath, bytes: size });
    }
    return orphans.sort((a, b) => (a.relPath < b.relPath ? -1 : 1));
  }

  public async putBatch(batch: PreparedBatch): Promise<PutOutcome> {
    const store = await this.objects();
    const mPath = manifestPath(batch.orgId, batch.manifest.seq);
    const manifestBytes = serializeManifest(batch.manifest);

    // Cheap fast path only. The create-only PUT below is the real guard; this just avoids
    // uploading record files for a sequence that is plainly taken by a different manifest.
    const existing = await store.get(this.key(mPath));
    if (existing !== null && !existing.equals(manifestBytes)) {
      throw seqClaimedError(batch.manifest.seq, batch.orgId);
    }

    // Invariant S1 — record files first.
    for (const file of batch.files) {
      await store.put(this.key(file.relPath), file.bytes, contentTypeFor(file.relPath));
    }

    const hash = manifestHash(batch.manifest);
    const created = await store.putIfAbsent(this.key(mPath), manifestBytes, 'application/json');
    if (!created) {
      // Someone holds this sequence. Byte-identical means it is our own earlier PUT that
      // committed but whose response was lost, so a retry carries on to head. Anything else is
      // another run's manifest. A thrown error, even a 409 conflict, is a write failure.
      const current = await store.get(this.key(mPath));
      if (current === null) {
        throw new Error(
          `Manifest sequence ${batch.manifest.seq} for org ${batch.orgId} was refused as already ` +
            'existing, but the object could not be read back. Re-run collect.',
        );
      }
      if (!current.equals(manifestBytes)) {
        throw seqClaimedError(batch.manifest.seq, batch.orgId);
      }
    }

    // Then, last of all, the head pointer.
    await store.put(this.key(headPath(batch.orgId)), buildHead(batch.manifest).bytes, 'application/json');

    return { written: true, manifestSeq: batch.manifest.seq, manifestHash: hash };
  }

  public async readState(orgId: string, name: string): Promise<string | null> {
    const bytes = await (await this.objects()).get(this.key(stateFilePath(orgId, name)));
    return bytes === null ? null : bytes.toString('utf8');
  }

  public async writeState(orgId: string, name: string, json: string): Promise<void> {
    await (await this.objects()).put(
      this.key(stateFilePath(orgId, name)),
      Buffer.from(json, 'utf8'),
      'application/json',
    );
  }

  /** The store, created once: a factory is awaited on first use and its result reused. */
  private objects(): Promise<ObjectStore> {
    if (this.store === undefined) {
      this.store = this.factory!().catch((err: unknown) => {
        this.store = undefined; // let a later call retry rather than cache a failure
        throw err;
      });
    }
    return this.store;
  }

  /** Archive-relative path to full object key. */
  private key(relPath: string): string {
    return this.keyPrefix === '' ? relPath : `${this.keyPrefix}/${relPath}`;
  }

  private async listAll(prefix: string): Promise<Array<{ key: string; size: number }>> {
    const store = await this.objects();
    const out: Array<{ key: string; size: number }> = [];
    let token: string | undefined;
    do {
      const page = await store.list({ prefix, ...(token ? { token } : {}) });
      out.push(...page.keys);
      token = page.next;
    } while (token !== undefined);
    return out;
  }

  private async readJson<T>(relPath: string): Promise<T | null> {
    const bytes = await (await this.objects()).get(this.key(relPath));
    return bytes === null ? null : (JSON.parse(bytes.toString('utf8')) as T);
  }
}

function contentTypeFor(relPath: string): string {
  return relPath.endsWith('.ndjson') ? 'application/x-ndjson' : 'application/json';
}

// `runInitS3`, the guided R2 setup behind `sf evidence init --sink s3`, driven entirely through its
// deps: a MemoryCloudflareClient, an in-memory credential store, a MemoryObjectStore, scripted
// prompts and a sleep that only records. Every value here is made up.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudflareApiError, R2NotEnabledError } from '@cclabsnz/sf-core/cloudflare';
import type { R2Credentials } from '@cclabsnz/sf-core/cloudflare';
import { MemoryCloudflareClient } from '@cclabsnz/sf-core/cloudflare/testing';
import { MemoryObjectStore } from '@cclabsnz/sf-core/storage/testing';
import type { ObjectStore, S3Endpoint } from '@cclabsnz/sf-core/storage';
import { loadConfig, writeConfig, type CredentialStore } from '@cclabsnz/sf-evidence-engine';
import { runInitS3, type InitDeps, type InitOutcome } from '../../../src/lib/initFlow.js';

const TOKEN = 'cf-SECRETVALUE-123';
const ACCT = '0123456789abcdef0123456789abcdef';
const ORG = '00D000000000TEST01';
const TOKEN_PAGE = 'https://dash.cloudflare.com/?to=/:account/api-tokens';
const R2_PAGE = 'https://dash.cloudflare.com/?to=/:account/r2/overview';
const KEY_ACCOUNT = `r2:${ACCT}:sf-evidence`;
const NOW = new Date('2026-11-29T14:05:31.123Z');
const STAMP = '2026-11-29T14:05Z';

type Answer = boolean | string;
interface PromptCall {
  kind: 'secret' | 'confirm' | 'input';
  msg: string;
  def?: Answer;
}

class MemoryCredentialStore implements CredentialStore {
  readonly entries = new Map<string, string>();
  async get(service: string, account: string): Promise<string | null> {
    return this.entries.get(`${service}|${account}`) ?? null;
  }
  async set(service: string, account: string, secret: string): Promise<void> {
    this.entries.set(`${service}|${account}`, secret);
  }
  async delete(service: string, account: string): Promise<void> {
    this.entries.delete(`${service}|${account}`);
  }
}

/** A store whose putIfAbsent throws `failures` times (Infinity: always), then behaves. */
function flaky(inner: MemoryObjectStore, failures: number): ObjectStore {
  let left = failures;
  return {
    get: (k) => inner.get(k),
    put: (k, b, c) => inner.put(k, b, c),
    list: (a) => inner.list(a),
    async putIfAbsent(k, b, c) {
      if (left > 0) {
        left -= 1;
        throw new Error('Unauthorized (HTTP 401)');
      }
      return inner.putIfAbsent(k, b, c);
    },
  };
}

interface Harness {
  deps: InitDeps;
  cf: MemoryCloudflareClient;
  keychain: MemoryCredentialStore;
  store: MemoryObjectStore;
  logs: string[];
  prompts: PromptCall[];
  opened: string[];
  sleeps: number[];
  tokensSeen: string[];
  storeCreds: R2Credentials[];
  storeEndpoints: S3Endpoint[];
}

let dir: string;
let configPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sf-evidence-init-'));
  configPath = join(dir, 'config.yaml');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Scripted prompts: the first [pattern, answer] whose pattern matches the message answers it;
 * no match means the user pressed Enter, so the prompt's own default is the answer.
 */
function harness(
  opts: {
    answers?: Array<[RegExp, Answer]>;
    secret?: string;
    cf?: MemoryCloudflareClient;
    keychain?: MemoryCredentialStore | null;
    store?: MemoryObjectStore;
    objectStore?: ObjectStore;
    deps?: Partial<InitDeps>;
  } = {},
): Harness {
  const cf = opts.cf ?? new MemoryCloudflareClient();
  const keychain = opts.keychain === null ? undefined : (opts.keychain ?? new MemoryCredentialStore());
  const store = opts.store ?? new MemoryObjectStore();
  const h: Omit<Harness, 'deps'> = {
    cf,
    keychain: keychain as MemoryCredentialStore,
    store,
    logs: [],
    prompts: [],
    opened: [],
    sleeps: [],
    tokensSeen: [],
    storeCreds: [],
    storeEndpoints: [],
  };
  const answer = (msg: string): Answer | undefined => opts.answers?.find(([re]) => re.test(msg))?.[1];
  const deps: InitDeps = {
    prompts: {
      async secret(msg) {
        h.prompts.push({ kind: 'secret', msg });
        return opts.secret ?? TOKEN;
      },
      async confirm(msg, def) {
        h.prompts.push({ kind: 'confirm', msg, def });
        const a = answer(msg);
        return typeof a === 'boolean' ? a : def;
      },
      async input(msg, def) {
        h.prompts.push({ kind: 'input', msg, def });
        const a = answer(msg);
        return typeof a === 'string' ? a : def;
      },
    },
    async openUrl(url) {
      h.opened.push(url);
    },
    log(line) {
      h.logs.push(line);
    },
    cloudflare(token) {
      h.tokensSeen.push(token);
      return cf;
    },
    credentialStore: keychain,
    async storeFor(_bucket, ep, creds) {
      h.storeCreds.push(creds);
      h.storeEndpoints.push(ep);
      return opts.objectStore ?? store;
    },
    orgId: ORG,
    jurisdiction: 'default',
    bucket: 'sf-evidence',
    prefix: 'sf-evidence',
    configPath,
    async sleep(ms) {
      h.sleeps.push(ms);
    },
    interactive: true,
    // Never the shell's environment: an exported AWS variable would change what init prints.
    env: {},
    now: () => NOW,
    ...opts.deps,
  };
  return { ...h, deps };
}

const YES_ALL: Array<[RegExp, Answer]> = [
  [/^Create bucket/, true],
  [/^Create a collection key/, true],
];

const creates = (calls: string[]): string[] =>
  calls.filter((c) => /^(createBucket|putLockRules|createBucketToken|deleteToken)/.test(c));

const confirms = (h: Harness): PromptCall[] => h.prompts.filter((p) => p.kind === 'confirm');

async function failure(p: Promise<unknown>): Promise<Error> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(e instanceof Error)) throw new Error('expected a rejection');
  return e;
}

describe('runInitS3', () => {
  describe('happy path', () => {
    it('creates the bucket and key, stores the key, writes the config, probes and deletes the bootstrap token', async () => {
      const h = harness({ answers: YES_ALL });
      const outcome = await runInitS3(h.deps);

      expect(h.opened[0]).toBe(TOKEN_PAGE);
      expect(h.cf.calls).toEqual([
        'listAccounts',
        `verifyToken:${ACCT}`,
        `r2Enabled:${ACCT}`,
        'getBucket:sf-evidence:default',
        'createBucket:sf-evidence:default',
        'createBucketToken:sf-evidence:default:read-write',
        'deleteToken:memory-bootstrap-token',
      ]);
      expect(outcome).toMatchObject({
        created: ['bucket', 'collection key', 'config'],
        skipped: ['auditor key'],
        configPath,
        bucket: 'sf-evidence',
        prefix: 'sf-evidence',
        auditorKeyShown: false,
        bootstrapDeleted: true,
      });

      const key = h.cf.tokens.get('memory-token-id-1')!.r2;
      expect(JSON.parse((await h.keychain.get('sf-evidence', KEY_ACCOUNT))!)).toEqual({
        accessKeyId: key.accessKeyId,
        secretAccessKey: key.secretAccessKey,
      });

      const loaded = await loadConfig({ explicitPath: configPath, env: {}, cwd: dir });
      expect(loaded!.config).toEqual({
        sink: 's3',
        archive: 's3://sf-evidence/sf-evidence',
        endpoint: `https://${ACCT}.r2.cloudflarestorage.com`,
        region: 'auto',
        credentials: { store: 'keychain', service: 'sf-evidence', account: KEY_ACCOUNT },
      });
      const text = await readFile(configPath, 'utf8');
      expect(text).not.toContain(key.secretAccessKey);

      // The probe went through the normal store, with the collection key, under _state/.
      expect(h.storeCreds).toEqual([key]);
      expect(h.storeEndpoints[0]).toMatchObject({ endpoint: `https://${ACCT}.r2.cloudflarestorage.com`, region: 'auto' });
      const keys = [...h.store.objects.keys()];
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(/^sf-evidence\/_state\//);
    });

    it('uses the EU endpoint and jurisdiction', async () => {
      const h = harness({ answers: YES_ALL, deps: { jurisdiction: 'eu' } });
      await runInitS3(h.deps);
      expect(h.cf.calls).toContain('createBucket:sf-evidence:eu');
      expect(h.cf.calls).toContain('createBucketToken:sf-evidence:eu:read-write');
      const loaded = await loadConfig({ explicitPath: configPath, env: {}, cwd: dir });
      expect(loaded!.config.endpoint).toBe(`https://${ACCT}.eu.r2.cloudflarestorage.com`);
    });

    it('Review Focus 1: trims spaces and newlines from the pasted token', async () => {
      const h = harness({ answers: YES_ALL, secret: `  ${TOKEN} \n` });
      await runInitS3(h.deps);
      expect(h.tokensSeen).toEqual([TOKEN]);
    });

    it('asks which account when the token sees more than one, defaulting to the first', async () => {
      const accounts = [
        { id: 'a'.repeat(32), name: 'First account' },
        { id: 'b'.repeat(32), name: 'Second account' },
      ];
      const first = harness({ answers: YES_ALL, cf: new MemoryCloudflareClient({ accounts }) });
      await runInitS3(first.deps);
      const ask = first.prompts.find((p) => p.kind === 'input' && /account/i.test(p.msg))!;
      expect(ask.def).toBe('1');
      expect(first.logs.join('\n')).toContain('Second account');
      expect(first.cf.calls).toContain(`verifyToken:${'a'.repeat(32)}`);

      const second = harness({ answers: [...YES_ALL, [/account/i, '2']], cf: new MemoryCloudflareClient({ accounts }) });
      await runInitS3(second.deps);
      expect(second.cf.calls).toContain(`verifyToken:${'b'.repeat(32)}`);
    });
  });

  describe('nothing is created without a yes', () => {
    it('every create defaults to No; only deleting the bootstrap token defaults to Yes', async () => {
      const h = harness({
        answers: [...YES_ALL, [/how many days/i, '30'], [/^Add two lock rules/, true], [/auditor/i, true]],
      });
      await runInitS3(h.deps);
      const asked = confirms(h);
      expect(asked.map((p) => p.msg)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Create bucket sf-evidence in your Cloudflare account \(default jurisdiction\)\?$/),
          expect.stringMatching(/^Add two lock rules/),
          expect.stringMatching(/^Create a collection key/),
          expect.stringMatching(/auditor/i),
          expect.stringMatching(/^Delete the bootstrap token now\?$/),
        ]),
      );
      for (const p of asked) expect(p.def).toBe(/^Delete the bootstrap token/.test(p.msg));
    });

    it('pressing Enter everywhere creates nothing and lists the bucket as skipped', async () => {
      const h = harness();
      const outcome = await runInitS3(h.deps);
      expect(creates(h.cf.calls)).toEqual([]);
      expect(outcome.created).toEqual([]);
      expect(outcome.skipped).toContain('bucket');
      expect(h.keychain.entries.size).toBe(0);
      expect(existsSync(configPath)).toBe(false);
      // The bootstrap token is still live; the user is told where to delete it.
      expect(h.logs.join('\n')).toContain(TOKEN_PAGE);
    });

    it('No to the collection key creates no token, stores nothing and writes no config', async () => {
      const h = harness({ answers: [[/^Create bucket/, true]] });
      const outcome = await runInitS3(h.deps);
      expect(creates(h.cf.calls)).toEqual(['createBucket:sf-evidence:default']);
      expect(outcome.created).toEqual(['bucket']);
      expect(outcome.skipped).toContain('collection key');
      expect(h.keychain.entries.size).toBe(0);
      expect(existsSync(configPath)).toBe(false);
    });

    it('Review Focus 2: a re-run over an existing config, bucket and keychain entry creates nothing by default', async () => {
      const cf = new MemoryCloudflareClient();
      const keychain = new MemoryCredentialStore();
      const store = new MemoryObjectStore();
      await runInitS3(harness({ answers: YES_ALL, cf, keychain, store }).deps);
      const before = cf.calls.length;
      const stored = await keychain.get('sf-evidence', KEY_ACCOUNT);
      const configBefore = await readFile(configPath, 'utf8');

      const again = harness({ cf, keychain, store });
      const outcome = await runInitS3(again.deps);

      const rerun = cf.calls.slice(before);
      expect(creates(rerun).filter((c) => !c.startsWith('deleteToken'))).toEqual([]);
      expect(outcome.created).toEqual([]);
      expect(outcome.reused).toEqual(expect.arrayContaining(['bucket', 'collection key', 'config']));
      expect(await keychain.get('sf-evidence', KEY_ACCOUNT)).toBe(stored);
      expect(await readFile(configPath, 'utf8')).toBe(configBefore);
      // The probe ran again with the key from the keychain.
      expect(again.storeCreds).toEqual([JSON.parse(stored!)]);
      expect(store.objects.size).toBe(2);
    });

    it('asks before replacing a config that says something else, and leaves it on No', async () => {
      await writeConfig(configPath, { sink: 'local', archive: './elsewhere' });
      const h = harness({ answers: YES_ALL });
      const outcome = await runInitS3(h.deps);
      expect(confirms(h).some((p) => /^Replace the config/.test(p.msg) && p.def === false)).toBe(true);
      expect(outcome.skipped).toContain('config');
      expect((await loadConfig({ explicitPath: configPath, env: {}, cwd: dir }))!.config.sink).toBe('local');
    });
  });

  describe('lock rules', () => {
    it('Enter at the days prompt means no lock rules call', async () => {
      const h = harness({ answers: YES_ALL });
      await runInitS3(h.deps);
      expect(h.prompts.some((p) => p.kind === 'input' && /how many days/i.test(p.msg) && p.def === '')).toBe(true);
      expect(h.cf.calls.some((c) => c.startsWith('putLockRules'))).toBe(false);
    });

    it('30 days and a yes gives two rules with the exact prefixes; a re-run replaces them', async () => {
      const cf = new MemoryCloudflareClient();
      const answers: Array<[RegExp, Answer]> = [...YES_ALL, [/how many days/i, '30'], [/^Add two lock rules/, true]];
      const outcome = await runInitS3(harness({ answers, cf }).deps);
      expect(outcome.created).toContain('lock rules');
      const rules = cf.lockRules('sf-evidence', 'default');
      expect(rules.map((r) => r.prefix).sort()).toEqual(
        [`sf-evidence/org_id=${ORG}/_chain/0`, `sf-evidence/org_id=${ORG}/source=`].sort(),
      );
      expect(rules.every((r) => r.retentionDays === 30)).toBe(true);

      await runInitS3(harness({ answers: [[/how many days/i, '60'], [/^Add two lock rules/, true]], cf }).deps);
      const after = cf.lockRules('sf-evidence', 'default');
      expect(after).toHaveLength(2);
      expect(after.every((r) => r.retentionDays === 60)).toBe(true);
    });

    it('a number of days without a yes adds no rules', async () => {
      const h = harness({ answers: [...YES_ALL, [/how many days/i, '30']] });
      const outcome = await runInitS3(h.deps);
      expect(h.cf.calls.some((c) => c.startsWith('putLockRules'))).toBe(false);
      expect(outcome.skipped).toContain('lock rules');
    });

    it('without an org id there is no lock question, and a note names --target-org', async () => {
      const h = harness({ answers: YES_ALL, deps: { orgId: undefined } });
      await runInitS3(h.deps);
      expect(h.prompts.some((p) => /how many days/i.test(p.msg))).toBe(false);
      expect(h.logs.join('\n')).toContain('--target-org');
    });
  });

  describe('R2 not enabled', () => {
    it('opens the R2 page, waits, and creates nothing when the user stops', async () => {
      const h = harness({ answers: [...YES_ALL, [/enabled R2/i, false]], cf: new MemoryCloudflareClient({ r2On: false }) });
      await expect(runInitS3(h.deps)).rejects.toThrow(/R2/);
      expect(h.opened).toContain(R2_PAGE);
      expect(creates(h.cf.calls)).toEqual([]);
    });

    it('after the confirm, rechecks every 2 s while R2 propagates (false, false, true)', async () => {
      const h = harness({
        answers: [...YES_ALL, [/enabled R2/i, true]],
        cf: new MemoryCloudflareClient({ r2On: [false, false, true] }),
      });
      await runInitS3(h.deps);
      expect(h.cf.calls).toContain('createBucket:sf-evidence:default');
      expect(h.opened.filter((u) => u === R2_PAGE)).toHaveLength(1);
      expect(h.sleeps).toContain(2000);
    });

    it('shows the R2 page again after 20 s still off', async () => {
      let asked = 0;
      const h = harness({ cf: new MemoryCloudflareClient({ r2On: false }) });
      h.deps.prompts.confirm = async (msg, def) => {
        if (/enabled R2/i.test(msg)) return ++asked < 2;
        return def;
      };
      await expect(runInitS3(h.deps)).rejects.toThrow(/R2/);
      expect(h.opened.filter((u) => u === R2_PAGE)).toHaveLength(2);
      const waited = h.sleeps.filter((s) => s === 2000).length * 2000;
      expect(waited).toBeGreaterThanOrEqual(18_000);
      expect(waited).toBeLessThanOrEqual(20_000);
      expect(creates(h.cf.calls)).toEqual([]);
    });

    it('retries a bucket create that still says R2 is off', async () => {
      const cf = new MemoryCloudflareClient();
      let fails = 1;
      const create = cf.createBucket.bind(cf);
      cf.createBucket = async (a, n, j) => {
        if (fails-- > 0) throw new R2NotEnabledError();
        return create(a, n, j);
      };
      const h = harness({ answers: YES_ALL, cf });
      const outcome = await runInitS3(h.deps);
      expect(outcome.created).toContain('bucket');
      expect(h.sleeps).toContain(2000);
    });
  });

  describe('Review Focus 3: the probe', () => {
    it('retries with backoff while a new key starts working, then succeeds', async () => {
      const store = new MemoryObjectStore();
      const h = harness({ answers: YES_ALL, store, objectStore: flaky(store, 2) });
      const outcome = await runInitS3(h.deps);
      expect(outcome.bootstrapDeleted).toBe(true);
      expect(h.sleeps).toEqual([1000, 2000]);
      expect(store.objects.size).toBe(1);
    });

    it('gives up after about 30 s, saying the key exists and how to re-run', async () => {
      const store = new MemoryObjectStore();
      const h = harness({ answers: YES_ALL, store, objectStore: flaky(store, Infinity) });
      const err = await failure(runInitS3(h.deps));
      const total = h.sleeps.reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThanOrEqual(25_000);
      expect(total).toBeLessThanOrEqual(35_000);
      expect(err.message).toMatch(/keychain/);
      expect(err.message).toContain('sf evidence init --sink s3');
      expect(h.keychain.entries.size).toBe(1);
    });
  });

  describe('Review Focus 5: the keychain', () => {
    it('with no keychain, stops before asking for a token, with the env-var route', async () => {
      const h = harness({ keychain: null });
      const err = await failure(runInitS3(h.deps));
      expect(err.message).toContain('AWS_ACCESS_KEY_ID');
      expect(err.message).toContain('store-on-cloudflare-r2');
      expect(h.tokensSeen).toEqual([]);
      expect(h.prompts).toEqual([]);
    });

    it('a keychain that fails at use time stops before any create', async () => {
      const keychain = new MemoryCredentialStore();
      keychain.get = async () => {
        throw new Error('no secret service');
      };
      const h = harness({ answers: YES_ALL, keychain });
      const err = await failure(runInitS3(h.deps));
      expect(err.message).toContain('AWS_ACCESS_KEY_ID');
      expect(creates(h.cf.calls)).toEqual([]);
    });
  });

  describe('non-interactive', () => {
    it('verifies an existing setup with no prompts and no Cloudflare client', async () => {
      const cf = new MemoryCloudflareClient();
      const keychain = new MemoryCredentialStore();
      const store = new MemoryObjectStore();
      await runInitS3(harness({ answers: YES_ALL, cf, keychain, store }).deps);
      const objects = store.objects.size;

      const h = harness({ cf, keychain, store, deps: { interactive: false } });
      const outcome = await runInitS3(h.deps);
      expect(h.prompts).toEqual([]);
      expect(h.tokensSeen).toEqual([]);
      expect(h.opened).toEqual([]);
      expect(outcome.created).toEqual([]);
      expect(outcome.bootstrapDeleted).toBe(false);
      expect(store.objects.size).toBe(objects);
      expect(h.storeCreds).toHaveLength(1);
    });

    it('without a config, says to run init in a terminal and creates nothing', async () => {
      const h = harness({ deps: { interactive: false } });
      const err = await failure(runInitS3(h.deps));
      expect(err.message).toContain('sf evidence init --sink s3');
      expect(h.tokensSeen).toEqual([]);
      expect(h.prompts).toEqual([]);
    });
  });

  describe('auditor key', () => {
    it('is created read-only, printed once and never stored', async () => {
      const h = harness({ answers: [...YES_ALL, [/auditor/i, true]] });
      const outcome = await runInitS3(h.deps);
      expect(outcome.auditorKeyShown).toBe(true);
      expect(h.cf.calls).toContain('createBucketToken:sf-evidence:default:read');
      const auditor = h.cf.tokens.get('memory-token-id-2')!.r2;
      const out = h.logs.join('\n');
      expect(out.split(auditor.secretAccessKey)).toHaveLength(2);
      expect(out).toContain(auditor.accessKeyId);
      expect(h.keychain.entries.size).toBe(1);
      expect([...h.keychain.entries.values()].join()).not.toContain(auditor.secretAccessKey);
      expect(await readFile(configPath, 'utf8')).not.toContain(auditor.accessKeyId);
    });
  });

  describe('token problems', () => {
    it('an invalid token says how to create one, with the two permissions', async () => {
      const cf = new MemoryCloudflareClient();
      cf.listAccounts = async () => {
        throw new CloudflareApiError('Cloudflare API GET /accounts failed (HTTP 401, code 1000): Invalid API Token', 401, 1000);
      };
      const err = await failure(runInitS3(harness({ cf }).deps));
      expect(err.message).toContain(TOKEN_PAGE);
      expect(err.message).toContain('Account API Tokens');
      expect(err.message).toContain('Workers R2 Storage');
    });

    it('a missing permission is named in the message', async () => {
      const cf = new MemoryCloudflareClient();
      cf.createBucket = async () => {
        throw new CloudflareApiError('Cloudflare API POST failed (HTTP 403): requires Workers R2 Storage Write', 403, 10000, 'Workers R2 Storage Write');
      };
      const err = await failure(runInitS3(harness({ answers: YES_ALL, cf }).deps));
      expect(err.message).toContain('Workers R2 Storage Write');
      expect(err.message).toContain(TOKEN_PAGE);
    });
  });

  describe('token names and ids', () => {
    /** Records the name of every token created, since the memory client keeps only the id. */
    function naming(cf: MemoryCloudflareClient): string[] {
      const names: string[] = [];
      const create = cf.createBucketToken.bind(cf);
      cf.createBucketToken = async (accountId, args) => (names.push(args.name), create(accountId, args));
      return names;
    }

    it('names each token with the bucket and a UTC minute stamp, the auditor key marked as such', async () => {
      const cf = new MemoryCloudflareClient();
      const names = naming(cf);
      await runInitS3(harness({ answers: [...YES_ALL, [/auditor/i, true]], cf }).deps);
      expect(names).toEqual([`sf-evidence sf-evidence ${STAMP}`, `sf-evidence sf-evidence auditor ${STAMP}`]);
    });

    it('a replaced key names the old token id to delete and the new one to keep', async () => {
      const keychain = new MemoryCredentialStore();
      await keychain.set('sf-evidence', KEY_ACCOUNT, JSON.stringify({ accessKeyId: 'old-made-up-token-id', secretAccessKey: 'old-made-up-secret' }));
      const h = harness({ answers: [...YES_ALL, [/Create a new one and replace it/, true]], keychain });
      await runInitS3(h.deps);
      const notice = h.logs.find((l) => l.includes('still exists in Cloudflare'))!;
      expect(notice).toContain('old-made-up-token-id');
      expect(notice).toContain('memory-token-id-1');
      expect(h.logs.join('\n')).not.toContain('old-made-up-secret');
    });

    it('a key that cannot be stored names the token to delete by name and id', async () => {
      const keychain = new MemoryCredentialStore();
      keychain.set = async () => {
        throw new Error('keychain write refused');
      };
      const err = await failure(runInitS3(harness({ answers: YES_ALL, keychain }).deps));
      expect(err.message).toContain(`"sf-evidence sf-evidence ${STAMP}"`);
      expect(err.message).toContain('memory-token-id-1');
    });

    it('a probe that never succeeds names the token id of the key it tried', async () => {
      const store = new MemoryObjectStore();
      const err = await failure(runInitS3(harness({ answers: YES_ALL, store, objectStore: flaky(store, Infinity) }).deps));
      expect(err.message).toContain('memory-token-id-1');
    });
  });

  describe('AWS variables that override this setup at run time', () => {
    const ENV = {
      AWS_ACCESS_KEY_ID: 'AKIAMADEUPENV',
      AWS_SECRET_ACCESS_KEY: 'made-up-env-secret',
      AWS_ENDPOINT_URL_S3: 'https://made-up-endpoint.example.com',
    };

    it('names them after setup, says they override it for collect, and prints no value', async () => {
      const h = harness({ answers: YES_ALL, deps: { env: ENV } });
      await runInitS3(h.deps);
      const out = h.logs.join('\n');
      expect(out).toMatch(/Warning: .*AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/);
      expect(out).toContain('AWS_ENDPOINT_URL_S3');
      expect(out).toMatch(/override/i);
      expect(out).not.toMatch(/AKIAMADEUPENV|made-up-env-secret|made-up-endpoint/);
      // The Next line does not contradict the warning.
      const next = h.logs.find((l) => l.startsWith('Next:'))!;
      expect(next).toContain('Once those variables are unset, it uses');
    });

    it('goes through warn when the command supplies it, so --json keeps stdout clean', async () => {
      const warned: string[] = [];
      const h = harness({ answers: YES_ALL, deps: { env: ENV, warn: (l) => warned.push(l) } });
      await runInitS3(h.deps);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.*override/);
      expect(h.logs.join('\n')).not.toMatch(/override/i);
    });

    it('warns in the non-interactive check too, for AWS_ENDPOINT_URL alone', async () => {
      const cf = new MemoryCloudflareClient();
      const keychain = new MemoryCredentialStore();
      const store = new MemoryObjectStore();
      await runInitS3(harness({ answers: YES_ALL, cf, keychain, store }).deps);
      const h = harness({ cf, keychain, store, deps: { interactive: false, env: { AWS_ENDPOINT_URL: 'https://made-up.example.com' } } });
      await runInitS3(h.deps);
      const out = h.logs.join('\n');
      expect(out).toContain('AWS_ENDPOINT_URL');
      expect(out).not.toContain('AWS_ACCESS_KEY_ID');
      expect(out).not.toContain('made-up.example.com');
    });

    it('says nothing when none is set, or when only half a key pair is', async () => {
      for (const env of [{}, { AWS_ACCESS_KEY_ID: 'AKIAMADEUPENV' }]) {
        const h = harness({ answers: YES_ALL, deps: { env } });
        await runInitS3(h.deps);
        expect(h.logs.join('\n')).not.toMatch(/override/i);
        expect(h.logs.find((l) => l.startsWith('Next:'))).toMatch(/^Next: run sf evidence collect --target-org <alias>\. It uses/);
      }
    });
  });

  describe('the still-active note covers connect failures', () => {
    const accounts = [
      { id: 'a'.repeat(32), name: 'First account' },
      { id: 'b'.repeat(32), name: 'Second account' },
    ];

    it('a bad account pick says the bootstrap token is still active', async () => {
      const h = harness({ answers: [[/account/i, '9']], cf: new MemoryCloudflareClient({ accounts }) });
      const err = await failure(runInitS3(h.deps));
      expect(err.message).toContain('No account in the list matches');
      expect(err.message).toContain('The bootstrap token is still active');
    });

    it('a token that sees no account says the bootstrap token is still active', async () => {
      const err = await failure(runInitS3(harness({ cf: new MemoryCloudflareClient({ accounts: [] }) }).deps));
      expect(err.message).toContain('The bootstrap token is still active');
    });

    it('a token Cloudflare rejected is not called active', async () => {
      const cf = new MemoryCloudflareClient();
      cf.listAccounts = async () => {
        throw new CloudflareApiError('Cloudflare API GET /accounts failed (HTTP 401, code 1000): Invalid API Token', 401, 1000);
      };
      const err = await failure(runInitS3(harness({ cf }).deps));
      expect(err.message).not.toContain('still active');
    });
  });

  it('the bootstrap token appears in no log line, error, file, keychain entry or outcome', async () => {
    const seen: string[] = [];
    const outcomes: InitOutcome[] = [];
    const answers: Array<[RegExp, Answer]> = [
      ...YES_ALL,
      [/how many days/i, '30'],
      [/^Add two lock rules/, true],
      [/auditor/i, true],
    ];
    const ok = harness({ answers, secret: ` ${TOKEN}\n` });
    outcomes.push(await runInitS3(ok.deps));
    seen.push(...ok.logs, ...ok.prompts.map((p) => p.msg), ...ok.keychain.entries.values(), ...ok.opened);
    seen.push(await readFile(configPath, 'utf8'));

    // Failure paths: a token Cloudflare rejects, and a probe that never succeeds.
    const bad = new MemoryCloudflareClient();
    bad.listAccounts = async () => {
      throw new CloudflareApiError('Cloudflare API GET /accounts failed (HTTP 401, code 1000): Invalid API Token', 401, 1000);
    };
    const rejected = harness({ cf: bad });
    seen.push((await failure(runInitS3(rejected.deps))).message, ...rejected.logs);
    const store = new MemoryObjectStore();
    const probe = harness({ answers, store, objectStore: flaky(store, Infinity) });
    const err = await failure(runInitS3(probe.deps));
    seen.push(err.message, String(err.stack), ...probe.logs);

    // A bad account pick, and a pick that is the token itself.
    const accounts = [
      { id: 'a'.repeat(32), name: 'First account' },
      { id: 'b'.repeat(32), name: 'Second account' },
    ];
    for (const pick of ['9', `x${TOKEN}`]) {
      const picked = harness({ answers: [[/account/i, pick]], cf: new MemoryCloudflareClient({ accounts }) });
      seen.push((await failure(runInitS3(picked.deps))).message, ...picked.logs);
    }

    // AWS variables in the environment: the warning names them, never the token.
    const warned = harness({ answers, deps: { env: { AWS_ACCESS_KEY_ID: 'AKIAMADEUPENV', AWS_SECRET_ACCESS_KEY: 'made-up', AWS_ENDPOINT_URL_S3: 'https://x.example.com' } } });
    outcomes.push(await runInitS3(warned.deps));
    seen.push(...warned.logs);

    // The token pasted again at a text prompt is refused without being echoed anywhere.
    for (const at of [/^Bucket name/, /prefix/i]) {
      const again = harness({ answers: [...YES_ALL, [at, `x${TOKEN}`]] });
      const e = await failure(runInitS3(again.deps));
      seen.push(e.message, ...again.logs);
      expect(creates(again.cf.calls)).toEqual([]);
      seen.push(await readFile(configPath, 'utf8'));
    }

    seen.push(JSON.stringify(outcomes));
    expect(seen.filter((s) => s.includes(TOKEN))).toEqual([]);
    expect(seen.join('\n')).not.toContain('SECRETVALUE');
  });
});

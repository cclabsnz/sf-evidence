import { resolveS3Credentials, type CredentialStore } from '../../../src/config/credentials.js';
import type { EvidenceConfig } from '../../../src/config/config.js';

const CONFIG: EvidenceConfig = {
  sink: 's3',
  archive: 's3://b/p',
  credentials: { store: 'keychain', service: 'sf-evidence', account: 'r2:acct:b' },
};
const KEYCHAIN = { accessKeyId: 'AKIAKEYCHAIN', secretAccessKey: 'keychain-secret-value' };

function fakeStore(value: string | null): CredentialStore & { gets: Array<[string, string]> } {
  const gets: Array<[string, string]> = [];
  return {
    gets,
    get: async (service, account) => (gets.push([service, account]), value),
    set: async () => undefined,
    delete: async () => undefined,
  };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a rejection');
}

describe('resolveS3Credentials', () => {
  it('env wins over keychain', async () => {
    const store = fakeStore(JSON.stringify(KEYCHAIN));
    const r = await resolveS3Credentials({
      env: { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'env-secret' },
      config: CONFIG,
      store,
    });
    expect(r).toEqual({ credentials: { accessKeyId: 'AKIAENV', secretAccessKey: 'env-secret' }, source: 'env' });
    expect(store.gets).toEqual([]);
  });

  it('keychain wins over the default chain, reading the entry the config names', async () => {
    const store = fakeStore(JSON.stringify(KEYCHAIN));
    const r = await resolveS3Credentials({ env: {}, config: CONFIG, store });
    expect(r).toEqual({ credentials: KEYCHAIN, source: 'keychain' });
    expect(store.gets).toEqual([['sf-evidence', 'r2:acct:b']]);
  });

  it('a missing keychain entry falls through to the default chain', async () => {
    expect(await resolveS3Credentials({ env: {}, config: CONFIG, store: fakeStore(null) })).toEqual({ source: 'default-chain' });
  });

  it('no config, or no store, falls through to the default chain', async () => {
    expect(await resolveS3Credentials({ env: {}, store: fakeStore('x') })).toEqual({ source: 'default-chain' });
    expect(await resolveS3Credentials({ env: {}, config: CONFIG })).toEqual({ source: 'default-chain' });
  });

  it('an access key id with no secret in env is not env credentials', async () => {
    const r = await resolveS3Credentials({ env: { AWS_ACCESS_KEY_ID: 'AKIAENV' }, config: CONFIG, store: fakeStore(null) });
    expect(r.source).toBe('default-chain');
  });

  it('malformed keychain JSON throws naming the entry, never its value', async () => {
    const store = fakeStore('{not json sekrit-value');
    const err = await rejection(resolveS3Credentials({ env: {}, config: CONFIG, store }));
    expect(err.message).toContain('sf-evidence');
    expect(err.message).toContain('r2:acct:b');
    expect(err.message).not.toContain('sekrit-value');
  });

  it('a JSON entry missing a field throws without echoing the stored value', async () => {
    const store = fakeStore(JSON.stringify({ accessKeyId: 'AKIAONLY', other: 'sekrit-value' }));
    const err = await rejection(resolveS3Credentials({ env: {}, config: CONFIG, store }));
    expect(err.message).toContain('r2:acct:b');
    expect(err.message).not.toMatch(/AKIAONLY|sekrit-value/);
  });
});

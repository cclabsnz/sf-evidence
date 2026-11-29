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
  it('env wins over keychain, and is left to the SDK chain so a session token is kept', async () => {
    const store = fakeStore(JSON.stringify(KEYCHAIN));
    const r = await resolveS3Credentials({
      env: { AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'env-secret', AWS_SESSION_TOKEN: 'env-session' },
      config: CONFIG,
      store,
    });
    // No explicit credentials: static ones would replace the chain and drop AWS_SESSION_TOKEN.
    expect(r).toEqual({ source: 'env' });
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

  it('a keychain that loads but fails on get names the entry and the env-var route, never a value', async () => {
    const store: CredentialStore = {
      get: async () => {
        throw new Error('Platform secure storage failure: no Secret Service');
      },
      set: async () => undefined,
      delete: async () => undefined,
    };
    const err = await rejection(resolveS3Credentials({ env: {}, config: CONFIG, store }));
    expect(err.message).toContain('sf-evidence / r2:acct:b');
    expect(err.message).toContain('no Secret Service');
    expect(err.message).toMatch(/AWS_ACCESS_KEY_ID.*AWS_SECRET_ACCESS_KEY.*AWS_ENDPOINT_URL_S3/);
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

// The OS-keychain CredentialStore over @napi-rs/keyring. The real round trip writes one entry to
// this machine's keychain under a throwaway service and deletes it again; it is skipped where the
// module will not load or the keychain cannot be read (CI runners, headless Linux).
import { randomUUID } from 'node:crypto';
import { loadKeychainStore } from '../../../src/lib/keychain.js';

/** A stand-in for the module's `Entry`, keyed like the real one. */
function fakeModule() {
  const held = new Map<string, string>();
  class Entry {
    constructor(
      private readonly service: string,
      private readonly account: string,
    ) {}
    getPassword(): string | null {
      return held.get(`${this.service}|${this.account}`) ?? null;
    }
    setPassword(p: string): void {
      held.set(`${this.service}|${this.account}`, p);
    }
    deletePassword(): boolean {
      return held.delete(`${this.service}|${this.account}`);
    }
  }
  return { held, mod: { Entry } };
}

const real = await loadKeychainStore();
let readable = false;
if (real) {
  try {
    await real.get('sf-evidence-test', 'availability-probe');
    readable = true;
  } catch {
    readable = false;
  }
}

describe('loadKeychainStore', () => {
  it('returns undefined when the native module fails to load', async () => {
    const store = await loadKeychainStore(() => Promise.reject(new Error('Cannot find native binding')));
    expect(store).toBeUndefined();
  });

  it('returns undefined when the module has no Entry class', async () => {
    expect(await loadKeychainStore(async () => ({}))).toBeUndefined();
  });

  it('maps get, set and delete onto Entry(service, account)', async () => {
    const { held, mod } = fakeModule();
    const store = (await loadKeychainStore(async () => mod))!;
    expect(await store.get('svc', 'acct')).toBeNull();
    await store.set('svc', 'acct', '{"accessKeyId":"a","secretAccessKey":"b"}');
    expect(held.get('svc|acct')).toBe('{"accessKeyId":"a","secretAccessKey":"b"}');
    expect(await store.get('svc', 'acct')).toBe('{"accessKeyId":"a","secretAccessKey":"b"}');
    await store.delete('svc', 'acct');
    await store.delete('svc', 'acct');
    expect(await store.get('svc', 'acct')).toBeNull();
  });

  it('turns a throwing Entry call into a rejection', async () => {
    class Entry {
      getPassword(): string | null {
        throw new Error('Platform secure storage failure');
      }
    }
    const store = (await loadKeychainStore(async () => ({ Entry })))!;
    await expect(store.get('svc', 'acct')).rejects.toThrow(/secure storage/);
  });

  (readable ? it : it.skip)('round-trips through the real OS keychain', async () => {
    const account = `r2:test:${randomUUID()}`;
    try {
      await real!.set('sf-evidence-test', account, '{"accessKeyId":"made-up","secretAccessKey":"made-up"}');
      expect(await real!.get('sf-evidence-test', account)).toBe('{"accessKeyId":"made-up","secretAccessKey":"made-up"}');
    } finally {
      await real!.delete('sf-evidence-test', account);
    }
    expect(await real!.get('sf-evidence-test', account)).toBeNull();
  });
});

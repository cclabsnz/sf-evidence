import type { CredentialStore } from '@cclabsnz/sf-evidence-engine';

/** The part of @napi-rs/keyring 2.1.2's `Entry` this store uses. */
interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}

type EntryClass = new (service: string, account: string) => KeyringEntry;

/**
 * The OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) as a
 * CredentialStore, or undefined when @napi-rs/keyring cannot be loaded: it is an optional
 * dependency with a native binary, absent on unsupported platforms. There is no plaintext
 * fallback. A keychain that loads but fails when used (no Secret Service on a headless box)
 * rejects at the call, so callers probe with `get` before relying on it.
 *
 * `importer` is a test seam; production callers pass nothing.
 */
export async function loadKeychainStore(
  importer: () => Promise<unknown> = () => import('@napi-rs/keyring'),
): Promise<CredentialStore | undefined> {
  let Entry: EntryClass;
  try {
    const mod = (await importer()) as { Entry?: unknown; default?: { Entry?: unknown } };
    const found = mod.Entry ?? mod.default?.Entry;
    if (typeof found !== 'function') return undefined;
    Entry = found as EntryClass;
  } catch {
    return undefined;
  }
  // The Entry methods are synchronous and can throw; inside async functions a throw becomes a rejection.
  return {
    async get(service, account) {
      return new Entry(service, account).getPassword() ?? null;
    },
    async set(service, account, secret) {
      new Entry(service, account).setPassword(secret);
    },
    async delete(service, account) {
      // false means there was nothing to delete, which is the state asked for.
      new Entry(service, account).deletePassword();
    },
  };
}

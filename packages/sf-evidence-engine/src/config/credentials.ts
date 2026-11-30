/** Static S3 credentials. Structural, so the engine never imports a Cloudflare or AWS credential type. */
export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * A secret store keyed by service and account. The CLI supplies the OS-keychain implementation;
 * the engine only reads through this interface, so it carries no native dependency.
 */
export interface CredentialStore {
  get(service: string, account: string): Promise<string | null>;
  set(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}

export type S3CredentialSource = 'env' | 'keychain' | 'default-chain';

/** The one place the keychain wording lives, so describe() and explain agree. */
export const KEYCHAIN_SOURCE = 'OS keychain (written by sf evidence init)';
export const DEFAULT_CHAIN_SOURCE = 'AWS SDK default chain';

/**
 * For env, names the variable that is set, never its value. With AWS_PROFILE also set, the SDK's
 * chain skips the env pair and uses the profile, and the label says so.
 */
export function credentialSourceLabel(source: S3CredentialSource, env: NodeJS.ProcessEnv = {}): string {
  if (source === 'keychain') return KEYCHAIN_SOURCE;
  if (source === 'env') {
    return env.AWS_PROFILE
      ? `${DEFAULT_CHAIN_SOURCE} (AWS_ACCESS_KEY_ID is set in the environment, but AWS_PROFILE is also set, and the SDK uses the profile)`
      : `${DEFAULT_CHAIN_SOURCE} (AWS_ACCESS_KEY_ID is set in the environment)`;
  }
  return DEFAULT_CHAIN_SOURCE;
}

/** True when the environment alone supplies a key pair, so no keychain read is needed. */
export function hasEnvCredentials(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.AWS_ACCESS_KEY_ID) && Boolean(env.AWS_SECRET_ACCESS_KEY);
}

/**
 * Run-time credential order: AWS env credentials, then the keychain entry the config names, then
 * the AWS SDK default chain. Env and the default chain both return no credentials, so the SDK
 * resolves them itself. Env credentials are never copied out: explicit static credentials would
 * replace the chain and drop AWS_SESSION_TOKEN, which STS, SSO and OIDC credentials need.
 *
 * A keychain entry that is present but unreadable is an error, not a fall-through: silently
 * switching to some other identity would hide a broken `init`. So is a keychain that loads but
 * fails on use (a headless Linux box with no Secret Service). Each message names the entry and
 * never the stored value.
 */
export async function resolveS3Credentials(args: {
  env: NodeJS.ProcessEnv;
  config?: { credentials?: { store: 'keychain'; service: string; account: string } };
  store?: CredentialStore;
}): Promise<{ credentials?: S3Credentials; source: S3CredentialSource }> {
  const { env, config, store } = args;
  if (hasEnvCredentials(env)) return { source: 'env' };
  const ref = config?.credentials;
  if (ref && store) {
    let raw: string | null;
    try {
      raw = await store.get(ref.service, ref.account);
    } catch (err) {
      throw new Error(
        `Could not read the OS keychain entry ${ref.service} / ${ref.account} (${err instanceof Error ? err.message : String(err)}). ` +
          'If this machine has no usable OS keychain, set AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_ENDPOINT_URL_S3 instead.',
      );
    }
    if (raw !== null) return { credentials: parseEntry(raw, ref.service, ref.account), source: 'keychain' };
  }
  return { source: 'default-chain' };
}

function parseEntry(raw: string, service: string, account: string): S3Credentials {
  const bad = (): Error =>
    new Error(
      `The keychain entry ${service} / ${account} is not valid JSON with accessKeyId and secretAccessKey. ` +
        'Re-run sf evidence init to rewrite it.',
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw bad();
  }
  const o = parsed as Record<string, unknown> | null;
  if (typeof o?.accessKeyId !== 'string' || typeof o.secretAccessKey !== 'string' || !o.accessKeyId || !o.secretAccessKey) {
    throw bad();
  }
  return { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey };
}

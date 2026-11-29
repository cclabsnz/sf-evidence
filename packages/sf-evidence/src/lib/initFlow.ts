import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { CloudflareApiError, R2NotEnabledError, r2Endpoint } from '@cclabsnz/sf-core/cloudflare';
import type { CloudflareAccount, CloudflareClient, LockRule, R2Credentials, R2Jurisdiction } from '@cclabsnz/sf-core/cloudflare';
import { parseS3Uri } from '@cclabsnz/sf-core/storage';
import type { ObjectStore, S3Endpoint } from '@cclabsnz/sf-core/storage';
import { loadConfig, writeConfig, type CredentialStore, type EvidenceConfig, type LoadedConfig } from '@cclabsnz/sf-evidence-engine';

/**
 * The guided Cloudflare R2 setup behind `sf evidence init --sink s3`. UI-free: prompts, the
 * browser, Cloudflare, the keychain and the object store all come in through `InitDeps`.
 *
 * The bootstrap token lives only in `runInitS3`'s local variable and the client built from it.
 * It is never logged, returned, stored or put in an error message.
 */

export interface InitPrompts {
  secret(msg: string): Promise<string>;
  confirm(msg: string, def: boolean): Promise<boolean>;
  input(msg: string, def: string): Promise<string>;
}

export interface InitDeps {
  prompts: InitPrompts;
  openUrl(url: string): Promise<void>;
  log(line: string): void;
  /** A warning. The command sends it to stderr, and to the JSON envelope's warnings under --json. Defaults to `log`. */
  warn?(line: string): void;
  cloudflare(token: string): CloudflareClient;
  credentialStore: CredentialStore | undefined;
  storeFor(bucket: string, ep: S3Endpoint, creds: R2Credentials): Promise<ObjectStore>;
  /** Lock rules are per org; without an org id they are not offered. */
  orgId?: string;
  jurisdiction: R2Jurisdiction;
  /** Defaults offered at the bucket and prefix prompts. */
  bucket: string;
  prefix: string;
  configPath: string;
  sleep(ms: number): Promise<void>;
  /** False: verify the existing setup only. No prompt, no Cloudflare call, nothing created. */
  interactive: boolean;
  /** The environment collect will run in, checked for AWS variables that override this setup. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The clock behind token names and the probe key. Defaults to the system clock. */
  now?(): Date;
}

export interface InitOutcome {
  created: string[];
  reused: string[];
  /** Items the user said No to. */
  skipped: string[];
  configPath: string;
  bucket: string;
  prefix: string;
  auditorKeyShown: boolean;
  bootstrapDeleted: boolean;
}

export const KEYCHAIN_SERVICE = 'sf-evidence';
export const TOKEN_PAGE = 'https://dash.cloudflare.com/?to=/:account/api-tokens';
export const R2_PAGE = 'https://dash.cloudflare.com/?to=/:account/r2/overview';
const PRICING_PAGE = 'https://developers.cloudflare.com/r2/pricing/';
const ENV_ROUTE_DOC = 'https://github.com/cclabsnz/sf-evidence/blob/main/docs/store-on-cloudflare-r2.md';
const RERUN = 'sf evidence init --sink s3';
const PERMISSIONS = ['Account · Account API Tokens · Edit', 'Account · Workers R2 Storage · Edit'];
/** Just after R2 is enabled, Cloudflare still answers 10042 for a few seconds. */
const R2_POLL_MS = 2000;
const R2_POLL_LIMIT_MS = 20_000;
/** A new token took about 2.7 s to work in the spike; these add up to 30 s. */
const PROBE_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000];

export const keychainAccount = (accountId: string, bucket: string): string => `r2:${accountId}:${bucket}`;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Cloudflare refused the token itself, so the "still active" note would not be true. */
class TokenRejectedError extends Error {}

/** UTC to the minute, e.g. `2026-11-29T14:05Z`, so two keys for one bucket have different names. */
const stamp = (d: Date): string => `${d.toISOString().slice(0, 16)}Z`;

/**
 * At run time, AWS env credentials beat the keychain, and an endpoint env var beats the config's
 * endpoint. Names the variables that are set, never their values.
 */
function warnEnvOverride(deps: InitDeps): boolean {
  const env = deps.env ?? process.env;
  const vars: string[] = [];
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) vars.push('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
  for (const v of ['AWS_ENDPOINT_URL_S3', 'AWS_ENDPOINT_URL']) if (env[v]) vars.push(v);
  if (vars.length === 0) return false;
  const line =
    `This environment sets ${vars.join(', ')}. At run time these override this setup: ` +
    'collect uses AWS credentials from the environment before the key in your OS keychain, and an endpoint variable before the endpoint in the config. ' +
    'Unset them before running collect to use this setup.';
  if (deps.warn) deps.warn(line);
  else deps.log(`Warning: ${line}`);
  return true;
}

const tokenHelp = (): string =>
  `Create an account API token at ${TOKEN_PAGE} (Create Token, then Create Custom Token) with two permissions: ` +
  `${PERMISSIONS.join(', and ')}. Then re-run ${RERUN}.`;

const envRoute = (why: string): Error =>
  new Error(
    `The OS keychain is not available on this machine${why}, so init cannot store the collection key, and nothing was created. ` +
      'Use environment variables instead (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_ENDPOINT_URL_S3), ' +
      `as described in ${ENV_ROUTE_DOC}.`,
  );

const now = (deps: InitDeps): Date => deps.now?.() ?? new Date();

const jurisdictionLabel = (j: R2Jurisdiction): string =>
  j === 'default' ? 'default jurisdiction' : `${j === 'eu' ? 'EU' : j === 'fedramp' ? 'FedRAMP' : j.toUpperCase()} jurisdiction`;

/**
 * Two rules per org: the record files, and the manifests. Manifest names are 8-digit and
 * zero-padded, so `_chain/0` matches every manifest up to sequence 9,999,999, and never head.json
 * or _state/. Stable ids, so a re-run replaces them.
 */
export function lockRulesFor(prefix: string, orgId: string, days: number): LockRule[] {
  const id = `${prefix.replace(/[^A-Za-z0-9-]/g, '-')}-${orgId}`;
  return [
    { id: `${id}-source`, prefix: `${prefix}/org_id=${orgId}/source=`, retentionDays: days },
    { id: `${id}-chain0`, prefix: `${prefix}/org_id=${orgId}/_chain/0`, retentionDays: days },
  ];
}

function parseKey(raw: string): R2Credentials | undefined {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (typeof o.accessKeyId === 'string' && typeof o.secretAccessKey === 'string' && o.accessKeyId && o.secretAccessKey) {
      return { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey };
    }
  } catch {
    // Not JSON: treated as no usable key.
  }
  return undefined;
}

async function readExisting(file: string): Promise<LoadedConfig | { error: string } | null> {
  if (!existsSync(file)) return null;
  try {
    return await loadConfig({ explicitPath: file, env: {}, cwd: process.cwd() });
  } catch (err) {
    return { error: message(err) };
  }
}

async function readKeychain(store: CredentialStore, service: string, account: string): Promise<string | null> {
  try {
    return await store.get(service, account);
  } catch (err) {
    throw envRoute(` (${message(err)})`);
  }
}

/** Cloudflare errors in terms of what to do about them. */
function explain(err: unknown): Error {
  if (err instanceof CloudflareApiError && err.missingPermission) {
    return new Error(
      `The bootstrap token is missing the permission ${err.missingPermission}. Edit the token at ${TOKEN_PAGE}, add it, then re-run ${RERUN}. (${err.message})`,
    );
  }
  if (err instanceof CloudflareApiError && (err.status === 401 || err.status === 403)) {
    return new Error(`Cloudflare refused the request: ${err.message}. ${tokenHelp()}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function runInitS3(deps: InitDeps): Promise<InitOutcome> {
  const outcome: InitOutcome = {
    created: [],
    reused: [],
    skipped: [],
    configPath: deps.configPath,
    bucket: deps.bucket,
    prefix: deps.prefix,
    auditorKeyShown: false,
    bootstrapDeleted: false,
  };
  // Checked before the user goes off to create a token they could not use.
  if (!deps.credentialStore) throw envRoute('');
  if (!deps.interactive) return verifyExisting(deps, deps.credentialStore, outcome);

  introduce(deps);
  await deps.openUrl(TOKEN_PAGE);
  const token = (await deps.prompts.secret('Paste the bootstrap token (input is hidden)')).trim();
  if (!token) throw new Error(`No token was pasted. ${tokenHelp()}`);
  const cf = deps.cloudflare(token);
  // A token pasted again at a text prompt (it is still on the clipboard) must not travel on into
  // an error, a log line or the config; the answer is refused without being echoed.
  const guarded: InitDeps = {
    ...deps,
    prompts: {
      ...deps.prompts,
      input: async (msg, def) => {
        const answer = await deps.prompts.input(msg, def);
        if (answer.includes(token)) throw new Error(`That answer contains the bootstrap token, so it was not used. Re-run ${RERUN}.`);
        return answer;
      },
    },
  };
  let account: CloudflareAccount;
  let tokenId: string;
  let complete: boolean;
  try {
    ({ account, tokenId } = await connect(guarded, cf));
    complete = await provision(guarded, deps.credentialStore, cf, account, outcome);
  } catch (err) {
    if (err instanceof TokenRejectedError) throw new Error(err.message);
    const e = explain(err);
    throw new Error(`${e.message} The bootstrap token is still active; delete it at ${TOKEN_PAGE} if you will not re-run init with it.`);
  }
  if (!complete) {
    deps.log(`The bootstrap token is still active. Re-run ${RERUN} with it, or delete it at ${TOKEN_PAGE}.`);
    return outcome;
  }

  deps.log('The bootstrap token is not needed after setup.');
  if (await deps.prompts.confirm('Delete the bootstrap token now?', true)) {
    try {
      await cf.deleteToken(account.id, tokenId);
      outcome.bootstrapDeleted = true;
      deps.log('Deleted the bootstrap token.');
    } catch (err) {
      deps.log(`Could not delete the bootstrap token (${message(err)}). Delete it at ${TOKEN_PAGE}.`);
    }
  } else {
    deps.log(`The bootstrap token is still active. Delete it at ${TOKEN_PAGE} when you no longer need it.`);
  }
  const overridden = warnEnvOverride(deps);
  deps.log(
    `Next: run sf evidence collect --target-org <alias>. ${overridden ? 'Once those variables are unset, it uses' : 'It uses'} ` +
      `the config at ${outcome.configPath} and the key in your OS keychain.`,
  );
  deps.log('If that config is not your user config file, add --config with its path.');
  deps.log('sf evidence doctor shows which config and credential source it used.');
  return outcome;
}

function introduce(deps: InitDeps): void {
  for (const line of [
    'This sets up an evidence archive in Cloudflare R2, in your own Cloudflare account.',
    `Each item is created only after you answer yes: the bucket, optional lock rules, a collection key limited to that bucket (stored in your OS keychain), and the config at ${deps.configPath}.`,
    `R2 storage is billed by Cloudflare: ${PRICING_PAGE}`,
    '',
    `First, create a temporary bootstrap token. Opening ${TOKEN_PAGE}`,
    'Choose Create Token, then Create Custom Token, and add these two permissions:',
    ...PERMISSIONS.map((p) => `  ${p}`),
    'Create the token and paste its value below. It is kept in memory only, and you can delete it at the end.',
  ]) {
    deps.log(line);
  }
}

/** Find the account (asking when there is more than one), then verify the token against it. */
async function connect(deps: InitDeps, cf: CloudflareClient): Promise<{ account: CloudflareAccount; tokenId: string }> {
  const rejected = (err: unknown): Error =>
    err instanceof CloudflareApiError && (err.status === 401 || err.status === 403 || err.code === 1000)
      ? new TokenRejectedError(`Cloudflare did not accept this token (${err.message}). ${tokenHelp()}`)
      : explain(err);
  let accounts: CloudflareAccount[];
  try {
    accounts = await cf.listAccounts();
  } catch (err) {
    throw rejected(err);
  }
  if (accounts.length === 0) throw new Error(`This token cannot see any Cloudflare account. ${tokenHelp()}`);
  let account = accounts[0]!;
  if (accounts.length > 1) {
    deps.log('This token can see more than one Cloudflare account:');
    accounts.forEach((a, i) => deps.log(`  ${i + 1}. ${a.name} (${a.id})`));
    const pick = (await deps.prompts.input('Which Cloudflare account? Enter its number', '1')).trim();
    const chosen = accounts[Number(pick) - 1] ?? accounts.find((a) => a.id === pick || a.name === pick);
    if (!chosen) throw new Error(`No account in the list matches "${pick}". Re-run ${RERUN} and enter a number from the list.`);
    account = chosen;
  }
  let verified: { tokenId: string; status: string };
  try {
    verified = await cf.verifyToken(account.id);
  } catch (err) {
    throw rejected(err);
  }
  if (verified.status !== 'active') throw new TokenRejectedError(`Cloudflare says this token is ${verified.status}, not active. ${tokenHelp()}`);
  deps.log(`Cloudflare account: ${account.name} (${account.id})`);
  return { account, tokenId: verified.tokenId };
}

async function provision(
  deps: InitDeps,
  keychain: CredentialStore,
  cf: CloudflareClient,
  account: CloudflareAccount,
  outcome: InitOutcome,
): Promise<boolean> {
  const { prompts, log, jurisdiction: j } = deps;
  const bucket = (await prompts.input('Bucket name', deps.bucket)).trim();
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error(`"${bucket}" is not a valid R2 bucket name: use 3 to 63 lowercase letters, digits and hyphens.`);
  }
  const prefix = (await prompts.input('Folder (prefix) inside the bucket', deps.prefix)).trim().split('/').filter(Boolean).join('/');
  if (!prefix) throw new Error('The prefix cannot be empty.');
  outcome.bucket = bucket;
  outcome.prefix = prefix;
  const kcAccount = keychainAccount(account.id, bucket);
  // Read before any create: a keychain that loads but cannot be used stops here. A value is a re-run.
  const existingKey = await readKeychain(keychain, KEYCHAIN_SERVICE, kcAccount);
  await ensureR2(deps, cf, account.id);

  const where = jurisdictionLabel(j);
  if (await cf.getBucket(account.id, bucket, j)) {
    log(`Bucket ${bucket} already exists in this account (${where}). Using it.`);
    outcome.reused.push('bucket');
  } else if (await prompts.confirm(`Create bucket ${bucket} in your Cloudflare account (${where})?`, false)) {
    await whileR2Settles(deps, () => cf.createBucket(account.id, bucket, j));
    log(`Created bucket ${bucket}.`);
    outcome.created.push('bucket');
  } else {
    outcome.skipped.push('bucket');
    log('No bucket, so nothing else was set up.');
    return false;
  }

  if (deps.orgId) await offerLocks(deps, cf, account.id, bucket, prefix, deps.orgId, outcome);
  else log(`Lock rules are set per Salesforce org, and no org was given. To add them, re-run ${RERUN} --target-org <alias>.`);

  let creds: R2Credentials | undefined;
  const kept = existingKey === null ? undefined : parseKey(existingKey);
  const create = kept
    ? await prompts.confirm(`A collection key for bucket ${bucket} is already in your OS keychain. Create a new one and replace it?`, false)
    : await prompts.confirm(
        `Create a collection key (an R2 token that can read and write objects in bucket ${bucket} only) and store it in your OS keychain?`,
        false,
      );
  const at = stamp(now(deps));
  if (create) {
    const name = `sf-evidence ${bucket} ${at}`;
    const t = await cf.createBucketToken(account.id, { name, bucket, jurisdiction: j, access: 'read-write' });
    try {
      await keychain.set(KEYCHAIN_SERVICE, kcAccount, JSON.stringify({ accessKeyId: t.r2.accessKeyId, secretAccessKey: t.r2.secretAccessKey }));
    } catch (err) {
      throw new Error(
        `The collection key was created in Cloudflare but could not be stored in the OS keychain (${message(err)}). ` +
          `Delete the token "${name}" (token id ${t.id}) at ${TOKEN_PAGE}, then re-run ${RERUN}.`,
      );
    }
    creds = t.r2;
    outcome.created.push('collection key');
    log(`Created the collection key "${name}" (token id ${t.id}) and stored it in your OS keychain (service ${KEYCHAIN_SERVICE}, account ${kcAccount}).`);
    if (kept) {
      log(
        `The key it replaced still exists in Cloudflare. At ${TOKEN_PAGE}, delete the token with id ${kept.accessKeyId}, ` +
          `and keep ${t.id}, the new one.`,
      );
    }
  } else if (kept) {
    creds = kept;
    outcome.reused.push('collection key');
    log('Keeping the collection key already in your OS keychain.');
  } else {
    outcome.skipped.push('collection key');
    log('No collection key, so collect would have nothing to write with. Nothing else was set up.');
    return false;
  }

  const endpoint = r2Endpoint(account.id, j);
  if (await prompts.confirm(`Create an auditor key (read-only access to bucket ${bucket}, shown once here and not stored)?`, false)) {
    const a = await cf.createBucketToken(account.id, { name: `sf-evidence ${bucket} auditor ${at}`, bucket, jurisdiction: j, access: 'read' });
    log('Auditor key, read-only. Give these to your auditor. They are shown once and not stored anywhere:');
    log(`  Access Key ID:     ${a.r2.accessKeyId}`);
    log(`  Secret Access Key: ${a.r2.secretAccessKey}`);
    log(`  Endpoint:          ${endpoint}`);
    log(`  Bucket:            ${bucket}  (archive under ${prefix}/)`);
    outcome.created.push('auditor key');
    outcome.auditorKeyShown = true;
  } else {
    outcome.skipped.push('auditor key');
  }

  await saveConfig(deps, outcome, {
    sink: 's3',
    archive: `s3://${bucket}/${prefix}`,
    endpoint,
    region: 'auto',
    credentials: { store: 'keychain', service: KEYCHAIN_SERVICE, account: kcAccount },
  });
  await probe(deps, bucket, prefix, { endpoint, region: 'auto', custom: true }, creds, kcAccount);
  return true;
}

/** R2 off: send the user to the R2 page, wait for them, then give Cloudflare up to 20 s to catch up. */
async function ensureR2(deps: InitDeps, cf: CloudflareClient, accountId: string): Promise<void> {
  if (await cf.r2Enabled(accountId)) return;
  for (;;) {
    deps.log(`R2 is not turned on for this Cloudflare account yet. Opening ${R2_PAGE}`);
    deps.log('Turn on R2 there (Cloudflare may ask for a payment method), then come back here. Nothing has been created.');
    await deps.openUrl(R2_PAGE);
    if (!(await deps.prompts.confirm('Have you enabled R2? Check again?', true))) {
      throw new R2NotEnabledError(`R2 is not enabled on this Cloudflare account, so nothing was created. Enable it at ${R2_PAGE}, then re-run ${RERUN}.`);
    }
    for (let waited = 0; ; waited += R2_POLL_MS) {
      if (await cf.r2Enabled(accountId)) return;
      if (waited >= R2_POLL_LIMIT_MS) break;
      await deps.sleep(R2_POLL_MS);
    }
    deps.log('R2 still shows as off after 20 seconds.');
  }
}

/** Retry a call that Cloudflare can still refuse with 10042 for a few seconds after R2 is enabled. */
async function whileR2Settles(deps: InitDeps, call: () => Promise<void>): Promise<void> {
  for (let waited = 0; ; waited += R2_POLL_MS) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof R2NotEnabledError) || waited >= R2_POLL_LIMIT_MS) throw err;
    }
    await deps.sleep(R2_POLL_MS);
  }
}

async function offerLocks(
  deps: InitDeps,
  cf: CloudflareClient,
  accountId: string,
  bucket: string,
  prefix: string,
  orgId: string,
  outcome: InitOutcome,
): Promise<void> {
  deps.log('A lock rule stops anyone, you included, from deleting or overwriting archived files for the days you choose.');
  deps.log('That also means you cannot stop paying for their storage early. A Cloudflare account admin can still remove the rule.');
  deps.log('Files left by an interrupted run cannot be removed until the lock ends; they are harmless, and status reports them.');
  let days = 0;
  for (let tries = 0; tries < 3; tries++) {
    const answer = (await deps.prompts.input(`Lock org ${orgId}'s archive for how many days? (Enter = no lock)`, '')).trim();
    if (/^\d+$/.test(answer)) {
      days = Number(answer);
      break;
    }
    if (answer === '') break;
    deps.log('Enter a whole number of days, or press Enter for no lock.');
  }
  if (days <= 0) {
    deps.log('No lock rules.');
    return;
  }
  const rules = lockRulesFor(prefix, orgId, days);
  const what = rules.map((r) => `${r.prefix}*`).join(' and ');
  if (await deps.prompts.confirm(`Add two lock rules on bucket ${bucket}, keeping ${what} for ${days} days?`, false)) {
    await cf.putLockRules(accountId, bucket, deps.jurisdiction, rules);
    deps.log(`Added lock rules for org ${orgId}: ${days} days.`);
    outcome.created.push('lock rules');
  } else {
    outcome.skipped.push('lock rules');
  }
}

async function saveConfig(deps: InitDeps, outcome: InitOutcome, config: EvidenceConfig): Promise<void> {
  const current = await readExisting(deps.configPath);
  if (current && 'config' in current && isDeepStrictEqual(current.config, config)) {
    deps.log(`The config at ${deps.configPath} already says this.`);
    outcome.reused.push('config');
    return;
  }
  if (current) {
    const now = 'config' in current ? `it names a ${current.config.sink} archive at ${current.config.archive}` : `it cannot be read: ${current.error}`;
    if (!(await deps.prompts.confirm(`Replace the config at ${deps.configPath} (${now})?`, false))) {
      deps.log(`Left ${deps.configPath} as it is. collect will not use this bucket until a config names it.`);
      outcome.skipped.push('config');
      return;
    }
  }
  await writeConfig(deps.configPath, config);
  deps.log(`Wrote ${deps.configPath} (no secrets in it).`);
  outcome.created.push('config');
}

/** Write a new object under _state/ and read it back, retrying while a new key starts working. Leaves the object. */
async function probe(deps: InitDeps, bucket: string, prefix: string, ep: S3Endpoint, creds: R2Credentials, kcAccount: string): Promise<void> {
  const store = await deps.storeFor(bucket, ep, creds);
  const at = now(deps).toISOString();
  // Unique per run: a fixed key would already exist on a re-run, and putIfAbsent would prove nothing.
  const key = `${prefix}/_state/init-probe-${at.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.json`;
  const body = Buffer.from(JSON.stringify({ writtenBy: 'sf evidence init', at }));
  for (let attempt = 0; ; attempt++) {
    try {
      await store.putIfAbsent(key, body, 'application/json');
      if ((await store.get(key)) === null) throw new Error('the probe object could not be read back');
      deps.log(`Checked bucket ${bucket}: wrote and read back ${key}.`);
      return;
    } catch (err) {
      const wait = PROBE_BACKOFF_MS[attempt];
      if (wait === undefined) {
        throw new Error(
          `The collection key (token id ${creds.accessKeyId}) is in your OS keychain (service ${KEYCHAIN_SERVICE}, account ${kcAccount}), but bucket ${bucket} ` +
            `did not accept it after 30 seconds (${message(err)}). Check the bucket and the token in the Cloudflare dashboard, then re-run ${RERUN}; it keeps the existing key unless you ask for a new one.`,
        );
      }
      await deps.sleep(wait);
    }
  }
}

/** Non-interactive: check the config, the keychain entry and one read-only list call. Creates nothing. */
async function verifyExisting(deps: InitDeps, keychain: CredentialStore, outcome: InitOutcome): Promise<InitOutcome> {
  const current = await readExisting(deps.configPath);
  const config = current && 'config' in current ? current.config : undefined;
  if (!config || config.sink !== 's3' || !config.credentials || !config.endpoint) {
    throw new Error(
      `There is no s3 setup to verify at ${deps.configPath}. Run ${RERUN} in a terminal to set one up; without prompts it only verifies and creates nothing.`,
    );
  }
  const { bucket, prefix } = parseS3Uri(config.archive);
  const ref = config.credentials;
  const raw = await readKeychain(keychain, ref.service, ref.account);
  const creds = raw === null ? undefined : parseKey(raw);
  if (!creds) {
    throw new Error(`The config names the keychain entry ${ref.service} / ${ref.account}, but there is no usable key in it. Run ${RERUN} in a terminal to create one.`);
  }
  const store = await deps.storeFor(bucket, { endpoint: config.endpoint, region: config.region ?? 'auto', custom: true }, creds);
  await store.list({ prefix: prefix ? `${prefix}/` : '', maxKeys: 1 });
  deps.log(`Verified: bucket ${bucket} answers with the collection key from your OS keychain. Nothing was created.`);
  warnEnvOverride(deps);
  return { ...outcome, bucket, prefix, reused: ['bucket', 'collection key', 'config'] };
}

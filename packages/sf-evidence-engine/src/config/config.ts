import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { DEFAULT_ARCHIVE } from '../sinks/defaults.js';

export interface EvidenceConfig {
  sink: 'local' | 'git' | 's3';
  archive: string;
  endpoint?: string;
  region?: string;
  /** Names a keychain entry. The config never holds a secret. */
  credentials?: { store: 'keychain'; service: string; account: string };
}

export interface LoadedConfig {
  config: EvidenceConfig;
  path: string;
}

const SINKS = ['local', 'git', 's3'];
const SECRET_KEY = /secret|token|password/i;

const pathFor = (platform: NodeJS.Platform): typeof path.posix => (platform === 'win32' ? path.win32 : path.posix);

/** `$XDG_CONFIG_HOME/sf-evidence/config.yaml`, else `~/.config/…`; `%APPDATA%\sf-evidence\config.yaml` on Windows. */
export function userConfigPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  if (platform === 'win32') {
    const base = env.APPDATA || p.join(env.USERPROFILE || homedir(), 'AppData', 'Roaming');
    return p.join(base, 'sf-evidence', 'config.yaml');
  }
  const base = env.XDG_CONFIG_HOME || p.join(env.HOME || homedir(), '.config');
  return p.join(base, 'sf-evidence', 'config.yaml');
}

/** Discovery order, nearest first. An explicit `--config` is the caller's and goes before these. */
export function configSearchPaths(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform): string[] {
  return [pathFor(platform).join(cwd, 'sf-evidence.yaml'), userConfigPath(env, platform)];
}

export async function loadConfig(args: {
  explicitPath?: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  platform?: NodeJS.Platform;
}): Promise<LoadedConfig | null> {
  if (args.explicitPath !== undefined) {
    const loaded = await readConfig(args.explicitPath);
    if (loaded === null) throw new Error(`Config file not found: ${args.explicitPath}`);
    return loaded;
  }
  for (const candidate of configSearchPaths(args.env, args.cwd, args.platform ?? process.platform)) {
    const loaded = await readConfig(candidate);
    if (loaded !== null) return loaded;
  }
  return null;
}

async function readConfig(file: string): Promise<LoadedConfig | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Could not read config file ${file}: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new Error(`Config file ${file} is not valid YAML: ${(err as Error).message.split('\n')[0]}`);
  }
  return { config: validate(raw, file), path: file };
}

function validate(raw: unknown, file: string): EvidenceConfig {
  const fail = (why: string): Error => new Error(`Config file ${file} is invalid: ${why}.`);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw fail('expected a mapping');
  const o = raw as Record<string, unknown>;
  const sink = typeof o.sink === 'string' ? o.sink : 'local';
  if (!SINKS.includes(sink)) throw fail(`sink must be one of ${SINKS.join(', ')}`);
  if (o.archive !== undefined && typeof o.archive !== 'string') throw fail('archive must be a string');
  const config: EvidenceConfig = { sink: sink as EvidenceConfig['sink'], archive: (o.archive as string | undefined) ?? DEFAULT_ARCHIVE };
  for (const key of ['endpoint', 'region'] as const) {
    if (o[key] === undefined) continue;
    if (typeof o[key] !== 'string') throw fail(`${key} must be a string`);
    config[key] = o[key] as string;
  }
  if (o.credentials !== undefined) {
    const c = o.credentials as Record<string, unknown> | null;
    if (c === null || typeof c !== 'object' || c.store !== 'keychain' || typeof c.service !== 'string' || typeof c.account !== 'string') {
      throw fail('credentials must be { store: keychain, service, account }');
    }
    config.credentials = { store: 'keychain', service: c.service, account: c.account };
  }
  return config;
}

/** Writes the config at mode 0600. Refuses any key that looks like it holds a secret. */
export async function writeConfig(file: string, config: EvidenceConfig): Promise<void> {
  const offending = secretKeys(config);
  if (offending.length > 0) {
    throw new Error(`Refusing to write a config containing secret-looking keys (${offending.join(', ')}). The config never holds a secret.`);
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, stringify(config), { mode: 0o600 });
  // writeFile's mode applies only on creation; an existing file keeps its old one.
  await chmod(file, 0o600);
}

function secretKeys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [...(SECRET_KEY.test(k) ? [prefix + k] : []), ...secretKeys(v, `${prefix}${k}.`)]);
}

export interface ArchiveSettings {
  sink: string;
  archive: string;
  /** True when `--sink` was passed, so the config notice is not printed. */
  sinkFlagGiven: boolean;
  /** The config's endpoint and region, only for the caller to pass on to resolveSink. */
  config?: EvidenceConfig;
}

/**
 * Flag > config > default for `--sink` and `--archive`. (Endpoint and region take the
 * environment first; see resolveSink.) The config's archive applies only when the sink in
 * effect is the config's own: `--sink local` against a config naming an s3 archive must not
 * inherit that s3:// root.
 */
export function resolveArchiveSettings(args: {
  flags: { sink?: string; archive?: string };
  loaded: LoadedConfig | null;
}): ArchiveSettings {
  const { flags, loaded } = args;
  const config = loaded?.config;
  const sink = flags.sink ?? config?.sink ?? 'local';
  const archive = flags.archive ?? (config && sink === config.sink ? config.archive : undefined) ?? DEFAULT_ARCHIVE;
  return { sink, archive, sinkFlagGiven: flags.sink !== undefined, ...(config ? { config } : {}) };
}

/** The one-line notice naming where the settings came from; null when `--sink` decided them. */
export function describeConfigChoice(loaded: LoadedConfig | null, sinkFlagGiven: boolean, archive: string): string | null {
  if (sinkFlagGiven) return null;
  if (loaded === null) return `no config: local archive at ${archive}`;
  return `using config ${loaded.path}: ${loaded.config.sink} archive ${archive}`;
}

export interface CommandSettings extends ArchiveSettings {
  loaded: LoadedConfig | null;
  /** The notice to print, or null (a `--sink` was given). The caller suppresses it under --json. */
  notice: string | null;
}

/**
 * What every command does first: find the config (`--config`, then ./sf-evidence.yaml, then the
 * user file), then settle `--sink` and `--archive` against it. Throws a plain Error for a
 * `--config` that is missing or a file that is malformed; the command makes it a usage error.
 */
export async function loadCommandSettings(
  flags: { sink?: string; archive?: string; config?: string },
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<CommandSettings> {
  const loaded = await loadConfig({ explicitPath: flags.config, env, cwd });
  const settings = resolveArchiveSettings({ flags, loaded });
  return { ...settings, loaded, notice: describeConfigChoice(loaded, settings.sinkFlagGiven, settings.archive) };
}

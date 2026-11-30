import { SfError } from '@salesforce/core';
import { EXIT, loadCommandSettings, type CommandSettings, type SinkResolveDeps } from '@cclabsnz/sf-evidence-engine';
import { loadKeychainStore } from './keychain.js';

/**
 * `--sink`, `--archive` and the config file settled into one answer, with the "which config did
 * this use" notice printed unless `--json` is on (stdout is then the JSON document alone).
 * A missing `--config` file or a malformed config is a usage error naming the path.
 */
export async function commandSettings(
  cmd: { jsonEnabled(): boolean; log(message: string): void },
  flags: { sink?: string; archive?: string; config?: string },
): Promise<CommandSettings> {
  let settings: CommandSettings;
  try {
    settings = await loadCommandSettings(flags);
  } catch (err) {
    throw new SfError((err as Error).message, 'ConfigUsageError', [], EXIT.USAGE);
  }
  if (settings.notice !== null && !cmd.jsonEnabled()) cmd.log(settings.notice);
  return settings;
}

/**
 * What `resolveSink` needs from the settings: the config, and the OS-keychain store when an s3
 * sink is in use. The native keychain module is loaded only then; local and git never need it.
 */
export async function sinkDeps(settings: CommandSettings): Promise<SinkResolveDeps> {
  const s3 = settings.sink.split(',').some((id) => id.trim() === 's3');
  return { config: settings.config, credentialStore: s3 ? await loadKeychainStore() : undefined };
}

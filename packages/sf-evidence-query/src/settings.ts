import { SfError } from '@salesforce/core';
import { EXIT, loadCommandSettings, type CommandSettings } from '@cclabsnz/sf-evidence-engine';

/**
 * `--sink`, `--archive` and the config file settled into one answer, with the "which config did
 * this use" notice printed to stderr unless `--json` is on: query's stdout is its data (table, csv,
 * json, ndjson), so a notice there would corrupt a pipeline.
 * A missing `--config` file or a malformed config is a usage error naming the path.
 */
export async function commandSettings(
  cmd: { jsonEnabled(): boolean; logToStderr(message: string): void },
  flags: { sink?: string; archive?: string; config?: string },
): Promise<CommandSettings> {
  let settings: CommandSettings;
  try {
    settings = await loadCommandSettings(flags);
  } catch (err) {
    throw new SfError((err as Error).message, 'QueryUsageError', [], EXIT.USAGE);
  }
  if (settings.notice !== null && !cmd.jsonEnabled()) cmd.logToStderr(settings.notice);
  return settings;
}

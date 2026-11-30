import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import { AuthInfo, ConfigAggregator, OrgConfigProperties, StateAggregator } from '@salesforce/core';
import input from '@inquirer/input';
import { createCloudflareClient, type R2Jurisdiction } from '@cclabsnz/sf-core/cloudflare';
import { createS3ObjectStore } from '@cclabsnz/sf-core/storage';
import { EXIT, userConfigPath, type CredentialStore } from '@cclabsnz/sf-evidence-engine';
import { runInitS3, type InitOutcome } from '../../lib/initFlow.js';
import { loadKeychainStore } from '../../lib/keychain.js';

/** The user is in the Cloudflare dashboard while a prompt waits; SfCommand's 10 s / 60 s defaults would answer for them. */
const PROMPT_MS = 24 * 60 * 60 * 1000;

/** Opens a URL in the default browser without a shell. Failure is ignored: the flow has already printed the URL. */
function openInBrowser(url: string): Promise<void> {
  const [cmd, args]: [string, string[]] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['explorer.exe', [url]] : ['xdg-open', [url]];
  return new Promise((resolve) => {
    execFile(cmd, args, () => resolve());
  });
}

export default class EvidenceInit extends SfCommand<InitOutcome> {
  public static readonly summary = 'Set up a Cloudflare R2 archive: bucket, scoped key in your OS keychain, and config';

  public static readonly description = `Walks you through storing the archive in Cloudflare R2, in your own Cloudflare account.
You create one temporary bootstrap token in the Cloudflare dashboard and paste it; init then,
asking yes or no before each item, creates the bucket, optionally adds lock rules, creates a
collection key that can only read and write objects in that bucket, stores it in your OS
keychain, writes a config file with no secrets in it, checks the bucket, and offers to delete
the bootstrap token. After that, sf evidence collect needs no flags or environment variables.

The bootstrap token is held in memory only: it is never written to disk, the config, the
keychain, logs, --json output or error text. init is the only command that contacts api.cloudflare.com.
It reads --target-org (or the sf default org) from local sf auth only and does not contact
the org.

With --no-prompt, or without a terminal, init verifies the existing setup and creates nothing.`;

  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> --sink s3',
    '<%= config.bin %> <%= command.id %> --sink s3 --target-org prod --jurisdiction eu',
    '<%= config.bin %> <%= command.id %> --sink s3 --no-prompt --json',
  ];

  public static readonly flags = {
    sink: Flags.string({
      summary: 'Sink to set up. Only s3 (Cloudflare R2) is supported.',
      required: true,
      helpValue: 's3',
    }),
    jurisdiction: Flags.string({
      summary: 'R2 jurisdiction for the bucket.',
      options: ['default', 'eu', 'fedramp'],
      default: 'default',
    }),
    bucket: Flags.string({ summary: 'Bucket name to offer.', default: 'sf-evidence' }),
    prefix: Flags.string({ summary: 'Folder inside the bucket that holds the archive.', default: 'sf-evidence' }),
    config: Flags.string({
      summary: 'Where to write the config. Defaults to the user config file (~/.config/sf-evidence/config.yaml).',
      helpValue: '<path>',
    }),
    // Not Flags.optionalOrg(): that creates a Connection, which asks the org for its API version.
    'target-org': Flags.string({
      char: 'o',
      summary: 'Org whose archive gets lock rules. Defaults to the sf default org.',
      helpValue: '<alias or username>',
    }),
    'no-prompt': Flags.boolean({
      summary: 'Verify the existing setup only: no prompts, nothing created.',
      default: false,
    }),
  };

  public async run(): Promise<InitOutcome> {
    const { flags } = await this.parse(EvidenceInit);
    if (flags.sink !== 's3') {
      this.error('init is available for --sink s3 only. The local and git sinks need no setup: pass --sink and --archive to collect.', {
        exit: EXIT.USAGE,
      });
    }
    if (this.jsonEnabled() && !flags['no-prompt']) {
      this.error('--json needs --no-prompt: init asks questions, and with --json the output must be the JSON document alone.', {
        exit: EXIT.USAGE,
      });
    }
    const interactive = !flags['no-prompt'] && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive && !flags['no-prompt']) this.log('No terminal, so init only verifies the existing setup and creates nothing.');

    return runInitS3({
      prompts: {
        secret: (message) => this.secretPrompt({ message, ms: PROMPT_MS }),
        confirm: (message, defaultAnswer) => this.confirm({ message, defaultAnswer, ms: PROMPT_MS }),
        input: (message, def) => input({ message, default: def }),
      },
      openUrl: openInBrowser,
      log: (line) => this.log(line),
      warn: (line) => this.warn(line),
      cloudflare: (token) => createCloudflareClient(token),
      credentialStore: await this.loadCredentialStore(),
      storeFor: (bucket, ep, creds) => createS3ObjectStore(bucket, ep, { credentials: creds }),
      orgId: interactive ? await this.orgId(flags['target-org']) : undefined,
      jurisdiction: flags.jurisdiction as R2Jurisdiction,
      bucket: flags.bucket,
      prefix: flags.prefix,
      configPath: flags.config ?? userConfigPath(process.env, process.platform),
      sleep: (ms) => sleep(ms),
      interactive,
      env: process.env,
    });
  }

  /** The OS keychain, or undefined when it cannot be loaded. A seam, so tests never depend on the native keyring. */
  protected loadCredentialStore(): Promise<CredentialStore | undefined> {
    return loadKeychainStore();
  }

  /** The org id from local sf auth: `--target-org`, else the sf default org. No network. */
  private async orgId(flag: string | undefined): Promise<string | undefined> {
    let target = flag;
    try {
      target ??= (await ConfigAggregator.create()).getPropertyValue<string>(OrgConfigProperties.TARGET_ORG) ?? undefined;
      if (!target) return undefined;
      const username = (await StateAggregator.getInstance()).aliases.resolveUsername(target);
      const orgId = (await AuthInfo.create({ username })).getFields().orgId;
      if (orgId) return orgId;
    } catch (err) {
      if (flag) {
        this.error(`Could not read the org ${flag} from sf auth: ${(err as Error).message}. Log in with sf org login web, or leave out --target-org.`, {
          exit: EXIT.USAGE,
        });
      }
      return undefined;
    }
    if (flag) this.error(`sf auth has no org id for ${flag}. Log in with sf org login web, or leave out --target-org.`, { exit: EXIT.USAGE });
    return undefined;
  }
}

// `sf evidence init` as a command: the flag checks that must refuse before any prompt, and the
// non-interactive path, which verifies and never contacts Cloudflare. The flow itself is covered
// in test/unit/lib/initFlow.test.ts.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '@oclif/core';
import EvidenceInit from '../../../src/commands/evidence/init.js';

describe('sf evidence init', () => {
  let config: Config;
  let dir: string;
  let logged: string[];

  beforeAll(async () => {
    config = await Config.load({ root: process.cwd(), userPlugins: false, devPlugins: false });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-evidence-init-cmd-'));
    logged = [];
  });

  afterEach(async () => {
    delete process.exitCode;
    await rm(dir, { recursive: true, force: true });
  });

  function make(argv: string[]): EvidenceInit {
    const cmd = new EvidenceInit(argv, config);
    (cmd as unknown as { log: (m?: string) => void }).log = (m = '') => {
      logged.push(m);
    };
    return cmd;
  }

  const exitOf = (err: unknown): number | undefined => (err as { oclif?: { exit?: number } }).oclif?.exit;

  it('refuses a sink other than s3 with exit 2', async () => {
    const err = await make(['--sink', 'local']).run().catch((e: unknown) => e);
    expect((err as Error).message).toContain('init is available for --sink s3 only');
    expect(exitOf(err)).toBe(2);
  });

  it('refuses --json without --no-prompt with exit 2', async () => {
    const err = await make(['--sink', 's3', '--json']).run().catch((e: unknown) => e);
    expect((err as Error).message).toContain('--no-prompt');
    expect(exitOf(err)).toBe(2);
  });

  it('--no-prompt with no config verifies only and says how to set up', async () => {
    const err = await make(['--sink', 's3', '--no-prompt', '--config', join(dir, 'config.yaml')])
      .run()
      .catch((e: unknown) => e);
    expect((err as Error).message).toContain('sf evidence init --sink s3');
  });
});

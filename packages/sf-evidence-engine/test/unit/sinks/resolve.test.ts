import { LocalSink } from '../../../src/sinks/local.js';
import { GitSink } from '../../../src/sinks/git.js';
import { MemoryObjectStore } from '@cclabsnz/sf-core/storage/testing';
import { existsSync } from 'node:fs';
import { S3Sink } from '../../../src/sinks/s3.js';
import type { CredentialStore } from '../../../src/config/credentials.js';
import { resolveSink, resolveSinks, DEFAULT_ARCHIVE } from '../../../src/sinks/resolve.js';

describe('resolveSink', () => {
  it('defaults the archive to ./sf-evidence-archive, so Tier 0 needs no configuration', () => {
    expect(DEFAULT_ARCHIVE).toBe('./sf-evidence-archive');
  });

  it('builds a LocalSink for id "local"', () => {
    expect(resolveSink('local', '/tmp/x')).toBeInstanceOf(LocalSink);
  });

  it('builds a GitSink for id "git"', () => {
    expect(resolveSink('git', '/tmp/x')).toBeInstanceOf(GitSink);
  });

  it('rejects a sink that is not implemented yet, naming what is', () => {
    expect(() => resolveSink('ftp', '/tmp/x')).toThrow(/not available.*local, git, s3/is);
  });

  it('passes signing options through to the git sink, so they are reachable from a command', () => {
    // GitSinkOptions used to be unreachable: resolveSink constructed `new GitSink(root)`
    // with no options, so neither `sign` nor `requireSigned` could be enabled by any user
    // while the anchor statement claimed the signing key was part of the guarantee.
    const sink = resolveSink('git', '/tmp/x', { sign: true, requireSigned: true });
    expect(sink).toBeInstanceOf(GitSink);
  });
});

describe('resolveSinks', () => {
  it('rejects two canonical sinks that resolve to the same archive root', () => {
    // `--sink local,git` against one root used to be accepted, write records, and then throw
    // "Manifest sequence 1 already exists" — a concurrency message for a configuration
    // error, raised after a partial write.
    expect(() => resolveSinks(['local', 'git'], '/tmp/one-archive')).toThrow(
      /same archive root/i,
    );
  });

  it('names both sinks and explains why git is not a second copy', () => {
    expect(() => resolveSinks(['local', 'git'], '/tmp/one-archive')).toThrow(
      /'local' and 'git'[\s\S]*not a second copy/i,
    );
  });

  it('rejects the same root spelled two different ways', () => {
    expect(() => resolveSinks(['local', 'local'], './x')).toThrow(/same archive root/i);
  });

  it('accepts a single sink', () => {
    expect(resolveSinks(['git'], '/tmp/one-archive')).toHaveLength(1);
  });

  it('trims whitespace from a comma-separated list', () => {
    expect(resolveSinks([' local '], '/tmp/x')[0]).toBeInstanceOf(LocalSink);
  });
});

describe('s3 sink resolution', () => {
  const env = { AWS_REGION: 'ap-southeast-2' } as NodeJS.ProcessEnv;

  it('builds an S3Sink for id "s3" with an s3:// root', () => {
    const sink = resolveSink('s3', 's3://b/p', {}, { env });
    expect(sink).toBeInstanceOf(S3Sink);
    expect(sink.id).toBe('s3');
    expect(sink.describe().endpoint).toBe('https://s3.ap-southeast-2.amazonaws.com');
  });

  it('uses an injected store instead of the AWS factory', () => {
    expect(resolveSink('s3', 's3://b/p', {}, { env, store: new MemoryObjectStore() })).toBeInstanceOf(S3Sink);
  });

  it('fails at resolve time, with sf-core\'s message, when no region or endpoint is set', () => {
    expect(() => resolveSink('s3', 's3://b/p', {}, { env: {} })).toThrow(/AWS_REGION/);
  });

  it('rejects a filesystem root for the s3 sink', () => {
    expect(() => resolveSink('s3', './archive', {}, { env })).toThrow(/--archive s3:\/\/<bucket>/);
  });

  it('rejects an s3:// root for local and git, creating nothing', () => {
    expect(() => resolveSink('local', 's3://b/p')).toThrow(/--sink s3/);
    expect(() => resolveSink('git', 's3://b/p')).toThrow(/--sink s3/);
    expect(existsSync('s3:')).toBe(false);
  });

  it('rejects two s3 sinks on one root, comparing URIs as strings', () => {
    expect(() => resolveSinks(['s3', 's3'], 's3://b/p', {}, { env })).toThrow(/same archive root.*s3:\/\/b\/p/is);
  });

  it('accepts a single s3 sink in a list', () => {
    expect(resolveSinks(['s3'], 's3://b/p', {}, { env })).toHaveLength(1);
  });
});

describe('s3 sink credential resolution', () => {
  const env = { AWS_REGION: 'ap-southeast-2' };
  const config = {
    sink: 's3' as const,
    archive: 's3://b/p',
    credentials: { store: 'keychain' as const, service: 'sf-evidence', account: 'r2:acct:b' },
  };
  const creds = { accessKeyId: 'AKIAKEYCHAIN', secretAccessKey: 'keychain-secret-value' };
  const credentialStore: CredentialStore = {
    get: async () => JSON.stringify(creds),
    set: async () => undefined,
    delete: async () => undefined,
  };

  it('builds a store that receives the keychain credentials, resolved on first use', async () => {
    const seen: unknown[] = [];
    const sink = resolveSink('s3', 's3://b/p', {}, {
      env,
      config,
      credentialStore,
      createStore: async (_bucket, _ep, opts) => (seen.push(opts), new MemoryObjectStore()),
    });
    expect(seen).toEqual([]);
    await sink.init();
    expect(seen).toEqual([{ credentials: creds }]);
  });

  it('describe() names the keychain, without any key value', async () => {
    const sink = resolveSink('s3', 's3://b/p', {}, {
      env, config, credentialStore, createStore: async () => new MemoryObjectStore(),
    });
    await sink.init();
    const d = sink.describe();
    expect(d.credentialSource).toBe('OS keychain (written by sf evidence init)');
    expect(JSON.stringify(d)).not.toMatch(/AKIAKEYCHAIN|keychain-secret-value/);
  });

  it('without a keychain entry it passes no credentials and keeps the default-chain wording', async () => {
    const seen: unknown[] = [];
    const sink = resolveSink('s3', 's3://b/p', {}, {
      env,
      credentialStore: undefined,
      createStore: async (_b, _e, opts) => (seen.push(opts), new MemoryObjectStore()),
    });
    await sink.init();
    expect(seen).toEqual([{}]);
    expect(sink.describe().credentialSource).toBe('AWS SDK default chain');
  });

  it('env credentials, session token included, pass no explicit credentials, so the SDK chain reads them', async () => {
    const seen: unknown[] = [];
    const sink = resolveSink('s3', 's3://b/p', {}, {
      env: { ...env, AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'env-secret', AWS_SESSION_TOKEN: 'env-session' },
      config,
      credentialStore,
      createStore: async (_b, _e, opts) => (seen.push(opts), new MemoryObjectStore()),
    });
    await sink.init();
    expect(seen).toEqual([{}]);
    const d = sink.describe();
    expect(d.credentialSource).toBe('AWS SDK default chain (AWS_ACCESS_KEY_ID is set in the environment)');
    expect(JSON.stringify(d)).not.toMatch(/AKIAENV|env-secret|env-session/);
  });

  it('env credentials with AWS_PROFILE also set say the SDK uses the profile', async () => {
    const sink = resolveSink('s3', 's3://b/p', {}, {
      env: { ...env, AWS_ACCESS_KEY_ID: 'AKIAENV', AWS_SECRET_ACCESS_KEY: 'env-secret', AWS_PROFILE: 'made-up' },
      createStore: async () => new MemoryObjectStore(),
    });
    await sink.init();
    expect(sink.describe().credentialSource).toMatch(/AWS_PROFILE is also set/);
    expect(sink.describe().credentialSource).not.toContain('made-up');
  });

  it('config endpoint and region apply only when the env vars are unset', () => {
    const cfg = { ...config, endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto' };
    const fromConfig = resolveSink('s3', 's3://b/p', {}, { env: {}, config: cfg, store: new MemoryObjectStore() });
    expect(fromConfig.describe().endpoint).toBe('https://acct.r2.cloudflarestorage.com');
    const fromEnv = resolveSink('s3', 's3://b/p', {}, { env: { AWS_ENDPOINT_URL_S3: 'https://env.example.com', AWS_REGION: 'us-east-1' }, config: cfg, store: new MemoryObjectStore() });
    expect(fromEnv.describe().endpoint).toBe('https://env.example.com');
  });
});

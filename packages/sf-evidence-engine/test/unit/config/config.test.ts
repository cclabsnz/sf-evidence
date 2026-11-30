import { mkdtemp, mkdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configSearchPaths,
  describeConfigChoice,
  loadConfig,
  resolveArchiveSettings,
  userConfigPath,
  writeConfig,
  type EvidenceConfig,
} from '../../../src/config/config.js';

const S3_CONFIG: EvidenceConfig = { sink: 's3', archive: 's3://sf-evidence/sf-evidence' };

async function dirs(): Promise<{ home: string; cwd: string; env: NodeJS.ProcessEnv }> {
  const root = await mkdtemp(join(tmpdir(), 'sfe-config-'));
  const home = join(root, 'xdg');
  const cwd = join(root, 'work');
  await mkdir(join(home, 'sf-evidence'), { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { home, cwd, env: { XDG_CONFIG_HOME: home } };
}

describe('userConfigPath / configSearchPaths', () => {
  it('honours XDG_CONFIG_HOME', () => {
    expect(userConfigPath({ XDG_CONFIG_HOME: '/x' }, 'linux')).toBe('/x/sf-evidence/config.yaml');
  });

  it('defaults to ~/.config/sf-evidence/config.yaml', () => {
    expect(userConfigPath({ HOME: '/home/a' }, 'linux')).toBe('/home/a/.config/sf-evidence/config.yaml');
  });

  it('uses %APPDATA%\\sf-evidence\\config.yaml on win32', () => {
    expect(userConfigPath({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32')).toBe(
      'C:\\Users\\a\\AppData\\Roaming\\sf-evidence\\config.yaml',
    );
  });

  it('searches ./sf-evidence.yaml, then the user path', () => {
    expect(configSearchPaths({ XDG_CONFIG_HOME: '/x' }, '/work', 'linux')).toEqual([
      '/work/sf-evidence.yaml',
      '/x/sf-evidence/config.yaml',
    ]);
  });
});

describe('loadConfig', () => {
  it('returns null when nothing is found', async () => {
    const { cwd, env } = await dirs();
    expect(await loadConfig({ env, cwd })).toBeNull();
  });

  it('the cwd file beats the user file', async () => {
    const { home, cwd, env } = await dirs();
    await writeFile(join(home, 'sf-evidence', 'config.yaml'), 'sink: s3\narchive: s3://user/p\n');
    await writeFile(join(cwd, 'sf-evidence.yaml'), 'sink: git\narchive: ./here\n');
    const loaded = await loadConfig({ env, cwd });
    expect(loaded?.path).toBe(join(cwd, 'sf-evidence.yaml'));
    expect(loaded?.config).toMatchObject({ sink: 'git', archive: './here' });
  });

  it('explicitPath beats both, and a missing explicitPath throws naming it', async () => {
    const { home, cwd, env } = await dirs();
    await writeFile(join(home, 'sf-evidence', 'config.yaml'), 'sink: s3\narchive: s3://user/p\n');
    await writeFile(join(cwd, 'sf-evidence.yaml'), 'sink: git\narchive: ./here\n');
    const explicit = join(cwd, 'other.yaml');
    await writeFile(explicit, 'sink: local\narchive: ./o\n');
    expect((await loadConfig({ env, cwd, explicitPath: explicit }))?.config.sink).toBe('local');
    await expect(loadConfig({ env, cwd, explicitPath: join(cwd, 'nope.yaml') })).rejects.toThrow(/nope\.yaml/);
  });

  it('malformed YAML throws, naming the path', async () => {
    const { cwd, env } = await dirs();
    const p = join(cwd, 'sf-evidence.yaml');
    await writeFile(p, 'sink: [unterminated\n');
    await expect(loadConfig({ env, cwd })).rejects.toThrow(p);
  });

  it('an unknown sink throws, naming the path', async () => {
    const { cwd, env } = await dirs();
    const p = join(cwd, 'sf-evidence.yaml');
    await writeFile(p, 'sink: ftp\narchive: ./x\n');
    await expect(loadConfig({ env, cwd })).rejects.toThrow(p);
  });

  it('finds a user-level file with cwd elsewhere, and says which config it used (Review Focus 4)', async () => {
    const { home, cwd, env } = await dirs();
    const p = join(home, 'sf-evidence', 'config.yaml');
    await writeFile(p, 'sink: s3\narchive: s3://sf-evidence/sf-evidence\nregion: auto\n');
    const loaded = await loadConfig({ env, cwd });
    expect(loaded?.path).toBe(p);
    expect(describeConfigChoice(loaded, false, 's3://sf-evidence/sf-evidence')).toBe(
      `using config ${p}: s3 archive s3://sf-evidence/sf-evidence`,
    );
  });
});

describe('describeConfigChoice', () => {
  it('is null when --sink was given', () => {
    expect(describeConfigChoice(null, true, './a')).toBeNull();
  });

  it('names the local archive when no config exists', () => {
    expect(describeConfigChoice(null, false, './sf-evidence-archive')).toBe(
      'no config: local archive at ./sf-evidence-archive',
    );
  });
});

describe('writeConfig', () => {
  it('writes mode 0600, creating parent directories', async () => {
    const { cwd } = await dirs();
    const p = join(cwd, 'a', 'b', 'config.yaml');
    await writeConfig(p, {
      ...S3_CONFIG,
      endpoint: 'https://abc.r2.cloudflarestorage.com',
      region: 'auto',
      credentials: { store: 'keychain', service: 'sf-evidence', account: 'r2:acct:sf-evidence' },
    });
    expect((await stat(p)).mode & 0o777).toBe(0o600);
    const back = await loadConfig({ env: {}, cwd, explicitPath: p });
    expect(back?.config.credentials).toEqual({ store: 'keychain', service: 'sf-evidence', account: 'r2:acct:sf-evidence' });
  });

  it.each(['secret', 'secretAccessKey', 'token', 'password'])('refuses a config carrying a %s key', async (key) => {
    const { cwd } = await dirs();
    const bad = { ...S3_CONFIG, [key]: 'x' } as unknown as EvidenceConfig;
    await expect(writeConfig(join(cwd, 'c.yaml'), bad)).rejects.toThrow(/secret/i);
  });
});

describe('resolveArchiveSettings (flag > env > config > default)', () => {
  const loaded = { path: '/c.yaml', config: S3_CONFIG };

  it('takes sink and archive from config when no flag is given', () => {
    expect(resolveArchiveSettings({ flags: {}, loaded })).toMatchObject({ sink: 's3', archive: 's3://sf-evidence/sf-evidence', sinkFlagGiven: false });
  });

  it('flags beat config, and --sink suppresses the notice', () => {
    const r = resolveArchiveSettings({ flags: { sink: 'local', archive: './x' }, loaded });
    expect(r).toMatchObject({ sink: 'local', archive: './x', sinkFlagGiven: true });
  });

  it('does not inherit the config archive when --sink names a different sink', () => {
    expect(resolveArchiveSettings({ flags: { sink: 'local' }, loaded })).toMatchObject({
      sink: 'local',
      archive: './sf-evidence-archive',
    });
  });

  it('falls back to the defaults with no config', () => {
    expect(resolveArchiveSettings({ flags: {}, loaded: null })).toMatchObject({ sink: 'local', archive: './sf-evidence-archive' });
  });
});

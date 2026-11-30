import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { collectSourceFiles } from '@cclabsnz/sf-core/testing';

/** DuckDB belongs to `@cclabsnz/sf-evidence-query` only; this plugin must stay installable without it. */
describe('plugin dependency boundary', () => {
  it('declares no @duckdb/ dependency', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    const declared = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(
      (field) => Object.keys(pkg[field] ?? {}),
    );
    expect(declared.filter((name) => name.startsWith('@duckdb/'))).toEqual([]);
  });
});

/**
 * C2: api.cloudflare.com is contacted only by `init`. The Cloudflare client may be imported by
 * the init command and its flow, and by nothing on the collect path.
 */
describe('Cloudflare client boundary', () => {
  it('only init.ts and initFlow.ts import @cclabsnz/sf-core/cloudflare', () => {
    const src = join(process.cwd(), 'src');
    const importers = collectSourceFiles(src)
      .filter((f) => /from\s+['"]@cclabsnz\/sf-core\/cloudflare['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(src, f).split('\\').join('/'))
      .sort();
    expect(importers).toEqual(['commands/evidence/init.ts', 'lib/initFlow.ts']);
  });

  it('the collect command module and everything it imports in this package never reach the cloudflare entry', () => {
    const src = join(process.cwd(), 'src');
    const seen = new Set<string>();
    const queue = [join(src, 'commands/evidence/collect.ts')];
    const offenders: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      if (/@cclabsnz\/sf-core\/cloudflare|initFlow/.test(text)) offenders.push(relative(src, file));
      for (const m of text.matchAll(/from\s+['"](\.[^'"]*)['"]/g)) {
        queue.push(resolve(dirname(file), m[1]!.replace(/\.js$/, '.ts')));
      }
    }
    // The walk must have followed real imports, or "no offenders" proves nothing.
    expect([...seen].map((f) => relative(src, f).split('\\').join('/'))).toEqual(
      expect.arrayContaining(['commands/evidence/collect.ts', 'lib/wire.ts', 'lib/settings.ts']),
    );
    expect(offenders).toEqual([]);
  });

  it('runCollect (the engine) never imports @cclabsnz/sf-core/cloudflare', () => {
    const engineSrc = resolve(process.cwd(), '../sf-evidence-engine/src');
    const importers = collectSourceFiles(engineSrc).filter((f) => /@cclabsnz\/sf-core\/cloudflare/.test(readFileSync(f, 'utf8')));
    expect(collectSourceFiles(engineSrc).some((f) => f.endsWith('pipeline/runCollect.ts'))).toBe(true);
    expect(importers).toEqual([]);
  });

  it('declares @napi-rs/keyring 2.1.2 exactly, as an optional dependency only', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    expect(pkg.optionalDependencies?.['@napi-rs/keyring']).toBe('2.1.2');
    expect(pkg.dependencies?.['@napi-rs/keyring']).toBeUndefined();
  });
});

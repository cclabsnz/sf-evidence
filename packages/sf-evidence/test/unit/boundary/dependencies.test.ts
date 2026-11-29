import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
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

  it('declares @napi-rs/keyring 2.1.2 exactly, as an optional dependency only', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    expect(pkg.optionalDependencies?.['@napi-rs/keyring']).toBe('2.1.2');
    expect(pkg.dependencies?.['@napi-rs/keyring']).toBeUndefined();
  });
});

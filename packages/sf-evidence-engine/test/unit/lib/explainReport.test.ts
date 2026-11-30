// The pure content of `explain`. The command wrapper that renders it is exercised in
// test/unit/commands/commands.test.ts.
import { buildExplanation } from '../../../src/lib/explainReport.js';
import { COLLECTORS } from '../../../src/collectors/registry.js';
import { LocalSink } from '../../../src/sinks/local.js';
import { MemoryObjectStore } from '@cclabsnz/sf-core/storage/testing';
import { resolveS3Endpoint } from '@cclabsnz/sf-core/storage';
import { S3Sink } from '../../../src/sinks/s3.js';
import { GitSink } from '../../../src/sinks/git.js';
import { foreignGitSink } from '../../fixtures/foreignGitSink.js';

describe('buildExplanation', () => {
  it('states the no-push assertion for a GitSink from another installed copy of the engine', () => {
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [foreignGitSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    expect(e.assertions.map((x) => x.claim)).toContain('No git push is performed.');
  });

  const explanation = () =>
    buildExplanation({
      sources: ['audit-trail'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });

  it('lists every query each configured collector will issue', () => {
    const e = explanation();
    const collectorQueries = e.queries.filter((q) => q.scope !== 'plugin');
    expect(collectorQueries).toHaveLength(1);
    expect(collectorQueries[0]!.object).toBe('SetupAuditTrail');
    expect(collectorQueries[0]!.soql).toContain('DelegateUser');
  });

  it('lists the org-id lookup that no collector owns, marked as plugin-level', () => {
    // `collect` issues this before any collector runs. A reviewer who audits with `explain`
    // and then watches the org's API log must not find a query this list omitted.
    const plugin = explanation().queries.filter((q) => q.scope === 'plugin');
    expect(plugin).toHaveLength(4);
    expect(plugin[0]!.soql).toBe('SELECT Id FROM Organization LIMIT 1');
    expect(plugin[0]!.object).toBe('Organization');
  });

  it('discloses the org clock read, issued by collect on every run and by doctor with --target-org', () => {
    const clock = explanation().queries.find((q) => q.soql === 'GET /services/data/');
    expect(clock?.scope).toBe('plugin');
    expect(clock?.object).not.toMatch(/doctor .*only/i);
    expect(clock?.note).toMatch(/collect/);
    expect(clock?.note).toMatch(/--target-org/);
  });

  it('lists the API budget read collect issues for an event source, with when it is issued', () => {
    const budget = explanation().queries.filter(
      (q) => q.scope === 'plugin' && q.soql === 'GET /services/data/v67.0/limits/',
    );
    expect(budget).toHaveLength(1);
    expect(budget[0]!.permission).toMatch(/View Setup and Configuration/);
    expect(budget[0]!.note).toMatch(/7 days/);
    expect(budget[0]!.note).toMatch(/DailyApiRequests/);
  });

  it('does not list the API budget read when no event source is configured', () => {
    const e = buildExplanation({
      sources: ['limits'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    expect(e.queries.filter((q) => q.scope === 'plugin' && q.soql.endsWith('/limits/'))).toEqual([]);
  });

  it('tells the reader to re-derive with pnpm, not npm', () => {
    const text = explanation().assertions.map((a) => a.mechanism).join('\n');
    expect(text).toContain('pnpm test');
    expect(text).not.toMatch(/(^|[^p])npm test/);
  });

  it('lists the limits REST read', () => {
    const e = buildExplanation({
      sources: ['limits'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    const q = e.queries.find((x) => x.object === 'limits');
    expect(q).toBeDefined();
    expect(q!.soql).toBe('GET /services/data/v67.0/limits/');
    expect(q!.scope).toBe('collector');
    expect(q!.permission).toMatch(/View Setup and Configuration/);
    expect(e.destinations[0]!.purpose).toMatch(/REST GET/);
  });

  it('names the permission each query requires', () => {
    for (const q of explanation().queries) {
      expect(q.permission.length).toBeGreaterThan(0);
    }
    expect(
      explanation().queries.find((q) => q.object === 'SetupAuditTrail')!.permission,
    ).toMatch(/View Setup and Configuration/i);
  });

  it('covers every registered collector, so none can query unannounced', () => {
    const e = buildExplanation({
      sources: Object.keys(COLLECTORS) as Array<'audit-trail' | 'limits'>,
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    expect(e.queries.length).toBeGreaterThanOrEqual(Object.keys(COLLECTORS).length);
  });

  it('builds a usable filesystem path for the git sink, not one containing prose', () => {
    // `describe().destination` used to carry a parenthetical for GitSink, so `explain --sink
    // git` printed `/tmp/archive (git repository, local commits only)/org_id=<org>/...` —
    // an invalid path, in the artifact a security reviewer reads instead of the source.
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [new GitSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    const paths = e.writes.filter((w) => w.includes('org_id=<org>'));
    expect(paths.length).toBeGreaterThan(0);
    for (const w of paths) {
      expect(w).toMatch(/^\/tmp\/archive\/org_id=<org>\//);
      expect(w).not.toContain('(');
    }
    // The prose is still shown — as its own line, not spliced into a path.
    expect(e.writes.some((w) => w.includes('git repository, local commits only'))).toBe(true);
  });

  it('lists exactly one network destination for a Tier 0 configuration', () => {
    // The whole commercial position rests on this list being short and checkable.
    const e = explanation();
    expect(e.destinations).toHaveLength(1);
    expect(e.destinations[0]!.host).toBe('example.my.salesforce.com');
    expect(e.destinations[0]!.credentialSource).toMatch(/sf CLI/i);
  });

  it('lists the archive paths it will write', () => {
    const e = explanation();
    expect(e.writes.some((w) => w.includes('/tmp/archive'))).toBe(true);
    expect(e.writes.some((w) => w.includes('_chain'))).toBe(true);
  });

  it('states the write ordering invariant', () => {
    expect(explanation().writes.join('\n')).toMatch(/records.*manifest.*head/is);
  });

  it('carries the negative assertions with the mechanism that backs each', () => {
    const a = explanation().assertions;
    expect(a.some((x) => /no DML/i.test(x.claim) && /invariant test/i.test(x.mechanism))).toBe(true);
    expect(a.some((x) => /telemetry/i.test(x.claim))).toBe(true);
    expect(a.some((x) => /infrastructure/i.test(x.claim))).toBe(true);
  });

  it('explain states the query plugin\'s sandbox and its limit', () => {
    const claim = explanation().assertions.find((x) => /sf evidence query/i.test(x.claim));
    expect(claim).toBeDefined();
    expect(claim!.claim).toBe(
      'sf evidence query (separate plugin) contacts no network destination and writes no files.',
    );
    const m = claim!.mechanism;
    expect(m).toMatch(/in-process DuckDB/);
    expect(m).toMatch(/native code/i);
    expect(m).toMatch(/static egress scan/i);
    expect(m).toMatch(/autoinstall and autoload/i);
    expect(m).toMatch(/chain-covered record files/i);
    expect(m).toMatch(/spilling is disabled/i);
    expect(m).toMatch(/configuration is locked/i);
    expect(m).toMatch(/single SELECT/i);
    expect(m).toContain('packages/sf-evidence-query/test/unit/duckdb/sandbox.test.ts');
    expect(m).toContain('INSTALL and LOAD');
    expect(m).toContain('allowed_paths');
    expect(m).toContain('enable_external_access');
    expect(m).toContain('write_log');
    expect(m).toContain('setseed');
    expect(m).toContain('neither is a source-scan guarantee');
    expect(m).toContain('packages/sf-evidence-query/test/unit/invariants/invariants.test.ts');
    expect(m).not.toMatch(/engine's own enforcement, exercised/);
    // The unreachable-by-lock query is never offered as evidence.
    expect(m).not.toMatch(/returns 0/);
  });

  it('discloses a git sink destination as local-only with no push', () => {
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [new GitSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    expect(e.destinations.every((d) => !/github|gitlab/i.test(d.host))).toBe(true);
  });

  it('does not crash on the command default placeholder instance URL', () => {
    // The default `--instance-url` shown by the command itself, 'https://<your-org>.my.
    // salesforce.com', is not a legal URL (`<`/`>`) — this is the value explain runs with
    // when invoked with no flags at all, which is the documented common case (no org
    // connection required). It must degrade to printing the raw string, not throw.
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://<your-org>.my.salesforce.com',
    });
    expect(e.destinations[0]!.host).toContain('your-org');
    // The command renders `${protocol}://${host}`; the fallback must not carry its own
    // scheme too, or the rendered line reads `https://https://<your-org>...`.
    expect(e.destinations[0]!.host).not.toMatch(/^https?:\/\//);
  });

  it('does not overclaim what the static egress guard checks', () => {
    // The guard cannot see subprocess execution (GitSink shells out to `git`), so an
    // assertion claiming the network-destination list is enforced by static analysis alone
    // would be false. The wording must own that gap rather than paper over it.
    const a = explanation().assertions;
    const netClaim = a.find((x) => /network destination/i.test(x.claim));
    expect(netClaim).toBeDefined();
    expect(netClaim!.mechanism).toMatch(/subprocess/i);
  });

  it('attributes the org destination to construction, not to iterating collectors', () => {
    // describeDestinations() never touches args.sources or any collector's describeQueries()
    // — the org entry is a static object keyed only on instanceUrl. Claiming it is "generated
    // by iterating the collectors" would hand a reviewer a guarantee the code doesn't provide
    // (a future collector reaching a different host would NOT surface here). The true, and
    // still strong, guarantee is that the SoqlClient and the RestClient are both built in
    // wire.ts from the same single Connection, so every request goes to that Connection's
    // instance URL regardless of how many collectors are configured.
    const netClaim = explanation().assertions.find((x) => /network destination/i.test(x.claim));
    expect(netClaim).toBeDefined();
    expect(netClaim!.mechanism).toMatch(/singular by construction/i);
    expect(netClaim!.mechanism).toMatch(/SoqlClient/);
    expect(netClaim!.mechanism).toMatch(/RestClient/);
    // The old wording said "the same single SoqlClient", which is false once a RestClient
    // exists: there are two clients, sharing one Connection.
    expect(netClaim!.mechanism).not.toMatch(/same single SoqlClient/i);
    expect(netClaim!.mechanism).toMatch(/same Connection/i);
    expect(netClaim!.mechanism).not.toMatch(/collector[a-z']*\s+describeQueries/i);
  });

  it('distinguishes the org guarantee (construction) from the sink guarantee (iteration)', () => {
    const netClaim = explanation().assertions.find((x) => /network destination/i.test(x.claim));
    expect(netClaim).toBeDefined();
    // Both mechanisms must be named, and named as different in kind, so a reviewer can tell
    // which guarantee they are relying on for which entry in the destination list.
    expect(netClaim!.mechanism).toMatch(/singular by construction/i);
    expect(netClaim!.mechanism).toMatch(/genuinely are generated by iterating/i);
  });

  it('enumerates GitSink\'s subcommands completely and accurately', () => {
    // GitSink actually shells out to five distinct git subcommands: rev-parse, add, commit,
    // remote, log (verified against src/sinks/git.ts). An incomplete enumeration is still
    // documentation a reviewer relies on, even where the omission has no security impact.
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [new GitSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    const pushClaim = e.assertions.find((x) => /no git push/i.test(x.claim));
    expect(pushClaim).toBeDefined();
    for (const subcommand of ['rev-parse', 'add', 'commit', 'remote', 'log']) {
      expect(pushClaim!.mechanism).toContain(subcommand);
    }
    expect(pushClaim!.mechanism).toMatch(/never.*invokes.*`git push`/i);
  });
});

describe('org destination wording', () => {
  it('says SOQL and REST both go to the one org, not SOQL only', () => {
    const e = buildExplanation({
      sources: ['audit-trail'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    expect(e.destinations[0]!.purpose).toMatch(/SOQL/);
    expect(e.destinations[0]!.purpose).toMatch(/REST/);
  });

  it('lists the LoginHistory query, with its permission, for the default sources', () => {
    const e = buildExplanation({
      sources: ['audit-trail', 'login-history'],
      sinks: [new LocalSink('/tmp/archive')],
      instanceUrl: 'https://example.my.salesforce.com',
    });
    const q = e.queries.find((x) => x.object === 'LoginHistory');
    expect(q).toBeDefined();
    expect(q!.permission).toContain('MonitorLoginHistory');
  });
});

describe('s3 sink explanation', () => {
  const sink = new S3Sink(
    { bucket: 'b', prefix: 'p' },
    { endpoint: 'https://acct123.r2.cloudflarestorage.com', region: 'auto', custom: true },
    new MemoryObjectStore(),
  );
  const e = buildExplanation({
    sources: ['audit-trail'],
    sinks: [sink],
    instanceUrl: 'https://example.my.salesforce.com',
  });

  it('prints s3:// paths under FILE WRITES', () => {
    const paths = e.writes.filter((w) => w.includes('org_id=<org>'));
    expect(paths.length).toBeGreaterThan(0);
    for (const w of paths) expect(w).toMatch(/^s3:\/\/b\/p\/org_id=<org>\//);
  });

  it('names the endpoint host with the AWS default credential chain', () => {
    const d = e.destinations.find((x) => x.host === 'acct123.r2.cloudflarestorage.com');
    expect(d).toMatchObject({ protocol: 'https', credentialSource: 'AWS SDK default chain' });
  });

  it('names the instance-metadata and container endpoints over http, and STS and SSO over https', () => {
    const imds = e.destinations.find((x) => x.host === '169.254.169.254');
    expect(imds).toMatchObject({ protocol: 'http', credentialSource: 'AWS SDK default chain' });
    expect(imds!.purpose).toMatch(/AWS_EC2_METADATA_DISABLED=true/);
    const container = e.destinations.find((x) => x.host === '169.254.170.2');
    expect(container).toMatchObject({ protocol: 'http' });
    expect(container!.purpose).toMatch(/AWS_CONTAINER_CREDENTIALS_RELATIVE_URI/);
    expect(container!.purpose).toMatch(/AWS_CONTAINER_CREDENTIALS_FULL_URI/);
    for (const host of ['sts.<region>.amazonaws.com', 'portal.sso.<region>.amazonaws.com']) {
      expect(e.destinations.find((x) => x.host === host)).toMatchObject({ protocol: 'https' });
    }
    // org + bucket + four credential destinations
    expect(e.destinations).toHaveLength(6);
  });

  it('lists the credential destinations once for two s3 sinks, and never for a non-s3 sink with an endpoint', () => {
    const two = buildExplanation({ sources: ['audit-trail'], sinks: [sink, sink], instanceUrl: 'https://x.my.salesforce.com' });
    expect(two.destinations.filter((x) => x.host === '169.254.169.254')).toHaveLength(1);
    const other = {
      ...new LocalSink('/tmp/a'),
      describe: () => ({ id: 'azure', location: 'az://c', endpoint: 'https://acct.blob.core.windows.net', credentialSource: 'Azure', anchors: [] }),
    } as unknown as LocalSink;
    const x = buildExplanation({ sources: ['audit-trail'], sinks: [other], instanceUrl: 'https://x.my.salesforce.com' });
    expect(x.destinations.map((d) => d.host)).toEqual(['x.my.salesforce.com', 'acct.blob.core.windows.net']);
  });

  it('names the virtual-hosted AWS host the SDK actually contacts', () => {
    const aws = new S3Sink(
      { bucket: 'mybucket', prefix: 'p' },
      resolveS3Endpoint({ AWS_REGION: 'ap-southeast-2' }),
      new MemoryObjectStore(),
    );
    const x = buildExplanation({ sources: ['audit-trail'], sinks: [aws], instanceUrl: 'https://example.my.salesforce.com' });
    expect(x.destinations[1]).toMatchObject({ host: 'mybucket.s3.ap-southeast-2.amazonaws.com', protocol: 'https' });
    expect(x.destinations.some((d) => d.host === 's3.ap-southeast-2.amazonaws.com')).toBe(false);
  });

  it('names S3Sink.init under the no-infrastructure assertion', () => {
    const a = e.assertions.find((x) => x.claim.startsWith('No infrastructure is created'));
    expect(a!.mechanism).toContain('S3Sink.init');
  });

  it('says the only exception to no-infrastructure is interactive init, item by item', () => {
    const a = e.assertions.find((x) => x.claim.startsWith('No infrastructure is created'));
    expect(a!.claim).toMatch(/interactive/i);
    expect(a!.claim).toMatch(/sf evidence init/);
    expect(a!.mechanism).toMatch(/yes or no|asks/i);
  });

  it('lists the optional read-only auditor key among what init can create', () => {
    const a = e.assertions.find((x) => x.claim.startsWith('No infrastructure is created'));
    expect(a!.mechanism).toContain('optional read-only auditor key');
    expect(e.initOnlyDestinations[0]!.purpose).toContain('optional read-only auditor key');
  });

  it('falls back to the location when the endpoint is not a URL', () => {
    const odd = new S3Sink(
      { bucket: 'b', prefix: 'p' },
      { endpoint: 'not a url', region: 'auto', custom: true },
      new MemoryObjectStore(),
    );
    const x = buildExplanation({ sources: ['audit-trail'], sinks: [odd], instanceUrl: 'https://example.my.salesforce.com' });
    expect(x.destinations.some((d) => d.host === 's3://b/p')).toBe(true);
  });

  describe('destinations during init only (C2)', () => {
    const build = (sinks: Parameters<typeof buildExplanation>[0]['sinks']) =>
      buildExplanation({ sources: ['audit-trail'], sinks, instanceUrl: 'https://example.my.salesforce.com' });

    it('lists api.cloudflare.com under initOnlyDestinations, with the bootstrap token held in memory', () => {
      const d = build([new LocalSink('/tmp/archive')]).initOnlyDestinations;
      expect(d).toHaveLength(1);
      expect(d[0]).toMatchObject({ host: 'api.cloudflare.com', protocol: 'https' });
      expect(d[0]!.credentialSource).toMatch(/bootstrap token/i);
      expect(d[0]!.credentialSource).toMatch(/memory/i);
      expect(d[0]!.credentialSource).toMatch(/never written/i);
      expect(d[0]!.credentialSource).toMatch(/error text/i);
    });

    it('never lists api.cloudflare.com among the destinations of any sink configuration', () => {
      const store = new MemoryObjectStore();
      const s3 = new S3Sink({ bucket: 'b', prefix: 'p' }, resolveS3Endpoint({ AWS_ENDPOINT_URL_S3: 'https://acct123.r2.cloudflarestorage.com' }), store);
      for (const sinks of [[new LocalSink('/tmp/a')], [new GitSink('/tmp/a', {})], [s3]]) {
        expect(build(sinks).destinations.map((x) => x.host)).not.toContain('api.cloudflare.com');
      }
    });

    it('lists the same init-only destination whatever the sink', () => {
      expect(build([new LocalSink('/tmp/a')]).initOnlyDestinations).toEqual(build([new GitSink('/tmp/a', {})]).initOnlyDestinations);
    });

    it('carries no credential value', () => {
      expect(JSON.stringify(build([new LocalSink('/tmp/a')]).initOnlyDestinations)).not.toMatch(/[0-9a-f]{32}|secret|AKIA/i);
    });
  });
});

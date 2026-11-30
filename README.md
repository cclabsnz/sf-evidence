# sf-evidence

Salesforce deletes Setup Audit Trail records after 180 days. sf-evidence copies them out
before that happens, into a hash-chained archive you own and can verify without us.

It's a read-only `sf` CLI plugin. It needs **View Setup and Configuration**, **Monitor Login History** and **API
Enabled**, and nothing else: no View All Data, no Modify All Data. It runs no DML, sends no
telemetry, and creates no infrastructure on its own: the one exception is `sf evidence init`,
which sets up an R2 bucket in a terminal, item by item, after you answer yes to each. The
network destinations it contacts are your org and, if you keep the archive in S3 or R2 with
`--sink s3`, your bucket's endpoint and the AWS SDK's credential providers. Only `init`
contacts `api.cloudflare.com`. `sf evidence explain` prints every query, file write and network destination before you
run anything, and [`docs/security-statement.md`](docs/security-statement.md) is that output,
generated from the code.

```bash
sf plugins install @cclabsnz/sf-evidence
sf evidence collect --target-org my-org
sf evidence status  --org-id <your-org-id>
sf evidence verify  --org-id <your-org-id>
```

The first `collect` backfills the 180 days Salesforce still holds. Every run after that adds
only what's new. `status` tells you whether anything is missing and how long until Salesforce
destroys it. `verify` checks the chain, and says what that check does and does not prove.

## Keep it running

One run is a snapshot, and the 180-day clock keeps going.
[Run sf-evidence on a schedule](docs/run-on-a-schedule.md) sets it up on GitHub Actions,
Azure Pipelines or cron in about 30 minutes. It uses a read-only integration user, JWT auth,
and a private git repository with branch protection, all in your accounts. The job fails only
when someone has to act. The most important case is `status` reporting that uncollected data
is close to being deleted.

## What's in this release

| | |
|---|---|
| Sources | `audit-trail` (Setup Audit Trail) and `login-history` (Login History), collected by default; `limits` (org limits, sampled each run), opt in |
| Sinks | `local` filesystem, `git` (with optional signed commits), `s3` (Cloudflare R2 or any S3-compatible bucket) |
| Commands | `collect`, `status`, `verify`, `explain`, `doctor`, `init` (R2 setup), and `query` in a separate plugin |
| Format | NDJSON records, JCS + SHA-256 hash chain, Merkle root per source |

The Object Lock anchor, Parquet and rule packs are specified but not built yet.

## Store the archive in a bucket

`--sink s3 --archive s3://<bucket>/<prefix>` writes the same archive to Cloudflare R2 or
another S3-compatible bucket, so it lives in storage you control instead of a folder or git
repository. To set up R2, run `sf evidence init --sink s3`: it walks you through creating
the bucket and a key that can only touch it, keeps that key in your OS keychain, and writes
a config file with no secrets in it, so `collect` then needs no flags or environment
variables. [Store the archive on Cloudflare R2](docs/store-on-cloudflare-r2.md) covers the
steps, the manual route for CI (three environment variables) and an auditor's read-only
access. `query` can't read a bucket in place: copy it down first. The guide shows how.

## Ask the archive questions in SQL

`sf evidence query` runs SQL over the archive on your machine, through four views:
`setup_changes`, `limit_samples`, `login_history` and `records`. It's a separate plugin, so a scheduled job
that only collects never downloads DuckDB:

```bash
sf plugins install @cclabsnz/sf-evidence @cclabsnz/sf-evidence-query
sf evidence query --org-id <your-org-id> --sql "SELECT performed_by, count(*) AS n FROM setup_changes WHERE via_login_as GROUP BY ALL"
```

It contacts no org and no network, writes nothing, and reads only the record files the
hash chain covers. Its results aren't verified, so run `verify` too when the answer is
going to an auditor. [Query the archive with SQL](docs/query.md) has install notes and
six worked questions, and [`docs/query-views.md`](docs/query-views.md) lists every
column. The [plugin README](packages/sf-evidence/README.md) lists the
limitations plainly. Read them before you rely on it.

## Packages

| Package | |
|---|---|
| [`@cclabsnz/sf-evidence`](packages/sf-evidence) | The `sf evidence` plugin. Start here. |
| [`@cclabsnz/sf-evidence-query`](packages/sf-evidence-query) | `sf evidence query`: read-only SQL over the archive, in a sandboxed in-process DuckDB. |
| [`@cclabsnz/sf-evidence-engine`](packages/sf-evidence-engine) | Collectors, chain, sinks and archive reader, usable without the `sf` CLI. |

## Development

```bash
pnpm install
pnpm build
pnpm test
bash scripts/check-pack.sh   # packed plugins depend on the engine by semver, not workspace:
```

## License

Apache-2.0. Built by [CloudCounsel](https://github.com/cclabsnz).

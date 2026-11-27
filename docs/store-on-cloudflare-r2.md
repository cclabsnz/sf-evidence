# Store the archive on Cloudflare R2

With the `s3` sink, `collect` writes the archive to a bucket in your Cloudflare account
instead of a folder or a git repository. The bucket holds the same files a local archive
does, at the same paths, so `verify` checks it the same way and an auditor can read it
without touching your Salesforce org. The same steps work for any S3-compatible service;
R2 is the worked example.

One limit up front: `query` can't read a bucket in place. To run SQL over it, copy the
bucket to a folder and query the copy ([below](#query-a-bucket-archive)).

Plan on about 15 minutes. You do the Cloudflare side once.

## 1. Create the bucket yourself

sf-evidence never creates a bucket. It checks that the bucket exists and tells you what to
run if it doesn't. Create it in the Cloudflare dashboard (**R2 → Create bucket**), or with
Wrangler:

```bash
npx wrangler r2 bucket create sf-evidence
```

`sf-evidence` is an example name. Bucket names are unique per Cloudflare account, so use
whatever suits you and substitute it everywhere below.

If you skip this step, the first command fails with
`Bucket does not exist: sf-evidence` and prints this same `wrangler` command. For a
service other than R2 it prints `aws s3 mb s3://sf-evidence` instead.

## 2. Create an API token for the collector

1. In the Cloudflare dashboard go to **R2 → Manage API tokens → Create API token**.
2. Set the permission to **Object Read & Write**.
3. Under **Specify bucket(s)**, choose the one bucket from step 1. Don't use a token that
   covers every bucket in the account.
4. Create the token. The next page shows an **Access Key ID** and a **Secret Access Key**,
   and shows the secret only once. Copy both now.

These two values are `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` below. The names say
AWS because sf-evidence reads credentials through the AWS SDK's default chain, which R2
accepts. Nothing here talks to AWS's own services, but see the note on instance metadata
below.

## 3. Set the three environment variables

```bash
export AWS_ACCESS_KEY_ID=<Access Key ID from step 2>
export AWS_SECRET_ACCESS_KEY=<Secret Access Key from step 2>
export AWS_ENDPOINT_URL_S3=https://<account-id>.r2.cloudflarestorage.com
```

Replace `<account-id>` with your Cloudflare account ID. The full endpoint URL is shown at the
bottom of the confirmation page when you create the token, and on the R2 Overview page. Use
the endpoint shown for your bucket's jurisdiction: a bucket in the EU jurisdiction uses
`https://<account-id>.eu.r2.cloudflarestorage.com`, and the US and FedRAMP jurisdictions
have their own variants.

The endpoint must be `https`. `http` is accepted only for `localhost`, for testing against
a local server.

You don't need to set a region. When an endpoint is set and no region is, sf-evidence uses
`auto`, which is what R2 expects. If you do set `AWS_REGION` (or `AWS_DEFAULT_REGION`),
that value wins. `AWS_ENDPOINT_URL` also works if `AWS_ENDPOINT_URL_S3` isn't set.

### Turn off the instance-metadata fallback for scheduled jobs

```bash
export AWS_EC2_METADATA_DISABLED=true
```

Set this wherever `collect` runs unattended, such as a CI runner or a cron host. When the AWS
SDK finds no credentials in the environment, a profile, SSO, `credential_process` or a
web-identity token, it falls back to the machine's instance-metadata service at
`http://169.254.169.254`. So a misnamed secret (say `AWS_SECRET_KEY` instead of
`AWS_SECRET_ACCESS_KEY`) makes the SDK try the runner's metadata service, and on a cloud runner
that can hand it the runner's own role. With the variable set, the same mistake fails straight
away with a missing-credentials error. `sf evidence explain --sink s3` lists this endpoint, and
the container-credential, STS and SSO endpoints the SDK can also use.

## 4. Collect, status, verify

The archive location is `s3://<bucket>/<prefix>`. The prefix is optional; use one if the
bucket holds other things, or if several teams share it. Here the prefix is `acme-prod`:

```bash
sf evidence collect --target-org my-org --sink s3 --archive s3://sf-evidence/acme-prod
sf evidence status  --org-id <your-org-id> --sink s3 --archive s3://sf-evidence/acme-prod
sf evidence verify  --org-id <your-org-id> --sink s3 --archive s3://sf-evidence/acme-prod
```

Change `my-org`, `<your-org-id>`, `sf-evidence` and `acme-prod` to your own. The first
`collect` backfills about 180 days, committed in 7-day rounds with one manifest per round,
so expect about 26 manifests on a fresh prefix. Later daily runs write one.

`sf evidence doctor --sink s3 --archive s3://sf-evidence/acme-prod` checks that the
bucket answers before you rely on it, and `sf evidence explain --sink s3 --archive
s3://sf-evidence/acme-prod` lists the endpoint host and the credential providers the run
would use.

If you see `Bucket does not exist`, the name is wrong or step 1 wasn't done. If you see an
access denied error, the token isn't scoped to this bucket or doesn't have **Object Read &
Write**. If a run fails because another run wrote the next manifest first, two collectors ran at
once. Nothing is damaged: the other run's manifest stands, and the next run continues from it.

`verify` here reads from the bucket, so unlike a local `verify` it does make network
requests: to your endpoint, plus whichever AWS credential provider the SDK uses (none, when the
keys are in the environment and `AWS_EC2_METADATA_DISABLED=true` is set).

## Share the archive with an auditor

Give the auditor read access, not write access. Create a second token the same way as in
step 2, with **Object Read only** and scoped to the same bucket. Send them the Access Key
ID, the Secret Access Key, the endpoint URL, the bucket name, the prefix and the org ID.
They set the same three environment variables and run:

```bash
sf evidence verify --org-id <org-id> --sink s3 --archive s3://sf-evidence/acme-prod
```

They need the plugin and nothing else: no Salesforce login. `verify` says what the check
does and doesn't prove. A hash chain shows the archive is internally consistent. It doesn't
show that nobody with write access rewrote the whole chain, which is why the token you keep
for collection should be held by as few people as possible. Revoke the auditor's token when
the audit closes.

## Optional: bucket lock rules

R2 can refuse deletes and overwrites under a prefix for a period you choose. Add two rules.
The lock prefix is the full object key prefix, so it includes your archive prefix
(`acme-prod/` here):

- `acme-prod/org_id=<your-org-id>/source=` locks the record files.
- `acme-prod/org_id=<your-org-id>/_chain/0` locks the manifests, whose names start with
  an eight-digit sequence number (`00000001.manifest.json`).

In the dashboard, go to **R2 object storage**, open the bucket, then **Settings**. In the
**Bucket lock rules** card choose **Add rule**, enter a name, the prefix and a retention
period, and **Save changes**. With Wrangler:

```bash
npx wrangler r2 bucket lock add sf-evidence --name records --prefix 'acme-prod/org_id=<your-org-id>/source=' --retention-days 2555
npx wrangler r2 bucket lock add sf-evidence --name manifests --prefix 'acme-prod/org_id=<your-org-id>/_chain/0' --retention-days 2555
npx wrangler r2 bucket lock list sf-evidence
```

2555 days (7 years) is only an example. Pick the retention that suits your obligation.
`lock list` shows the rules now in force.

Don't lock the whole org prefix. `_chain/head.json` is the pointer to the newest manifest
and `collect` overwrites it every run, and `_state/` holds derived state that is rewritten
too. A lock on either makes the next `collect` fail. The `_chain/0` prefix matches
manifests and doesn't match `head.json`, which is why it's written that way.

A lock is not an anchor. A Cloudflare account admin can remove a lock rule and then delete
the objects, so `verify` doesn't treat R2 locks as tamper-evidence, and
`--anchor object-lock` is not available. The rules guard against an accidental delete and
against a stolen collector token. They don't protect you from the person who administers
the account.

## Query a bucket archive

`query` reads files on disk, so copy the archive first. With the AWS CLI pointed at R2:

```bash
aws s3 sync s3://sf-evidence/acme-prod ./sf-evidence-copy --endpoint-url "$AWS_ENDPOINT_URL_S3"
sf evidence query --org-id <your-org-id> --sink local --archive ./sf-evidence-copy \
  --sql "SELECT count(*) FROM setup_changes"
```

If you run `query --sink s3` you get a message with this advice instead of a result. The
copy keeps the same layout, so you can also run `verify --sink local --archive
./sf-evidence-copy` on it. See [Query the archive with SQL](query.md).

## Other S3-compatible services

Set `AWS_ENDPOINT_URL_S3` to the service's `https` endpoint and use its access keys as
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Set `AWS_REGION` if the service needs a
real region name. This is built for R2 and the S3 API; MinIO, Backblaze B2 and Catalyst
Cloud should work the same way but are untested.
<!-- TODO: confirm against a non-R2 service. -->
For AWS S3 itself, leave the endpoint unset, set `AWS_REGION`, and use any credential the
AWS SDK finds (environment variables, a profile, or an instance role).

## Run it on a schedule

[Run sf-evidence on a schedule](run-on-a-schedule.md) has an R2 section with the secrets a
scheduled job needs. Set `AWS_EC2_METADATA_DISABLED=true` there too, for the reason
[above](#turn-off-the-instance-metadata-fallback-for-scheduled-jobs).

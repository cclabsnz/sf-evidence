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
accepts. Nothing here talks to AWS.

## 3. Set the three environment variables

```bash
export AWS_ACCESS_KEY_ID=<Access Key ID from step 2>
export AWS_SECRET_ACCESS_KEY=<Secret Access Key from step 2>
export AWS_ENDPOINT_URL_S3=https://<account-id>.r2.cloudflarestorage.com
```

Replace `<account-id>` with your Cloudflare account ID. The R2 overview page in the
dashboard shows the full endpoint URL under **Account Details → S3 API**.
<!-- TODO: confirm the dashboard label for the S3 API endpoint. -->

The endpoint must be `https`. `http` is accepted only for `localhost`, for testing against
a local server.

You don't need to set a region. When an endpoint is set and no region is, sf-evidence uses
`auto`, which is what R2 expects. If you do set `AWS_REGION` (or `AWS_DEFAULT_REGION`),
that value wins. `AWS_ENDPOINT_URL` also works if `AWS_ENDPOINT_URL_S3` isn't set.

## 4. Collect, status, verify

The archive location is `s3://<bucket>/<prefix>`. The prefix is optional; use one if the
bucket holds other things, or if several teams share it. Here the prefix is `acme-prod`:

```bash
sf evidence collect --target-org my-org --sink s3 --archive s3://sf-evidence/acme-prod
sf evidence status  --org-id <your-org-id> --sink s3 --archive s3://sf-evidence/acme-prod
sf evidence verify  --org-id <your-org-id> --sink s3 --archive s3://sf-evidence/acme-prod
```

Change `my-org`, `<your-org-id>`, `sf-evidence` and `acme-prod` to your own. The first
`collect` backfills the 180 days Salesforce still holds, so expect about 26 manifests on a
fresh prefix. Later runs add one manifest per run.

`sf evidence doctor --sink s3 --archive s3://sf-evidence/acme-prod` checks that the
bucket answers before you rely on it, and `sf evidence explain --sink s3 --archive
s3://sf-evidence/acme-prod` lists the endpoint host and the credential providers the run
would use.

If you see `Bucket does not exist`, the name is wrong or step 1 wasn't done. If you see an
access denied error, the token isn't scoped to this bucket or doesn't have **Object Read &
Write**. If a run fails because another run wrote the next manifest first, two collectors ran at
once. Nothing is damaged: the other run's manifest stands, and the next run continues from it.

`verify` here reads from the bucket, so unlike a local `verify` it does make network
requests, to your endpoint only.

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

R2 can refuse deletes and overwrites under a prefix for a period you choose. Under the
bucket's **Settings → Object lock** (or bucket lock rules), add two rules. If you use a
prefix, put it first in both:

- `acme-prod/org_id=<your-org-id>/source=` locks the record files.
- `acme-prod/org_id=<your-org-id>/_chain/0` locks the manifests, whose names start with
  an eight-digit sequence number (`00000001.manifest.json`).
<!-- TODO: confirm the dashboard path and rule syntax for R2 bucket locks. -->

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
scheduled job needs.

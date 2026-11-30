# Store the archive on Cloudflare R2

With the `s3` sink, `collect` writes the archive to a bucket in your Cloudflare account
instead of a folder or a git repository. The bucket holds the same files a local archive
does, at the same paths, so `verify` checks it the same way and an auditor can read it
without touching your Salesforce org. The same steps work for any S3-compatible service;
R2 is the worked example.

`sf evidence init --sink s3` sets this up for you. You paste one
temporary token, answer yes or no to each item, and end up with a bucket, a key that can
only touch that bucket, a config file with no secrets in it, and a checked connection. After
that, `sf evidence collect` needs no flags or environment variables. [Set up with
init](#set-up-with-init) walks through it. If you can't run `init` (a CI runner, a machine
with no OS keychain), [Without init, or in CI](#without-init-or-in-ci) has the manual route.

One limit up front: `query` can't read a bucket in place. To run SQL over it, copy the
bucket to a folder and query the copy ([below](#query-a-bucket-archive)).

## Set up with init

You need a Cloudflare account, a terminal, and the `sf` CLI logged in to your Salesforce org
(only for lock rules, which are per org; `init` reads local `sf` auth and doesn't contact the
org).

### Before you start

1. **Turn on R2.** Open `https://dash.cloudflare.com/?to=/:account/r2/overview` and enable R2.
   Cloudflare may ask for a payment method. R2 has a free tier; check
   [R2 pricing](https://developers.cloudflare.com/r2/pricing/) against your own volume. If you skip this, `init` opens the same page and waits for you.
2. **Create the bootstrap token.** Open
   `https://dash.cloudflare.com/?to=/:account/api-tokens`, choose **Create Token**, then
   **Create Custom Token**, and add two permissions:
   - Account · Account API Tokens · Edit
   - Account · Workers R2 Storage · Edit

   Optionally set an expiry. A day is plenty. Create the token and copy its value. `init`
   opens the token page for you, so you can also do this step while it runs.

The bootstrap token is the only broad credential in the process, and `init` handles it
accordingly: it lives in memory, and is never written to disk, the config, the keychain,
logs, `--json` output or an error message. `init` is also the only command that contacts
`api.cloudflare.com`; `sf evidence explain` lists it under "during init only".

### Run it

```bash
sf evidence init --sink s3
```

The flags that exist:

| Flag | Meaning |
|---|---|
| `--sink s3` | Required. `s3` is the only sink `init` sets up. The local and git sinks need no setup. |
| `--jurisdiction` | `default`, `eu` or `fedramp`. Defaults to `default`. Only `default` has been tested end to end; `eu` and `fedramp` follow Cloudflare's documented pattern but are untested. |
| `--bucket` | The bucket name offered at the prompt. Defaults to `sf-evidence`. |
| `--prefix` | The folder inside the bucket that holds the archive. Defaults to `sf-evidence`. |
| `--config` | Where to write the config. Defaults to the user config file (below). |
| `--target-org`, `-o` | The org whose archive gets lock rules. Defaults to the `sf` default org. |
| `--no-prompt` | Verify the existing setup only: no prompts, nothing created. |

It asks, in this order. Each item is created only after you answer yes.

1. **Paste the bootstrap token.** Input is hidden. If the token can see more than one
   Cloudflare account, you pick one.
2. **Bucket name** and **folder (prefix)**. Bucket names are 3 to 63 lowercase letters, digits
   and hyphens, unique within your account. If R2 isn't on yet, `init` opens the R2 page here
   and waits.
3. **Create the bucket?** If it already exists in your account, `init` uses it.
4. **Lock rules.** Asked only when `init` knows your Salesforce org. Enter a number of days,
   or press Enter for none. `init` then asks again before adding two rules for that org: one
   over the record files, one over the manifests. It never locks `head.json` or `_state/`,
   which `collect` rewrites on every run.
5. **Create a collection key?** This is an R2 token that can read and write objects in this
   one bucket and nothing else in your account. It goes into your OS keychain.
6. **Create an auditor key?** Optional, read-only, scoped to the same bucket. It is shown
   once, on screen, and not stored.
7. **Write the config.** If a config already exists at that path and says something
   different, `init` asks before replacing it.
8. **Check the bucket.** `init` writes a small object under `_state/` with the new key and
   reads it back, retrying for up to 30 seconds because a new key can take a few seconds to
   start working. It leaves that object in the bucket.
9. **Delete the bootstrap token?** The default is yes. Say yes unless you plan to re-run
   `init` with it.

If you answer no to the bucket or the collection key, `init` stops there and leaves the
bootstrap token active. It says so, and tells you where to delete it.

When it finishes, collect:

```bash
sf evidence collect --target-org my-org
```

### Where things end up

`init` and the keychain have been tested on macOS. Windows and Linux are expected to work but
are untested, and so are the Windows paths below.

The collection key is in your OS keychain (Keychain on macOS, Credential Manager on Windows,
Secret Service on Linux) under service `sf-evidence`, account `r2:<account-id>:<bucket>`.
The config names that entry and holds no secret:

```yaml
sink: s3
archive: s3://sf-evidence/sf-evidence
endpoint: https://<account-id>.r2.cloudflarestorage.com
region: auto
credentials:
  store: keychain
  service: sf-evidence
  account: r2:<account-id>:sf-evidence
```

The config file is `./sf-evidence.yaml` if there is one in the current directory, otherwise
the user config: `$XDG_CONFIG_HOME/sf-evidence/config.yaml` (`~/.config/sf-evidence/config.yaml`
by default), or `%APPDATA%\sf-evidence\config.yaml` on Windows. `--config <path>` overrides
both. Every command prints which config it used, and `doctor` shows the credential source.
`init` writes the user config unless you pass `--config`; if you point it somewhere else,
pass the same `--config` to `collect`.

Credentials resolve in this order: `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the
environment, then the keychain entry the config names, then the AWS SDK's default chain. A
keychain entry that exists but can't be read is an error, not a fall-through to another
identity.

So AWS variables exported in your shell take over from the keychain key: with
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` set, `collect` uses them, and
`AWS_ENDPOINT_URL_S3` or `AWS_ENDPOINT_URL` replaces the endpoint in the config. `init` names
any of these it finds when it finishes. Unset them before running `collect` if you want the
keychain key.

### Re-running, and the non-interactive check

Run `init` again at any time. It finds the bucket and the keychain entry, keeps the existing
key unless you ask for a new one, and asks before changing anything. A replaced key's old
token still exists in Cloudflare; `init` prints its token id and tells you to delete it.
Each token `init` creates is named with the bucket and the UTC time it was made, such as
`sf-evidence <bucket> 2026-11-29T14:05Z`, so the dashboard can tell an old key from the
current one.

`sf evidence init --sink s3 --no-prompt` is a check for scripts: it reads the config and the
keychain entry, lists the bucket once with the stored key, and creates nothing. It also runs
this way when there is no terminal. `--json` requires `--no-prompt`.

### If something goes wrong

- **`R2 is not enabled on this Cloudflare account`**: turn it on at the R2 page above, then
  re-run. Nothing was created.
- **`missing the permission ...`** or a 401 or 403: the bootstrap token lacks one of the two
  permissions. Edit it in the dashboard, or create a new one, then re-run.
- **`The OS keychain is not available`**: `init` creates nothing without somewhere safe to
  put the key. Use the manual route below.
- **The bucket did not accept the key after 30 seconds**: the key is already in your
  keychain. Check the bucket in the dashboard and re-run `init`.
- **A failure after you pasted the token**: the bootstrap token is still active, and the
  message says so. Delete it in the dashboard if you won't re-run.

### What lock rules do and don't do

A lock rule stops the collection key, and you by accident, from deleting or overwriting
archived files for the days you chose. It doesn't stop an account admin. In the spike behind
this feature, a token with R2 Storage Write cleared the bucket's lock rules and deleted a
locked object straight away. That is why `verify` doesn't treat an R2 lock as an anchor and
`--anchor object-lock` isn't available. Lock rules also mean you can't stop paying for stored
files before the lock ends.

## Without init, or in CI

Use this route when `init` can't run: on a CI runner, on a machine with no OS keychain, or
for an S3-compatible service other than R2. You create the bucket and the key by hand, and
supply credentials through the environment. Environment credentials win over the keychain, so
this route also overrides an `init` setup.

The manual route takes about 15 minutes. You do the Cloudflare side once.

### 1. Create the bucket yourself

Outside `init`, sf-evidence never creates a bucket. It checks that the bucket exists and tells you what to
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

### 2. Create an API token for the collector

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

### 3. Set the three environment variables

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

#### Turn off the instance-metadata fallback for scheduled jobs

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

### 4. Collect, status, verify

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

## Optional: bucket lock rules by hand

`init` can add these for you (step 4 above). To do it yourself: R2 can refuse deletes and overwrites under a prefix for a period you choose. Add two rules.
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

A lock is not an anchor. Anyone with R2 Storage Write permission can clear a lock rule and
then delete the objects at once, so `verify` doesn't treat R2 locks as tamper-evidence, and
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

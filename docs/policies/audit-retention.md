# Audit trail retention

Status: draft for owner approval. Effective when the first real record is created in production.

## What is kept

Every action that reads, changes, shares or refuses access to a household record writes one row to
`audit.events` in the production database: when, which tenant, who acted (a staff, caregiver or
account id), what they did, which household, and a reference (a vendor subject id, a receipt, a
count). A row never holds clinical content, names, tokens or the Medicare Beneficiary Identifier
(CLAUDE.md, non-negotiable 7).

## How long

Six years from the date of each event, the documentation retention period in the HIPAA Security Rule
(45 CFR 164.316(b)(2)(i)). Nothing in the product deletes an audit row, so the working rule is
simpler: rows are kept for the life of the system, and at least six years after the last event if the
system is retired.

## How it is protected

| Control | Where | State |
| --- | --- | --- |
| Rows cannot be updated or deleted, including by the database owner role | rules in `db/migrations/0001_init.sql` | in place |
| Each row carries a hash of the row before it, per tenant, so an altered or missing row is detectable | `src/lib/db/audit-hash.ts`, written by `store/postgres.ts` | in place |
| The chain is recomputed every night; a failure fails the workflow and notifies the owner | `npm run audit:verify`, `.github/workflows/audit-verify.yml` | in place; runs once the production secret is set |
| Encryption at rest and in transit | Neon project `careshare-prod` (HIPAA enabled, under BAA) | owner to file the countersigned BAA in `docs/evidence/` |
| A copy outside the database, so losing the Neon project does not lose the trail | monthly export to an S3 bucket under Object Lock, compliance mode, retained six years past the end of the month (`npm run audit:export`, `.github/workflows/audit-export.yml`) | built; bucket and role created 2026-12-14; first run follows the production database secret |
| The application connects with a role that cannot change the schema, so it cannot drop the append-only rules | separate database role | open: next change |

Neon's own point-in-time restore covers 30 days. It protects against a bad release, not against six
years; that is what the outside copy is for.

## The outside copy

On the 2nd of each month a workflow verifies the whole chain, writes the previous month's events to
`audit/YYYY-MM/audit-events-YYYY-MM.ndjson.gz` with a manifest beside it (event counts, id range and
first and last hash per tenant, sha256 of the body), and uploads both under Object Lock. In compliance
mode nobody, including the AWS account root, can delete or shorten the retention of a sealed object
before its date. A month is exported only once it is over, and an object that exists is never
overwritten. Each month's manifest chains from the previous month's last hash, so the files can be
checked end to end without the database.

The export, like the trail, holds no clinical content. It still sits under the AWS BAA.

### One-time setup (owner)

1. In the AWS account for Vivid Solutions, accept the AWS Business Associate Addendum in AWS Artifact
   and save a copy in `docs/evidence/`.
Steps 2 to 4 are scripted: `bash scripts/aws/setup-audit-export.sh <bucket-name> [region] [aws-profile]`
shows the account, asks before changing anything, and prints the three values for step 4. What it
does, if you prefer to do it by hand:

2. Create the bucket. Object Lock can only be turned on at creation:

   ```
   aws s3api create-bucket --bucket <bucket-name> --region us-east-1 --object-lock-enabled-for-bucket
   aws s3api put-public-access-block --bucket <bucket-name> --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   ```

   Creating it this way also turns on versioning. New buckets encrypt at rest by default.
3. Add GitHub as an OIDC identity provider in IAM (`https://token.actions.githubusercontent.com`,
   audience `sts.amazonaws.com`) and create a role the workflow can assume. Trust only this
   repository's `production` environment:

   ```
   "Condition": { "StringEquals": {
     "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
     "token.actions.githubusercontent.com:sub": "repo:vchiluka/careshare.app:environment:production" } }
   ```

   Permissions, on this bucket only: `s3:ListBucket` on the bucket; `s3:PutObject`,
   `s3:PutObjectRetention` and `s3:GetObject` on `audit/*`. No delete permission.
4. Tell the workflow where to upload. Done 2026-12-15: the bucket (`vivid-careshare-audit-prod`, `us-east-1`) and
   the role (`careshare-audit-export`) are the defaults in `.github/workflows/audit-export.yml`. None
   is a secret. To point somewhere else, set `AWS_AUDIT_EXPORT_BUCKET`, `AWS_AUDIT_EXPORT_ROLE_ARN`
   and `AWS_AUDIT_EXPORT_REGION` as variables on the GitHub `production` environment; they override.
5. Run the `audit-export` workflow by hand once for a finished month and confirm the log shows
   `"mode": "COMPLIANCE"` and the retain-until date. Record the run in `docs/evidence/`.

Until the production database secret exists the workflow skips and says so.

## If the verifier fails

1. Do not deploy. Open an incident and note the tenant and `first_bad_id` from the workflow log.
2. Restore a Neon branch from before the first bad row's timestamp and run `npm run audit:verify`
   against it to confirm when the chain was last whole.
3. Compare the two to find what changed. Treat an unexplained change as a security incident under
   the incident response plan; the risk assessment decides whether it is reportable.

## Review

Owner reviews this policy yearly and after any change to the audit schema.

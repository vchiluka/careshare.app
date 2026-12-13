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
| A copy outside the database, so losing the Neon project does not lose the trail | monthly export to write-once storage | **open: destination not yet chosen** |
| The application connects with a role that can insert into `audit.events` but nothing else there | separate database role | open: follows the export decision |

Neon's own point-in-time restore covers 30 days. It protects against a bad release, not against six
years; that is what the outside copy is for.

## If the verifier fails

1. Do not deploy. Open an incident and note the tenant and `first_bad_id` from the workflow log.
2. Restore a Neon branch from before the first bad row's timestamp and run `npm run audit:verify`
   against it to confirm when the chain was last whole.
3. Compare the two to find what changed. Treat an unexplained change as a security incident under
   the incident response plan; the risk assessment decides whether it is reportable.

## Review

Owner reviews this policy yearly and after any change to the audit schema.

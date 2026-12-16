#!/usr/bin/env bash
# One-time AWS setup for the audit export (docs/policies/audit-retention.md).
#
#   bash scripts/aws/setup-audit-export.sh <bucket-name> [region] [aws-profile]
#
# Creates, in the AWS account your CLI is signed in to:
#   1. an S3 bucket with Object Lock and versioning on, public access blocked
#   2. GitHub as an OIDC identity provider (skipped if it already exists)
#   3. an IAM role that only this repository's `production` environment can assume, allowed to
#      add objects under audit/ in that bucket and read them back. No delete permission.
# Safe to re-run: each step checks before it creates. It shows the account and asks before changing
# anything. It creates no access keys and prints no secrets.
set -euo pipefail

BUCKET="${1:?usage: setup-audit-export.sh <bucket-name> [region] [aws-profile]}"
REGION="${2:-us-east-1}"
[ -n "${3:-}" ] && export AWS_PROFILE="$3"
REPO="vchiluka/careshare.app"
ROLE="careshare-audit-export"
OIDC_HOST="token.actions.githubusercontent.com"

command -v aws >/dev/null || { echo "aws CLI not found"; exit 1; }
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
WHO="$(aws sts get-caller-identity --query Arn --output text)"

cat <<PLAN
Signed in as:  $WHO
AWS account:   $ACCOUNT
Will create:   bucket  s3://$BUCKET  in $REGION, Object Lock ON (cannot be turned off later)
               OIDC provider  $OIDC_HOST  (if missing)
               role    $ROLE  (assumable only by repo:$REPO:environment:production)
PLAN
read -r -p "Is this the Vivid Solutions account, and go ahead? Type yes: " OK
[ "$OK" = "yes" ] || { echo "Nothing changed."; exit 0; }

# 1. Bucket
if aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  echo "bucket exists; checking it"
else
  if [ "$REGION" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" --object-lock-enabled-for-bucket >/dev/null
  else
    aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" --object-lock-enabled-for-bucket \
      --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  fi
  echo "bucket created"
fi
aws s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
LOCK="$(aws s3api get-object-lock-configuration --bucket "$BUCKET" --query ObjectLockConfiguration.ObjectLockEnabled --output text 2>/dev/null || true)"
[ "$LOCK" = "Enabled" ] || { echo "STOP: $BUCKET does not have Object Lock enabled. It can only be set at creation; choose a new bucket name."; exit 1; }
echo "object lock: Enabled; public access: blocked"

# 2. GitHub OIDC provider
PROVIDER_ARN="arn:aws:iam::$ACCOUNT:oidc-provider/$OIDC_HOST"
if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$PROVIDER_ARN" >/dev/null 2>&1; then
  echo "OIDC provider exists"
else
  aws iam create-open-id-connect-provider --url "https://$OIDC_HOST" --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 >/dev/null
  echo "OIDC provider created"
fi

# 3. Role
TRUST="$(cat <<JSON
{ "Version": "2012-10-17", "Statement": [ {
  "Effect": "Allow",
  "Principal": { "Federated": "$PROVIDER_ARN" },
  "Action": "sts:AssumeRoleWithWebIdentity",
  "Condition": { "StringEquals": {
    "$OIDC_HOST:aud": "sts.amazonaws.com",
    "$OIDC_HOST:sub": "repo:$REPO:environment:production" } } } ] }
JSON
)"
POLICY="$(cat <<JSON
{ "Version": "2012-10-17", "Statement": [
  { "Effect": "Allow", "Action": "s3:ListBucket", "Resource": "arn:aws:s3:::$BUCKET", "Condition": { "StringLike": { "s3:prefix": "audit/*" } } },
  { "Effect": "Allow", "Action": [ "s3:PutObject", "s3:PutObjectRetention", "s3:GetObject" ], "Resource": "arn:aws:s3:::$BUCKET/audit/*" } ] }
JSON
)"
if aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE" --policy-document "$TRUST"
  echo "role exists; trust policy refreshed"
else
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document "$TRUST" \
    --description "GitHub Actions (careshare.app, production environment) seals monthly audit exports into $BUCKET" >/dev/null
  echo "role created"
fi
aws iam put-role-policy --role-name "$ROLE" --policy-name audit-export-write-once --policy-document "$POLICY"
ROLE_ARN="$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text)"

cat <<DONE

Done. Set these three variables on the GitHub "production" environment
(Settings -> Environments -> production -> Environment variables), or with the GitHub CLI:

  gh variable set AWS_AUDIT_EXPORT_BUCKET   --env production --repo $REPO --body "$BUCKET"
  gh variable set AWS_AUDIT_EXPORT_ROLE_ARN --env production --repo $REPO --body "$ROLE_ARN"
  gh variable set AWS_AUDIT_EXPORT_REGION   --env production --repo $REPO --body "$REGION"

None of the three is a secret.
DONE

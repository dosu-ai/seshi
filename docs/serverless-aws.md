# AWS permissions for serverless mode

In [serverless mode](serverless.md), the bucket's permissions decide who can read and write what. This page has a policy to copy for each kind of person, and what to change if your setup differs.

If you use OpenTofu or Terraform, the [`members`](../deploy/tofu/aws/members) module creates these policies, with a group for each and an IAM user for each person.

## Before you copy a policy

- **Replace the bucket and prefix.** The examples use the bucket `acme-seshi` and the prefix `seshi`, which is `s3://acme-seshi/seshi`.
- **Check the names.** `${aws:username}` stands for the IAM user's name. It has to match what `seshi whoami` prints on that person's laptop, in lowercase. If it can't, [use a tag instead](#if-owners-are-not-iam-user-names).
- **Keep every prefix in `s3:ListBucket`.** Without it, S3 answers `403` instead of `404` for a file that isn't there, and Seshi can't tell a missing file from a forbidden one. If `init` says a key can't read its own folder, look at this statement first.
- **Add KMS permissions if you need them.** If the bucket uses a customer-managed key (SSE-KMS), [every policy needs one more statement](#if-the-bucket-uses-a-kms-key).

## Read everyone, write your own folder

This suits most teams. Members can search everyone's shared sessions, and write only their own.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListSessionsAndSettings",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/owners/*", "seshi/config/*", "seshi/seshi.json"]
        }
      }
    },
    {
      "Sid": "ReadMarkerSettingsAndSessions",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": [
        "arn:aws:s3:::acme-seshi/seshi/seshi.json",
        "arn:aws:s3:::acme-seshi/seshi/config/*",
        "arn:aws:s3:::acme-seshi/seshi/owners/*"
      ]
    },
    {
      "Sid": "WriteOwnFolder",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:username}/*"
    }
  ]
}
```

With this policy, the CLI hides other people's private sessions, but their key can still read them.

## Read and write only your own folder

With this policy, a member can't reach anyone else's sessions at all.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListOwnFolderAndSettings",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/owners/${aws:username}/*", "seshi/config/*", "seshi/seshi.json"]
        }
      }
    },
    {
      "Sid": "ReadMarkerAndSettings",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": [
        "arn:aws:s3:::acme-seshi/seshi/seshi.json",
        "arn:aws:s3:::acme-seshi/seshi/config/*"
      ]
    },
    {
      "Sid": "ReadAndWriteOwnFolder",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:username}/*"
    }
  ]
}
```

Search has to be limited to the person's own sessions too. `seshi init --serverless` sets `scope = "mine"` when it finds that the key can't list other folders. `seshi doctor` then says `this key reads only its own folder`.

## Admin

This allows everything under the prefix. Admins need it to set up the bucket, change shared settings, and work on other people's sessions, including deleting old versions with `--purge`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListThePrefix",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/*"]
        }
      }
    },
    {
      "Sid": "ReadAndWriteThePrefix",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/*"
    }
  ]
}
```

If your sessions are at the top of the bucket, with no prefix, leave out the `Condition`.

## If the bucket uses a KMS key

Add this statement to every policy above, with your key's ARN:

```json
{
  "Sid": "Kms",
  "Effect": "Allow",
  "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
  "Resource": "arn:aws:kms:us-east-1:111122223333:key/…"
}
```

You don't need it with S3's default encryption (SSE-S3).

## If owners are not IAM user names

`${aws:username}` works only for IAM users. If people sign in through IAM Identity Center or a role, or if owners are email addresses, use a tag:

1. Tag each user or role with `seshi-owner`, set to what `seshi whoami` prints for that person.
2. In the policy, replace `${aws:username}` with `${aws:PrincipalTag/seshi-owner}`.

The write statement then looks like this:

```json
{
  "Sid": "WriteOwnFolder",
  "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:DeleteObject"],
  "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:PrincipalTag/seshi-owner}/*"
}
```

We tested the policies above with IAM users, but not this version. Try it with one person before you roll it out.

> [!CAUTION]
> Anyone who can change their own tags can write to someone else's folder. Allow only admins to use `iam:TagUser`, `iam:TagRole`, and session tags.

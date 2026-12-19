# Serverless mode (docs/serverless.md): no server, each laptop writes its owner's folder of the
# bucket with its own key. One IAM user per member, named for their owner, in one of three groups
# whose policies are the ones docs/serverless.md shows ("Example AWS IAM policies"). The
# policies name the folder with aws:username, so a member's key writes only owners/<name>/.

data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  path   = var.prefix == "" ? "" : "${var.prefix}/"
  bucket = "arn:${data.aws_partition.current.partition}:s3:::${var.bucket}"
  # IAM's own variable, kept literal: $${…} is HCL's escape for ${…}.
  me  = "$${aws:username}"
  own = "${local.bucket}/${local.path}owners/${local.me}/*"
  kms = var.kms_key_arn == null ? [] : [{
    Sid      = "Kms"
    Effect   = "Allow"
    Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
    Resource = var.kms_key_arn
  }]

  policies = {
    # Reads everyone's sessions and the shared settings, writes and deletes only its own.
    org = [
      {
        Sid       = "List"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.bucket
        Condition = { StringLike = { "s3:prefix" = ["${local.path}owners/*", "${local.path}config/*", "${local.path}seshi.json"] } }
      },
      {
        Sid    = "Read"
        Effect = "Allow"
        Action = "s3:GetObject"
        Resource = [
          "${local.bucket}/${local.path}seshi.json",
          "${local.bucket}/${local.path}config/*",
          "${local.bucket}/${local.path}owners/*",
        ]
      },
      {
        Sid      = "WriteOwn"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = local.own
      },
    ]
    # Reads and writes only its own folder, plus the shared settings.
    own = [
      {
        Sid       = "List"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = local.bucket
        Condition = { StringLike = { "s3:prefix" = ["${local.path}owners/${local.me}/*", "${local.path}config/*", "${local.path}seshi.json"] } }
      },
      {
        Sid      = "ReadShared"
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = ["${local.bucket}/${local.path}seshi.json", "${local.bucket}/${local.path}config/*"]
      },
      {
        Sid      = "Own"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = local.own
      },
    ]
    # Everything under the prefix: `seshi init --serverless --admin`, store check, backfill, purge.
    admin = [
      merge(
        {
          Sid      = "List"
          Effect   = "Allow"
          Action   = ["s3:ListBucket", "s3:ListBucketVersions"]
          Resource = local.bucket
        },
        local.path == "" ? {} : { Condition = { StringLike = { "s3:prefix" = ["${local.path}*"] } } },
      ),
      {
        Sid      = "All"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "${local.bucket}/${local.path}*"
      },
    ]
  }
}

resource "aws_iam_group" "this" {
  for_each = local.policies
  name     = "${var.name}-${each.key}"
  path     = var.iam_path
}

resource "aws_iam_group_policy" "this" {
  for_each = local.policies
  name     = "${var.name}-${each.key}"
  group    = aws_iam_group.this[each.key].name
  policy   = jsonencode({ Version = "2012-10-17", Statement = concat(each.value, local.kms) })
}

resource "aws_iam_user" "member" {
  for_each = var.members
  name     = each.key
  path     = var.iam_path
  tags     = merge(var.tags, { "seshi-owner" = each.key })
}

resource "aws_iam_user_group_membership" "member" {
  for_each = var.members
  user     = aws_iam_user.member[each.key].name
  groups   = [aws_iam_group.this[each.value.access].name]
}

resource "aws_iam_access_key" "member" {
  for_each = var.create_access_keys ? var.members : {}
  user     = aws_iam_user.member[each.key].name
}

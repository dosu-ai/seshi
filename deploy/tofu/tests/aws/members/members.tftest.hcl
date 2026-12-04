mock_provider "aws" {
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws" }
  }
  override_data {
    target = data.aws_region.current
    values = { region = "us-east-1" }
  }
}

variables {
  bucket = "acme-seshi"
  members = {
    ops   = { access = "admin" }
    alice = {}
    bob   = { access = "own" }
  }
}

run "groups_and_users" {
  command = plan

  assert {
    condition     = aws_iam_user_group_membership.member["alice"].groups == toset(["seshi-org"])
    error_message = "a member defaults to the org group"
  }
  assert {
    condition     = aws_iam_user_group_membership.member["bob"].groups == toset(["seshi-own"])
    error_message = "access own puts a member in the own group"
  }
  assert {
    condition     = endswith(jsondecode(aws_iam_group_policy.this["org"].policy).Statement[2].Resource, "/seshi/owners/$${aws:username}/*")
    error_message = "an org member writes only their own folder, named by IAM"
  }
  assert {
    condition     = output.init_commands["alice"] == "seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --owner alice"
    error_message = "a member's init command names their owner"
  }
  assert {
    condition     = output.init_commands["ops"] == "seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --admin --owner ops"
    error_message = "an admin's init command sets up the bucket"
  }
  assert {
    condition     = length(aws_iam_access_key.member) == 0
    error_message = "no access keys unless asked"
  }
}

run "bad_owner" {
  command = plan
  variables {
    members = { Alice = {} }
  }
  expect_failures = [var.members]
}

run "bucket_region" {
  command = plan
  variables {
    bucket_region = "eu-west-1"
  }
  assert {
    condition     = output.init_commands["alice"] == "seshi init --serverless --url s3://acme-seshi/seshi --region eu-west-1 --owner alice"
    error_message = "init commands use the bucket's region"
  }
}

run "slash_prefix" {
  command = plan
  variables {
    prefix = "team/"
  }
  expect_failures = [var.prefix]
}

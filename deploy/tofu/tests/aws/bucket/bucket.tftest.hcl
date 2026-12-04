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
  name = "acme-seshi"
}

run "defaults" {
  command = plan

  assert {
    condition     = output.store_url == "s3://acme-seshi/seshi"
    error_message = "store_url names the bucket and the prefix"
  }
  assert {
    condition     = aws_s3_bucket_versioning.this.versioning_configuration[0].status == "Enabled"
    error_message = "the bucket is versioned"
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.this.block_public_policy && aws_s3_bucket_public_access_block.this.restrict_public_buckets
    error_message = "the bucket is private"
  }
  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.this.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    error_message = "objects are encrypted"
  }
  assert {
    condition     = jsondecode(aws_s3_bucket_policy.tls_only.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false"
    error_message = "plain HTTP is denied"
  }
  assert {
    condition     = jsondecode(output.server_policy_json).Statement[1].Resource == "arn:aws:s3:::acme-seshi/seshi/*"
    error_message = "the server policy is limited to the prefix"
  }
  assert {
    condition     = jsondecode(output.server_policy_json).Statement[0].Condition.StringLike["s3:prefix"] == ["seshi/*"]
    error_message = "listing is limited to the prefix"
  }
}

run "root_and_kms" {
  command = plan
  variables {
    prefix      = ""
    kms_key_arn = "arn:aws:kms:us-east-1:123456789012:key/k"
  }

  assert {
    condition     = output.store_url == "s3://acme-seshi"
    error_message = "an empty prefix is the bucket's root"
  }
  assert {
    condition     = !can(jsondecode(output.server_policy_json).Statement[0].Condition)
    error_message = "no prefix condition at the root"
  }
  assert {
    condition     = jsondecode(output.server_policy_json).Statement[2].Resource == "arn:aws:kms:us-east-1:123456789012:key/k"
    error_message = "the policy may use the KMS key"
  }
}

run "bad_name" {
  command = plan
  variables {
    name = "Acme.Seshi"
  }
  expect_failures = [var.name]
}

run "dot_segment_prefix" {
  command = plan
  variables {
    prefix = "a/../b"
  }
  expect_failures = [var.prefix]
}

run "dotted_prefix_is_fine" {
  command = plan
  variables {
    prefix = "v1.2/data"
  }
  assert {
    condition     = output.store_url == "s3://${var.name}/v1.2/data"
    error_message = "dots inside a segment are allowed"
  }
}

output "bucket" {
  description = "The bucket's name."
  value       = aws_s3_bucket.this.bucket
}

output "bucket_arn" {
  description = "The bucket's ARN."
  value       = local.bucket_arn
}

output "prefix" {
  description = "The folder seshi uses in the bucket."
  value       = var.prefix
}

output "region" {
  description = "The bucket's region."
  value       = data.aws_region.current.region
}

output "store_url" {
  description = "seshi's [store] url (SESHI_STORE__URL)."
  value       = var.prefix == "" ? "s3://${var.name}" : "s3://${var.name}/${var.prefix}"
}

output "kms_key_arn" {
  description = "The KMS key objects are encrypted with, or null for SSE-S3."
  value       = var.kms_key_arn
}

output "server_policy_json" {
  description = "An IAM policy for the seshi server (or an admin): read, write and delete everything under the prefix."
  value = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        merge(
          { Sid = "List", Effect = "Allow", Action = "s3:ListBucket", Resource = local.bucket_arn },
          local.path == "" ? {} : { Condition = { StringLike = { "s3:prefix" = ["${local.path}*"] } } },
        ),
        {
          Sid      = "ReadWrite"
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
          Resource = "${local.bucket_arn}/${local.path}*"
        },
      ],
      var.kms_key_arn == null ? [] : [{
        Sid      = "Kms"
        Effect   = "Allow"
        Action   = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource = var.kms_key_arn
      }],
    )
  })
}

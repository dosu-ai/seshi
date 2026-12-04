locals {
  store_url = var.prefix == "" ? "s3://${var.bucket}" : "s3://${var.bucket}/${var.prefix}"
}

output "groups" {
  description = "The IAM group for each access level: org, own, admin."
  value       = { for k, g in aws_iam_group.this : k => g.name }
}

output "users" {
  description = "Each member's IAM user ARN."
  value       = { for k, u in aws_iam_user.member : k => u.arn }
}

output "init_commands" {
  description = "What each member runs on their laptop, with their key in AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY. The first admin runs theirs before anyone else."
  value = {
    for name, m in var.members : name => join(" ", compact([
      "seshi init --serverless --url ${local.store_url} --region ${coalesce(var.bucket_region, data.aws_region.current.region)}",
      m.access == "admin" ? "--admin" : "",
      "--owner ${name}",
    ]))
  }
}

output "access_keys" {
  description = "Each member's access key, when create_access_keys is true. Sensitive: read with `tofu output -json access_keys`."
  sensitive   = true
  value = {
    for name, key in aws_iam_access_key.member : name => {
      access_key_id     = key.id
      secret_access_key = key.secret
    }
  }
}

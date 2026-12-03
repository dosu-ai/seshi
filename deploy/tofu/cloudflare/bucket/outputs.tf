output "bucket" {
  description = "The bucket's name."
  value       = cloudflare_r2_bucket.this.name
}

output "account_id" {
  description = "The Cloudflare account (SESHI_STORE__ACCOUNT_ID)."
  value       = var.account_id
}

output "store_url" {
  description = "seshi's [store] url (SESHI_STORE__URL)."
  value       = local.store_url
}

output "endpoint" {
  description = "The bucket's S3 endpoint for the eu and fedramp jurisdictions (SESHI_STORE__ENDPOINT); null for the default one, which seshi finds itself."
  value       = local.endpoint
}

output "access_key_id" {
  description = "The bucket token's S3 access key id (R2_ACCESS_KEY_ID), when create_token is true."
  value       = var.create_token ? cloudflare_api_token.this[0].id : null
}

output "secret_access_key" {
  description = "The bucket token's S3 secret (R2_SECRET_ACCESS_KEY): the SHA-256 of the token's value."
  sensitive   = true
  value       = var.create_token ? sha256(cloudflare_api_token.this[0].value) : null
}

# A Cloudflare R2 bucket for seshi, and an API token that can read and write only that bucket.
# R2's S3 credentials come from the token: the access key id is the token's id and the secret is
# the SHA-256 of its value (Cloudflare's R2 docs, "Get S3 API credentials from an API token").
# R2 charges no egress, which suits a server that runs outside Cloudflare (render/service).

locals {
  store_url = var.prefix == "" ? "r2://${var.name}" : "r2://${var.name}/${var.prefix}"
}

resource "cloudflare_r2_bucket" "this" {
  account_id   = var.account_id
  name         = var.name
  location     = var.location
  jurisdiction = var.jurisdiction
}

data "cloudflare_api_token_permission_groups_list" "bucket_write" {
  count = var.create_token ? 1 : 0
  name  = urlencode("Workers R2 Storage Bucket Item Write")
}

resource "cloudflare_api_token" "this" {
  count = var.create_token ? 1 : 0
  name  = "seshi ${var.name}"
  policies = [{
    effect            = "allow"
    permission_groups = [{ id = data.cloudflare_api_token_permission_groups_list.bucket_write[0].result[0].id }]
    resources = jsonencode({
      "com.cloudflare.edge.r2.bucket.${var.account_id}_${var.jurisdiction}_${cloudflare_r2_bucket.this.name}" = "*"
    })
  }]
}

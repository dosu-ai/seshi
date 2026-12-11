# seshi on Render with its sessions in Cloudflare R2: an R2 bucket and a token scoped to it, and
# the released image as a Render web service with a disk for the search index and managed TLS.
# Set CLOUDFLARE_API_TOKEN (allowed to edit R2 and create API tokens), RENDER_API_KEY and
# RENDER_OWNER_ID, copy this folder, set the variables, then: tofu init && tofu apply, and run
# the admin_init_command output once in the service's Shell.

terraform {
  required_version = ">= 1.8.0"
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    render = {
      source  = "render-oss/render"
      version = "~> 1.7"
    }
  }
}

provider "cloudflare" {}

provider "render" {}

variable "cloudflare_account_id" {
  type = string
}

variable "bucket_name" {
  description = "The R2 bucket's name, such as acme-seshi."
  type        = string
}

variable "custom_domain" {
  description = "seshi.example.com, or null for the onrender.com URL."
  type        = string
  default     = null
}

variable "environment" {
  description = "More SESHI_* settings, such as SESHI_AUTH__OIDC__ISSUER (docs/config.md)."
  type        = map(string)
  default     = {}
}

module "bucket" {
  source     = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/cloudflare/bucket?ref=v0.60.0"
  account_id = var.cloudflare_account_id
  name       = var.bucket_name
}

module "seshi" {
  source                  = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/render/service?ref=v0.60.0"
  store_url               = module.bucket.store_url
  store_account_id        = module.bucket.account_id
  store_endpoint          = module.bucket.endpoint
  store_access_key_id     = module.bucket.access_key_id
  store_secret_access_key = module.bucket.secret_access_key
  custom_domain           = var.custom_domain
  environment             = var.environment
}

output "url" {
  value = module.seshi.url
}

output "admin_init_command" {
  value = module.seshi.admin_init_command
}

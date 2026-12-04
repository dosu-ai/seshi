variable "name" {
  description = "The Render service's name."
  type        = string
  default     = "seshi"
}

variable "image" {
  description = "The seshi image, without its tag."
  type        = string
  default     = "ghcr.io/dosu-ai/seshi"
}

variable "image_tag" {
  description = "The seshi release to run. Defaults to the release this module was tagged with."
  type        = string
  default     = "0.55.0" # seshi-release
}

variable "plan" {
  description = "The Render plan. seshi wants 2 GB of memory or more: standard (1 CPU, 2 GB) or larger."
  type        = string
  default     = "standard"
}

variable "region" {
  description = "The Render region: oregon, ohio, virginia, frankfurt or singapore."
  type        = string
  default     = "virginia"
}

variable "store_url" {
  description = "seshi's [store] url (the cloudflare/bucket module's `store_url`, or an s3:// bucket)."
  type        = string
}

variable "store_account_id" {
  description = "The Cloudflare account, for an r2:// store."
  type        = string
  default     = null
}

variable "store_endpoint" {
  description = "The bucket's endpoint, when seshi cannot work it out (the cloudflare/bucket module's `endpoint` for an EU or FedRAMP bucket)."
  type        = string
  default     = null
}

variable "store_access_key_id" {
  description = "The bucket's access key id."
  type        = string
}

variable "store_secret_access_key" {
  description = "The bucket's secret access key."
  type        = string
  sensitive   = true
}

variable "disk_size_gb" {
  description = "The persistent disk at /data, where the search index lives, in GB."
  type        = number
  default     = 10
}

variable "custom_domain" {
  description = "The name laptops use (seshi.example.com). Render serves it with a certificate it manages once the DNS record points at the service. Null: the onrender.com URL."
  type        = string
  default     = null
}

variable "environment" {
  description = "More SESHI_* settings (docs/config.md), such as SESHI_AUTH__OIDC__ISSUER. The store's settings come from the store_* variables."
  type        = map(string)
  default     = {}
  validation {
    condition     = length([for k in keys(var.environment) : k if startswith(k, "SESHI_STORE__")]) == 0
    error_message = "Set the store with store_url, store_account_id and store_endpoint, not SESHI_STORE__* in environment."
  }
}

variable "secret_environment" {
  description = "More settings that are secret, such as SESHI_AUTH__OIDC__CLIENT_SECRET."
  type        = map(string)
  default     = {}
  sensitive   = true
}

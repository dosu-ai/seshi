variable "bucket" {
  description = "The bucket's name (the bucket module's `bucket`)."
  type        = string
}

variable "prefix" {
  description = "The folder seshi uses in the bucket (the bucket module's `prefix`)."
  type        = string
  default     = "seshi"
  validation {
    condition     = var.prefix == "" || (can(regex("^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$", var.prefix)) && !anytrue([for s in split("/", var.prefix) : contains([".", ".."], s)]))
    error_message = "The prefix is a path with no leading or trailing slash and no . or .. segments."
  }
}

variable "bucket_region" {
  description = "The bucket's region, for the init commands. Null: this provider's region."
  type        = string
  default     = null
}

variable "kms_key_arn" {
  description = "The bucket's KMS key, when it has one (the bucket module's `kms_key_arn`)."
  type        = string
  default     = null
}

variable "name" {
  description = "Prefix for the IAM groups' names."
  type        = string
  default     = "seshi"
}

variable "members" {
  description = <<-EOT
    The people who write sessions, by owner name: the name `seshi whoami` prints, lowercase, which
    becomes their IAM user name and their folder owners/<name>/. `access` is "org" (read everyone's
    sessions, write their own: the default), "own" (read and write only their own) or "admin"
    (everything under the prefix: `seshi store check`, `seshi redact backfill`, `seshi sessions rm --purge`, shared settings).
  EOT
  type = map(object({
    access = optional(string, "org")
  }))
  validation {
    condition     = alltrue([for name, _ in var.members : can(regex("^[a-z0-9][a-z0-9._@+-]{0,63}$", name))])
    error_message = "An owner name is lowercase, starts with a letter or digit, holds only letters, digits and . _ @ + -, and is at most 64 characters (IAM's limit)."
  }
  validation {
    condition     = alltrue([for _, m in var.members : contains(["org", "own", "admin"], m.access)])
    error_message = "access is \"org\", \"own\" or \"admin\"."
  }
}

variable "create_access_keys" {
  description = "Make an access key for each member. The secret is kept in the OpenTofu state, so encrypt the state, or leave this false and make keys in the console."
  type        = bool
  default     = false
}

variable "iam_path" {
  description = "IAM path for the users and groups."
  type        = string
  default     = "/seshi/"
}

variable "tags" {
  description = "Tags for the IAM users."
  type        = map(string)
  default     = {}
}

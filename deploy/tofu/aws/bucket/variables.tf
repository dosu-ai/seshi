variable "name" {
  description = "The S3 bucket's name. Globally unique; no dots."
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.name))
    error_message = "A bucket name is 3-63 lowercase letters, digits and dashes (no dots)."
  }
}

variable "prefix" {
  description = "The folder in the bucket seshi keeps everything under (the store URL's path). Empty for the bucket's root."
  type        = string
  default     = "seshi"
  validation {
    condition     = var.prefix == "" || (can(regex("^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$", var.prefix)) && !anytrue([for s in split("/", var.prefix) : contains([".", ".."], s)]))
    error_message = "The prefix is a path with no leading or trailing slash and no . or .. segments."
  }
}

variable "kms_key_arn" {
  description = "A customer-managed KMS key to encrypt objects with. Null: SSE-S3 (AES256)."
  type        = string
  default     = null
}

variable "noncurrent_version_days" {
  description = "Days to keep an object's old versions after it is replaced or deleted. Null keeps them forever."
  type        = number
  default     = 30
}

variable "force_destroy" {
  description = "Let `tofu destroy` delete a bucket that still holds sessions. Leave false outside tests."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags for the bucket."
  type        = map(string)
  default     = {}
}

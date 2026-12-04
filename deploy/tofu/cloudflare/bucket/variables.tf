variable "account_id" {
  description = "The Cloudflare account."
  type        = string
}

variable "name" {
  description = "The R2 bucket's name."
  type        = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.name))
    error_message = "An R2 bucket name is 3-63 lowercase letters, digits and dashes."
  }
}

variable "prefix" {
  description = "The folder in the bucket seshi keeps everything under. Empty for the bucket's root."
  type        = string
  default     = "seshi"
}

variable "location" {
  description = "A location hint: wnam, enam, weur, eeur, apac or oc. Put it near the server."
  type        = string
  default     = "enam"
}

variable "jurisdiction" {
  description = "Where objects must stay: default, eu or fedramp."
  type        = string
  default     = "default"
  validation {
    condition     = contains(["default", "eu", "fedramp"], var.jurisdiction)
    error_message = "jurisdiction is default, eu or fedramp."
  }
}

variable "create_token" {
  description = "Make an API token that can read and write only this bucket, and output its S3 keys. The token's value is kept in the OpenTofu state, so encrypt the state, or make the token in the dashboard."
  type        = bool
  default     = true
}

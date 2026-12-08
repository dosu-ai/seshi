# Serverless mode on AWS (docs/serverless.md): a bucket and one IAM user per member. No server.
# Copy this folder, set the variables, then: tofu init && tofu apply.

terraform {
  required_version = ">= 1.8.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "bucket_name" {
  description = "A globally unique bucket name, such as acme-seshi."
  type        = string
}

variable "members" {
  description = "Owner name => access (org, own or admin). Give at least one admin: they set up the bucket first."
  type        = map(object({ access = optional(string, "org") }))
}

module "bucket" {
  source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=v0.59.0"
  name   = var.bucket_name
}

module "members" {
  source      = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/members?ref=v0.59.0"
  bucket      = module.bucket.bucket
  prefix      = module.bucket.prefix
  kms_key_arn = module.bucket.kms_key_arn
  members     = var.members
}

output "store_url" {
  value = module.bucket.store_url
}

output "init_commands" {
  description = "Each member's seshi init. Give each one an access key for their IAM user (IAM console, or create_access_keys)."
  value       = module.members.init_commands
}

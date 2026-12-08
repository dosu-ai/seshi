# seshi on ECS Fargate, the reference AWS deployment: the bucket, one task behind an HTTPS load
# balancer, and the first tokens written to Secrets Manager. Copy this folder, set the
# variables, then: tofu init && tofu apply, and run the admin_init_command output once.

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

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  description = "For the load balancer."
  type        = list(string)
}

variable "private_subnet_ids" {
  description = "For the task; they need a NAT gateway."
  type        = list(string)
}

variable "domain_name" {
  description = "seshi.example.com"
  type        = string
}

variable "route53_zone_id" {
  description = "The zone domain_name is in; the certificate is validated through it."
  type        = string
}

variable "environment" {
  description = "More SESHI_* settings, such as SESHI_AUTH__OIDC__ISSUER (docs/config.md)."
  type        = map(string)
  default     = {}
}

module "bucket" {
  source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=v0.59.0"
  name   = var.bucket_name
}

resource "aws_acm_certificate" "seshi" {
  domain_name       = var.domain_name
  validation_method = "DNS"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each = { for o in aws_acm_certificate.seshi.domain_validation_options : o.domain_name => o }
  zone_id  = var.route53_zone_id
  name     = each.value.resource_record_name
  type     = each.value.resource_record_type
  records  = [each.value.resource_record_value]
  ttl      = 300
}

resource "aws_acm_certificate_validation" "seshi" {
  certificate_arn         = aws_acm_certificate.seshi.arn
  validation_record_fqdns = [for r in aws_route53_record.validation : r.fqdn]
}

module "seshi" {
  source             = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/fargate?ref=v0.59.0"
  store_url          = module.bucket.store_url
  store_policy_json  = module.bucket.server_policy_json
  vpc_id             = var.vpc_id
  public_subnet_ids  = var.public_subnet_ids
  private_subnet_ids = var.private_subnet_ids
  certificate_arn    = aws_acm_certificate_validation.seshi.certificate_arn
  domain_name        = var.domain_name
  route53_zone_id    = var.route53_zone_id
  environment        = var.environment
}

output "url" {
  value = module.seshi.url
}

output "admin_init_command" {
  value = module.seshi.admin_init_command
}

output "read_tokens_command" {
  value = module.seshi.read_tokens_command
}

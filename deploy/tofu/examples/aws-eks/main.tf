# seshi on an existing EKS cluster: the bucket, a Pod Identity role scoped to it, and the Helm
# chart with an ALB Ingress (needs the AWS Load Balancer Controller and the EBS CSI driver).
# Copy this folder, set the variables, then: tofu init && tofu apply.

terraform {
  required_version = ">= 1.8.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = ">= 2.30"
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

variable "cluster_name" {
  type = string
}

variable "bucket_name" {
  description = "A globally unique bucket name, such as acme-seshi."
  type        = string
}

variable "hostname" {
  description = "seshi.example.com"
  type        = string
}

variable "certificate_arn" {
  description = "An ACM certificate for hostname."
  type        = string
}

data "aws_eks_cluster" "this" {
  name = var.cluster_name
}

data "aws_eks_cluster_auth" "this" {
  name = var.cluster_name
}

provider "kubernetes" {
  host                   = data.aws_eks_cluster.this.endpoint
  cluster_ca_certificate = base64decode(data.aws_eks_cluster.this.certificate_authority[0].data)
  token                  = data.aws_eks_cluster_auth.this.token
}

provider "helm" {
  kubernetes = {
    host                   = data.aws_eks_cluster.this.endpoint
    cluster_ca_certificate = base64decode(data.aws_eks_cluster.this.certificate_authority[0].data)
    token                  = data.aws_eks_cluster_auth.this.token
  }
}

module "bucket" {
  source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=v0.56.0"
  name   = var.bucket_name
}

module "seshi" {
  source            = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/eks?ref=v0.56.0"
  cluster_name      = var.cluster_name
  store_url         = module.bucket.store_url
  store_policy_json = module.bucket.server_policy_json
  hostname          = var.hostname
  certificate_arn   = var.certificate_arn
}

output "url" {
  value = module.seshi.url
}

output "read_tokens_command" {
  value = module.seshi.read_tokens_command
}

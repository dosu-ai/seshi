variable "name" {
  description = "Name for the cluster, service, load balancer and roles."
  type        = string
  default     = "seshi"
}

variable "store_url" {
  description = "seshi's [store] url (the bucket module's `store_url`)."
  type        = string
}

variable "store_policy_json" {
  description = "The IAM policy that lets the server use the bucket (the bucket module's `server_policy_json`)."
  type        = string
}

variable "image" {
  description = "The seshi image, without its tag."
  type        = string
  default     = "ghcr.io/dosu-ai/seshi"
}

variable "image_tag" {
  description = "The seshi release to run. Defaults to the release this module was tagged with."
  type        = string
  default     = "0.58.0" # seshi-release
}

variable "vpc_id" {
  description = "The VPC to run in."
  type        = string
}

variable "public_subnet_ids" {
  description = "Subnets for the load balancer (two or more, in different zones)."
  type        = list(string)
}

variable "private_subnet_ids" {
  description = "Subnets for the task. They need a route out (a NAT gateway) to pull the image and reach S3, unless assign_public_ip is true."
  type        = list(string)
}

variable "assign_public_ip" {
  description = "Give the task a public IP, for subnets with no NAT gateway. The security group still admits only the load balancer."
  type        = bool
  default     = false
}

variable "certificate_arn" {
  description = "The ACM certificate for HTTPS on the load balancer. Laptops send tokens, so seshi is served over TLS only; port 80 redirects."
  type        = string
}

variable "domain_name" {
  description = "The name laptops use (seshi.example.com): the name certificate_arn is for. With route53_zone_id, an alias record is made for it."
  type        = string
}

variable "route53_zone_id" {
  description = "The Route 53 zone for domain_name. Null: point the name at `load_balancer_dns_name` yourself."
  type        = string
  default     = null
}

variable "ingress_cidrs" {
  description = "Who may reach the load balancer."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "internal" {
  description = "An internal load balancer, reachable only from the VPC (and VPN or peering)."
  type        = bool
  default     = false
}

variable "cpu" {
  description = "Task CPU units (1024 = 1 vCPU)."
  type        = number
  default     = 1024
}

variable "memory" {
  description = "Task memory, in MiB."
  type        = number
  default     = 4096
}

variable "ephemeral_storage_gib" {
  description = "The task's disk (21-200 GiB). /data, where the search index lives, is on it; a new task rebuilds the index from the bucket."
  type        = number
  default     = 50
  validation {
    condition     = var.ephemeral_storage_gib >= 21 && var.ephemeral_storage_gib <= 200
    error_message = "Fargate ephemeral storage is 21 to 200 GiB."
  }
}

variable "idle_timeout" {
  description = "Seconds the load balancer keeps a quiet request open. A large upload or a first SQL query takes more than the usual 60."
  type        = number
  default     = 300
  validation {
    condition     = var.idle_timeout >= 120
    error_message = "seshi needs at least 120 seconds."
  }
}

variable "environment" {
  description = "More SESHI_* settings (docs/config.md), as plain environment variables."
  type        = map(string)
  default     = {}
}

variable "secrets" {
  description = "More settings from Secrets Manager or SSM Parameter Store: environment variable name => secret or parameter ARN (for a JSON secret's key, ARN:key::). The execution role may read exactly these."
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for v in values(var.secrets) : can(regex("^arn:[^:]+:(secretsmanager:[^:]+:[^:]+:secret:[^:]+|ssm:[^:]+:[^:]+:parameter/.+)", v))])
    error_message = "Each secret is a full ARN: arn:aws:secretsmanager:<region>:<account>:secret:<name>[:<json key>::] or arn:aws:ssm:<region>:<account>:parameter/<name>."
  }
}

variable "secrets_kms_key_arns" {
  description = "Customer-managed KMS keys that encrypt var.secrets, which the execution role may decrypt with. Not needed for AWS-managed keys."
  type        = list(string)
  default     = []
}

variable "log_retention_days" {
  description = "Days to keep the server's logs in CloudWatch."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags for every resource."
  type        = map(string)
  default     = {}
}

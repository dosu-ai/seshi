variable "cluster_name" {
  description = "The existing EKS cluster to install seshi on. It needs the EKS Pod Identity Agent add-on (or install_pod_identity_agent) and, for the index's volume, the EBS CSI driver."
  type        = string
}

variable "store_url" {
  description = "seshi's [store] url (the bucket module's `store_url`)."
  type        = string
}

variable "store_policy_json" {
  description = "The IAM policy that lets the server use the bucket (the bucket module's `server_policy_json`)."
  type        = string
}

variable "namespace" {
  description = "The namespace to install into; created if missing."
  type        = string
  default     = "seshi"
}

variable "release_name" {
  description = "The Helm release's name, and its service account's."
  type        = string
  default     = "seshi"
}

variable "chart_repository" {
  description = "Where the chart is published."
  type        = string
  default     = "oci://ghcr.io/dosu-ai/charts"
}

variable "chart_version" {
  description = "The seshi chart version (deploy/helm/seshi/Chart.yaml)."
  type        = string
  default     = "0.11.0"
}

variable "image_tag" {
  description = "The seshi release to run. Defaults to the release this module was tagged with; null runs the chart's appVersion."
  type        = string
  default     = "0.60.0" # seshi-release
}

variable "ip_family" {
  description = "The cluster's IP family, for the Pod Identity agent's address: ipv4 or ipv6."
  type        = string
  default     = "ipv4"
  validation {
    condition     = contains(["ipv4", "ipv6"], var.ip_family)
    error_message = "ip_family is ipv4 or ipv6."
  }
}

variable "install_pod_identity_agent" {
  description = "Install the eks-pod-identity-agent add-on. Leave false when the cluster already has it."
  type        = bool
  default     = false
}

variable "create_storage_class" {
  description = "Make an encrypted gp3 StorageClass (EBS CSI driver) for the search index's volume. False: use storage_class_name as it is, or the cluster's default when that is empty."
  type        = bool
  default     = true
}

variable "storage_class_name" {
  description = "The StorageClass for the index's volume."
  type        = string
  default     = "seshi-gp3"
}

variable "storage_size" {
  description = "The index volume's size. The SQLite index is a fraction of the sessions' size."
  type        = string
  default     = "20Gi"
}

variable "hostname" {
  description = "The name laptops use (seshi.example.com). With certificate_arn, an ALB Ingress serves it over HTTPS (needs the AWS Load Balancer Controller). Null: no Ingress; expose the Service yourself."
  type        = string
  default     = null
}

variable "certificate_arn" {
  description = "The ACM certificate for hostname. Set both or neither."
  type        = string
  default     = null
  validation {
    condition     = (var.certificate_arn == null) == (var.hostname == null)
    error_message = "Set hostname and certificate_arn together: seshi is served over HTTPS only."
  }
}

variable "timeout_seconds" {
  description = "The load balancer's idle timeout. seshi needs at least 120."
  type        = number
  default     = 300
  validation {
    condition     = var.timeout_seconds >= 120
    error_message = "seshi needs at least 120 seconds."
  }
}

variable "values" {
  description = "More chart values, as YAML documents, applied after this module's (deploy/helm/seshi/values.yaml)."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Tags for the AWS resources."
  type        = map(string)
  default     = {}
}

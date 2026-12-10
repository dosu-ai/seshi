# seshi on an existing EKS cluster: a Pod Identity role scoped to the bucket, a StorageClass for
# the search index's volume, and the Helm chart (deploy/helm/seshi) with values that wire them
# together. The chart's bootstrap Job makes the first admin token and the org key and keeps them
# in the Secret <release>-initial-admin.
#
# The caller configures the helm and kubernetes providers for the cluster (examples/aws-eks).

data "aws_partition" "current" {}

locals {
  service_account = var.release_name
  ingress         = var.hostname != null && var.certificate_arn != null

  values = {
    # Names every resource <release_name>, so the Secret is <release_name>-initial-admin.
    fullnameOverride = var.release_name
    image            = var.image_tag == null ? {} : { tag = var.image_tag }
    store = {
      url         = var.store_url
      region      = data.aws_region.current.region
      credentials = { podIdentity = var.ip_family }
    }
    serviceAccount = { create = true, name = local.service_account }
    # One pod with both roles, its SQLite index on a volume that outlives the pod.
    api = { replicas = 1 }
    persistence = {
      enabled      = true
      storageClass = var.create_storage_class ? kubernetes_storage_class_v1.index[0].metadata[0].name : var.storage_class_name
      size         = var.storage_size
    }
    loadBalancer = { timeoutSeconds = var.timeout_seconds }
  }

  # The ALB Ingress, as its own values document (Helm merges them in order).
  ingress_values = {
    loadBalancer = { preset = "aws-alb", awsAlb = { certificateArn = var.certificate_arn } }
    ingress = {
      enabled = true
      hosts   = [{ host = var.hostname, paths = [{ path = "/", pathType = "Prefix" }] }]
      # IPv6 pods are reachable only from a dualstack ALB.
      annotations = var.ip_family == "ipv6" ? { "alb.ingress.kubernetes.io/ip-address-type" = "dualstack" } : {}
    }
  }
}

data "aws_region" "current" {}

resource "aws_iam_role" "seshi" {
  name = "${var.cluster_name}-${var.release_name}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "store" {
  name   = "store"
  role   = aws_iam_role.seshi.id
  policy = var.store_policy_json
}

resource "aws_eks_addon" "pod_identity_agent" {
  count        = var.install_pod_identity_agent ? 1 : 0
  cluster_name = var.cluster_name
  addon_name   = "eks-pod-identity-agent"
  tags         = var.tags
}

# The server and the bootstrap Job both run as this service account.
resource "aws_eks_pod_identity_association" "seshi" {
  cluster_name    = var.cluster_name
  namespace       = var.namespace
  service_account = local.service_account
  role_arn        = aws_iam_role.seshi.arn
  tags            = var.tags
}

resource "kubernetes_storage_class_v1" "index" {
  count = var.create_storage_class ? 1 : 0
  metadata {
    name = var.storage_class_name
  }
  storage_provisioner    = "ebs.csi.aws.com"
  reclaim_policy         = "Delete"
  volume_binding_mode    = "WaitForFirstConsumer"
  allow_volume_expansion = true
  parameters = {
    type      = "gp3"
    encrypted = "true"
  }
}

resource "helm_release" "seshi" {
  name             = var.release_name
  namespace        = var.namespace
  create_namespace = true
  repository       = var.chart_repository
  chart            = "seshi"
  version          = var.chart_version
  values           = concat([yamlencode(local.values)], local.ingress ? [yamlencode(local.ingress_values)] : [], var.values)
  wait             = true
  timeout          = 600
  # Pod Identity must be in place before the bootstrap Job asks for credentials.
  depends_on = [
    aws_eks_pod_identity_association.seshi,
    aws_iam_role_policy.store,
    aws_eks_addon.pod_identity_agent,
  ]
}

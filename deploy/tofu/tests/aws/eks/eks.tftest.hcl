mock_provider "aws" {
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws" }
  }
  override_data {
    target = data.aws_region.current
    values = { region = "us-east-1" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/seshi" }
  }
}
mock_provider "helm" {}
mock_provider "kubernetes" {}

variables {
  cluster_name      = "prod"
  store_url         = "s3://acme-seshi/seshi"
  store_policy_json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
}

run "pod_identity_and_volume" {
  command = apply

  assert {
    condition     = aws_eks_pod_identity_association.seshi.service_account == "seshi" && aws_eks_pod_identity_association.seshi.namespace == "seshi"
    error_message = "the role is associated with the release's service account"
  }
  assert {
    condition     = jsondecode(aws_iam_role.seshi.assume_role_policy).Statement[0].Principal.Service == "pods.eks.amazonaws.com"
    error_message = "only EKS Pod Identity may assume the role"
  }
  assert {
    condition     = yamldecode(helm_release.seshi.values[0]).persistence.storageClass == "seshi-gp3"
    error_message = "the index's volume uses the module's storage class"
  }
  assert {
    condition     = yamldecode(helm_release.seshi.values[0]).store.credentials.podIdentity == "ipv4"
    error_message = "the chart projects the Pod Identity token"
  }
  assert {
    condition     = yamldecode(helm_release.seshi.values[0]).loadBalancer.timeoutSeconds >= 120
    error_message = "the load balancer waits at least 120 s"
  }
  assert {
    condition     = length(helm_release.seshi.values) == 1
    error_message = "no Ingress without a hostname and certificate"
  }
}

run "ingress" {
  command = apply
  variables {
    hostname        = "seshi.acme.com"
    certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/c"
  }

  assert {
    condition     = yamldecode(helm_release.seshi.values[1]).loadBalancer.preset == "aws-alb"
    error_message = "an ALB Ingress with the certificate"
  }
  assert {
    condition     = output.url == "https://seshi.acme.com"
    error_message = "the URL is HTTPS"
  }
}

run "hostname_without_certificate" {
  command = plan
  variables {
    hostname = "seshi.acme.com"
  }
  expect_failures = [var.certificate_arn]
}

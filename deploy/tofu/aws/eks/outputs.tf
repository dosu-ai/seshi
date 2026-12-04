locals {
  # The chart's bootstrap Secret name (deploy/helm/seshi/templates/_helpers.tpl, seshi.fullname,
  # seshi.suffixed and seshi.bootstrapSecretName), with the overrides var.values may set.
  user_values  = [for doc in var.values : try(yamldecode(doc), {})]
  chart_name   = try(coalesce(reverse([for v in local.user_values : try(v.nameOverride, null) if try(v.nameOverride, "") != ""])...), "seshi")
  fullname_set = try(coalesce(reverse([for v in local.user_values : try(v.fullnameOverride, null) if try(v.fullnameOverride, "") != ""])...), null)
  fullname = trimsuffix(substr(
    local.fullname_set != null ? local.fullname_set : (strcontains(var.release_name, local.chart_name) ? var.release_name : "${var.release_name}-${local.chart_name}"),
  0, 63), "-")
  suffixed         = length("${local.fullname}-initial-admin") <= 63 ? "${local.fullname}-initial-admin" : "${trimsuffix(substr(local.fullname, 0, 63 - 23), "-")}-${substr(sha256(local.fullname), 0, 8)}-initial-admin"
  bootstrap_secret = try(coalesce(reverse([for v in local.user_values : try(v.bootstrap.secretName, null) if try(v.bootstrap.secretName, "") != ""])...), local.suffixed)
}

output "role_arn" {
  description = "The Pod Identity role the server and the bootstrap Job use."
  value       = aws_iam_role.seshi.arn
}

output "namespace" {
  description = "The namespace seshi runs in."
  value       = helm_release.seshi.namespace
}

output "release" {
  description = "The Helm release's name."
  value       = helm_release.seshi.name
}

output "url" {
  description = "Where laptops reach seshi, when hostname is set."
  value       = var.hostname == null ? null : "https://${var.hostname}"
}

output "read_tokens_command" {
  description = "Prints the first admin token and the org key the chart's bootstrap Job saved."
  value       = "kubectl -n ${var.namespace} get secret ${local.bootstrap_secret} -o go-template='{{range $k, $v := .data}}{{$k}}: {{$v | base64decode}}{{\"\\n\"}}{{end}}'"
}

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
  value       = "kubectl -n ${var.namespace} get secret ${var.release_name}-initial-admin -o go-template='{{range $k, $v := .data}}{{$k}}: {{$v | base64decode}}{{\"\\n\"}}{{end}}'"
}

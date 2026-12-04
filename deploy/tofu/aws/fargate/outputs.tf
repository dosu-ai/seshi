output "url" {
  description = "Where laptops reach seshi (seshi login --server)."
  value       = local.url
}

output "load_balancer_dns_name" {
  description = "Point domain_name at this (a CNAME, or an alias to load_balancer_zone_id) when Route 53 is not managed here."
  value       = aws_lb.this.dns_name
}

output "load_balancer_zone_id" {
  description = "The load balancer's hosted zone, for an alias record."
  value       = aws_lb.this.zone_id
}

output "cluster" {
  description = "The ECS cluster's name."
  value       = aws_ecs_cluster.this.name
}

output "service" {
  description = "The ECS service's name."
  value       = aws_ecs_service.this.name
}

output "task_role_arn" {
  description = "The server's role."
  value       = aws_iam_role.task.arn
}

output "log_group" {
  description = "The CloudWatch log group the server and the init task write to."
  value       = aws_cloudwatch_log_group.this.name
}

output "initial_admin_secret_arn" {
  description = "The secret admin_init_command writes the first admin token and org key to."
  value       = aws_secretsmanager_secret.initial_admin.arn
}

output "admin_init_command" {
  description = "Run once, after the first apply: makes the first admin token and the org key and writes them to the secret, never to the log. Then read them with read_tokens_command."
  value = join(" ", [
    "aws ecs run-task --region ${local.region} --cluster ${aws_ecs_cluster.this.name}",
    "--launch-type FARGATE --task-definition ${aws_ecs_task_definition.admin_init.arn}",
    "--network-configuration 'awsvpcConfiguration={subnets=[${join(",", var.private_subnet_ids)}],securityGroups=[${aws_security_group.task.id}],assignPublicIp=${var.assign_public_ip ? "ENABLED" : "DISABLED"}}'",
  ])
}

output "read_tokens_command" {
  description = "Prints the secret's JSON: admin_token for `seshi login --token -`, org_key for members."
  value       = "aws secretsmanager get-secret-value --region ${local.region} --secret-id ${aws_secretsmanager_secret.initial_admin.arn} --query SecretString --output text"
}

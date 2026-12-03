mock_provider "aws" {
  override_data {
    target = data.aws_partition.current
    values = { partition = "aws" }
  }
  override_data {
    target = data.aws_region.current
    values = { region = "us-east-1" }
  }
  override_data {
    target = data.aws_iam_policy_document.ecs_tasks
    values = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:seshi-initial-admin-AbCdEf" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/seshi" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/seshi/1", dns_name = "seshi-1.us-east-1.elb.amazonaws.com" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/seshi/1" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:cluster/seshi" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/seshi:1" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:/ecs/seshi" }
  }
}

variables {
  store_url          = "s3://acme-seshi/seshi"
  store_policy_json  = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
  vpc_id             = "vpc-1"
  public_subnet_ids  = ["subnet-a", "subnet-b"]
  private_subnet_ids = ["subnet-c", "subnet-d"]
  certificate_arn    = "arn:aws:acm:us-east-1:123456789012:certificate/c"
  domain_name        = "seshi.acme.com"
  secrets = {
    SESHI_AUTH__OIDC__CLIENT_SECRET = "arn:aws:secretsmanager:us-east-1:123456789012:secret:oidc-XyZ123:client_secret::"
  }
}

run "one_worker_behind_tls" {
  command = apply

  assert {
    condition     = aws_ecs_service.this.desired_count == 1 && aws_ecs_service.this.deployment_maximum_percent == 100
    error_message = "exactly one task, never two workers during a deployment"
  }
  assert {
    condition     = aws_lb.this.idle_timeout >= 120
    error_message = "the load balancer waits at least 120 s"
  }
  assert {
    condition     = aws_lb_listener.https.protocol == "HTTPS" && aws_lb_listener.http.default_action[0].type == "redirect"
    error_message = "HTTPS, with HTTP redirected"
  }
  assert {
    condition     = aws_ecs_task_definition.server.ephemeral_storage[0].size_in_gib == 50
    error_message = "the index has a disk"
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.server.container_definitions)[0].image == "ghcr.io/dosu-ai/seshi:${var.image_tag}"
    error_message = "the image is pinned to the module's release"
  }
  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.admin_init.container_definitions)[0].command, "aws-sm://arn:aws:secretsmanager:us-east-1:123456789012:secret:seshi-initial-admin-AbCdEf")
    error_message = "admin init writes the tokens to the secret"
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.execution_secrets[0].policy).Statement[0].Resource == ["arn:aws:secretsmanager:us-east-1:123456789012:secret:oidc-XyZ123*"]
    error_message = "the execution role reads only the secrets it is given"
  }
  assert {
    condition     = output.url == "https://seshi.acme.com"
    error_message = "the URL is HTTPS on the domain"
  }
}

run "short_timeout" {
  command = plan
  variables {
    idle_timeout = 60
  }
  expect_failures = [var.idle_timeout]
}

run "secret_by_name" {
  command = plan
  variables {
    secrets = { SESHI_X = "my-param" }
  }
  expect_failures = [var.secrets]
}

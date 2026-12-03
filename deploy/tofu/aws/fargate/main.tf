# seshi on ECS Fargate, the reference deployment for AWS: one task running both roles (api and
# worker) behind an HTTPS load balancer, its role scoped to the bucket, and a one-off task that
# runs `seshi admin init` and writes the first tokens to Secrets Manager instead of its log.
#
# One task, always: seshi runs exactly one worker, so the service never starts a second task
# beside the first (deployments stop the old task before starting the new one, a short gap that
# laptops ride out: their uploads wait in the spool).

data "aws_region" "current" {}
data "aws_partition" "current" {}

locals {
  region    = data.aws_region.current.region
  partition = data.aws_partition.current.partition
  image     = "${var.image}:${var.image_tag}"
  url       = "https://${var.domain_name}"

  environment = merge(
    {
      SESHI_STORE__URL = var.store_url
      AWS_REGION       = local.region
    },
    var.environment,
  )
  secret_arns = distinct([for v in values(var.secrets) : regex("^(arn:[^:]+:(secretsmanager|ssm):[^:]+:[^:]+:(secret:[^:]+|parameter/.+))", v)[0]])

  container = {
    name        = "seshi"
    image       = local.image
    essential   = true
    environment = [for k, v in local.environment : { name = k, value = v }]
    secrets     = [for k, v in var.secrets : { name = k, valueFrom = v }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this.name
        awslogs-region        = local.region
        awslogs-stream-prefix = "seshi"
      }
    }
  }
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/ecs/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

resource "aws_ecs_cluster" "this" {
  name = var.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags = var.tags
}

# --- Roles ---------------------------------------------------------------------------------

data "aws_iam_policy_document" "ecs_tasks" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Pulls nothing private (the image is public) but writes logs and reads var.secrets.
resource "aws_iam_role" "execution" {
  name               = "${var.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks.json
  tags               = var.tags
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  count = length(local.secret_arns) > 0 ? 1 : 0
  name  = "secrets"
  role  = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue", "ssm:GetParameters"]
        Resource = [for arn in local.secret_arns : can(regex(":secretsmanager:", arn)) ? "${arn}*" : arn]
      }],
      length(var.secrets_kms_key_arns) == 0 ? [] : [{
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = var.secrets_kms_key_arns
      }],
    )
  })
}

# The server: the bucket, nothing else.
resource "aws_iam_role" "task" {
  name               = "${var.name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "task_store" {
  name   = "store"
  role   = aws_iam_role.task.id
  policy = var.store_policy_json
}

# The one-off `admin init` task: the bucket, and the secret it writes the tokens to.
resource "aws_iam_role" "init" {
  name               = "${var.name}-admin-init"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "init_store" {
  name   = "store"
  role   = aws_iam_role.init.id
  policy = var.store_policy_json
}

resource "aws_iam_role_policy" "init_secret" {
  name = "initial-admin"
  role = aws_iam_role.init.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
      Resource = aws_secretsmanager_secret.initial_admin.arn
    }]
  })
}

# Holds {admin_token, org_key, …} once the init task has run (docs/server.md, "Setting up who
# may call it"). Read it with: aws secretsmanager get-secret-value --secret-id <arn>
resource "aws_secretsmanager_secret" "initial_admin" {
  name_prefix = "${var.name}-initial-admin-"
  description = "seshi's first admin token and org key, written by seshi admin init --secrets-to"
  tags        = var.tags
}

# --- Network -------------------------------------------------------------------------------

resource "aws_security_group" "lb" {
  name_prefix = "${var.name}-lb-"
  description = "seshi load balancer"
  vpc_id      = var.vpc_id
  tags        = var.tags
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "lb" {
  for_each          = { for pair in setproduct(var.ingress_cidrs, [80, 443]) : "${pair[0]}-${pair[1]}" => pair }
  security_group_id = aws_security_group.lb.id
  cidr_ipv4         = each.value[0]
  from_port         = each.value[1]
  to_port           = each.value[1]
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "lb" {
  security_group_id            = aws_security_group.lb.id
  referenced_security_group_id = aws_security_group.task.id
  from_port                    = 7200
  to_port                      = 7200
  ip_protocol                  = "tcp"
}

resource "aws_security_group" "task" {
  name_prefix = "${var.name}-task-"
  description = "seshi task"
  vpc_id      = var.vpc_id
  tags        = var.tags
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "task" {
  security_group_id            = aws_security_group.task.id
  referenced_security_group_id = aws_security_group.lb.id
  from_port                    = 7200
  to_port                      = 7200
  ip_protocol                  = "tcp"
}

# The image registry, S3, Secrets Manager, and an IdP or model provider when configured.
resource "aws_vpc_security_group_egress_rule" "task" {
  security_group_id = aws_security_group.task.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_lb" "this" {
  name                       = var.name
  load_balancer_type         = "application"
  internal                   = var.internal
  subnets                    = var.public_subnet_ids
  security_groups            = [aws_security_group.lb.id]
  idle_timeout               = var.idle_timeout
  drop_invalid_header_fields = true
  tags                       = var.tags
}

resource "aws_lb_target_group" "this" {
  name_prefix          = "seshi-"
  port                 = 7200
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30
  health_check {
    path                = "/healthz"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 4
  }
  tags = var.tags
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.this.arn
  }
  tags = var.tags
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "redirect"
    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
  tags = var.tags
}

resource "aws_route53_record" "this" {
  count   = var.route53_zone_id != null ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.domain_name
  type    = "A"
  alias {
    name                   = aws_lb.this.dns_name
    zone_id                = aws_lb.this.zone_id
    evaluate_target_health = false
  }
}

# --- Tasks ---------------------------------------------------------------------------------

resource "aws_ecs_task_definition" "server" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  ephemeral_storage {
    size_in_gib = var.ephemeral_storage_gib
  }
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([merge(local.container, {
    command      = ["serve"]
    portMappings = [{ containerPort = 7200, protocol = "tcp" }]
    healthCheck = {
      command     = ["CMD", "seshi", "healthcheck"]
      interval    = 30
      timeout     = 10
      retries     = 5
      startPeriod = 60
    }
    stopTimeout = 60
  })])
  tags = var.tags
}

resource "aws_ecs_task_definition" "admin_init" {
  family                   = "${var.name}-admin-init"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.init.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([merge(local.container, {
    command = ["admin", "init", "--secrets-to", "aws-sm://${aws_secretsmanager_secret.initial_admin.arn}"]
  })])
  tags = var.tags
}

resource "aws_ecs_service" "this" {
  name                              = var.name
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.server.arn
  desired_count                     = 1
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 120
  # Never two workers: stop the old task, then start the new one.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  enable_execute_command             = false
  propagate_tags                     = "SERVICE"
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.task.id]
    assign_public_ip = var.assign_public_ip
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.this.arn
    container_name   = "seshi"
    container_port   = 7200
  }
  depends_on = [aws_lb_listener.https]
  tags       = var.tags
}

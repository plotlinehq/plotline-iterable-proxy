terraform {
  required_version = ">= 1.5"
  required_providers {
    aws     = { source = "hashicorp/aws", version = ">= 6.75" }
    archive = { source = "hashicorp/archive", version = ">= 2.4" }
    random  = { source = "hashicorp/random", version = ">= 3.6" }
  }
}

# With aws_region unset, the provider takes the region from AWS_REGION or the AWS profile.
provider "aws" {
  region = var.aws_region
}

data "aws_region" "current" {}

locals {
  tags = merge({ Project = var.name }, var.tags)
}

# --- Secrets -----------------------------------------------------------------
# The Iterable key: Terraform creates only the empty container. You put the
# value in yourself (see README), so it is never written to Terraform state.
resource "aws_secretsmanager_secret" "iterable_key" {
  name                    = "${var.name}/iterable-api-key"
  description             = "Iterable server-side API key. Read only by the PII proxy Lambda."
  recovery_window_in_days = var.secret_recovery_window_days
  tags                    = local.tags
}

# The proxy key: the only credential Plotline receives.
resource "random_password" "proxy_key" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "proxy_key" {
  name                    = "${var.name}/proxy-key"
  description             = "Key Plotline presents to the PII proxy (Api-Key header)."
  recovery_window_in_days = var.secret_recovery_window_days
  tags                    = local.tags
}

resource "aws_secretsmanager_secret_version" "proxy_key" {
  secret_id     = aws_secretsmanager_secret.proxy_key.id
  secret_string = random_password.proxy_key.result
}

# Optional secrets. Like the Iterable key, Terraform creates only the empty container.
resource "aws_secretsmanager_secret" "origin" {
  count                   = var.require_origin_secret ? 1 : 0
  name                    = "${var.name}/origin-secret"
  description             = "Value of the x-proxy-origin-secret header added by your front door."
  recovery_window_in_days = var.secret_recovery_window_days
  tags                    = local.tags
}

resource "aws_secretsmanager_secret" "webhook" {
  count                   = var.verify_webhook_secret ? 1 : 0
  name                    = "${var.name}/webhook-secret"
  description             = "Webhook secret from Plotline, checked on /webhook."
  recovery_window_in_days = var.secret_recovery_window_days
  tags                    = local.tags
}

# --- Email -> userId lookup table ----------------------------------------------
# Lets the proxy answer "who is in this list" with user IDs when Iterable
# reports members by email. Emails are stored as SHA-256 hashes only.
resource "aws_dynamodb_table" "identity" {
  name         = "${var.name}-identity"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "emailHash"
  tags         = local.tags

  attribute {
    name = "emailHash"
    type = "S"
  }

  # Removes old send and profile write counters. Email hashes have no expiresAt, so they stay.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}

# --- Lambda ------------------------------------------------------------------
data "archive_file" "proxy" {
  type        = "zip"
  source_dir  = "${path.module}/../src"
  output_path = "${path.module}/build/proxy.zip"
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "proxy" {
  name               = "${var.name}-role"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = local.tags
}

# The function can write its own logs and read its own secrets. Nothing else.
data "aws_iam_policy_document" "proxy" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.proxy.arn}:*"]
  }
  statement {
    actions   = ["dynamodb:BatchGetItem", "dynamodb:BatchWriteItem", "dynamodb:GetItem", "dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.identity.arn]
  }
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat(
      [aws_secretsmanager_secret.iterable_key.arn, aws_secretsmanager_secret.proxy_key.arn],
      aws_secretsmanager_secret.origin[*].arn,
      aws_secretsmanager_secret.webhook[*].arn,
    )
  }
}

resource "aws_iam_role_policy" "proxy" {
  name   = "${var.name}-policy"
  role   = aws_iam_role.proxy.id
  policy = data.aws_iam_policy_document.proxy.json
}

resource "aws_cloudwatch_log_group" "proxy" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

resource "aws_lambda_function" "proxy" {
  function_name    = var.name
  role             = aws_iam_role.proxy.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.proxy.output_path
  source_code_hash = data.archive_file.proxy.output_base64sha256
  timeout          = 900
  memory_size      = var.memory_mb
  tags             = local.tags

  environment {
    variables = {
      ITERABLE_BASE_URL       = var.iterable_region == "EU" ? "https://api.eu.iterable.com" : "https://api.iterable.com"
      ITERABLE_KEY_SECRET_ARN = aws_secretsmanager_secret.iterable_key.arn
      PROXY_KEY_SECRET_ARN    = aws_secretsmanager_secret.proxy_key.arn
      PLOTLINE_WEBHOOK_URL    = var.plotline_webhook_url
      IDENTITY_TABLE          = aws_dynamodb_table.identity.name
      READ_ONLY               = tostring(var.read_only)
      ORIGIN_SECRET_ARN       = join("", aws_secretsmanager_secret.origin[*].arn)
      WEBHOOK_SECRET_ARN      = join("", aws_secretsmanager_secret.webhook[*].arn)
      MAX_EXPORT_HOURS        = format("%d", var.max_export_hours)
      MAX_ROWS_PER_REQUEST    = format("%d", var.max_rows_per_request)
      MAX_ROWS_PER_DAY        = format("%d", var.max_rows_per_day)
      WRITE_CONTROLS = jsonencode({
        allowedSendCampaigns      = var.allowed_send_campaigns
        allowedWriteFields        = var.allowed_write_fields
        maxSendsPerMinute         = var.max_sends_per_minute
        maxSendsPerDay            = var.max_sends_per_day
        maxProfileWritesPerMinute = var.max_profile_writes_per_minute
        maxProfileWritesPerDay    = var.max_profile_writes_per_day
      })
      FILTER_CONFIG = jsonencode({
        allowedUserFields      = var.allowed_user_fields
        allowedEvents          = var.allowed_events
        allowedEventProperties = var.allowed_event_properties
        blockedFields          = var.blocked_fields
      })
    }
  }

  depends_on = [aws_cloudwatch_log_group.proxy, aws_iam_role_policy.proxy]
}

# Public HTTPS endpoint. Every route except the inbound webhook requires the
# proxy key; the function itself enforces that.
resource "aws_lambda_function_url" "proxy" {
  function_name      = aws_lambda_function.proxy.function_name
  authorization_type = "NONE"
  invoke_mode        = "RESPONSE_STREAM"
}

# AWS requires both statements below for a public Function URL.
resource "aws_lambda_permission" "url" {
  statement_id           = "AllowPublicFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.proxy.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "url_invoke" {
  statement_id             = "AllowInvokeViaFunctionUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.proxy.function_name
  principal                = "*"
  invoked_via_function_url = true
}

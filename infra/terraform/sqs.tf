locals {
  # Mirrors infra/local/elasticmq.conf and @orbit/messaging SQS_QUEUE_NAMES
  sqs_queues = {
    incident-created = {
      visibility_timeout_seconds = 30
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
    ai-classification = {
      visibility_timeout_seconds = 60
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
    location-geocoding = {
      visibility_timeout_seconds = 30
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
    emergency-dispatch = {
      visibility_timeout_seconds = 30
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
    emergency-escalation = {
      visibility_timeout_seconds = 30
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
    notification-send = {
      visibility_timeout_seconds = 30
      receive_wait_time_seconds  = 10
      max_receive_count          = 5
    }
  }
}

# -----------------------------------------------------------------------------
# SQS Dead-Letter Queue (orbit-dead) & Priority Standard Queues
# -----------------------------------------------------------------------------

resource "aws_sqs_queue" "dead_letter" {
  name                       = "orbit-dead"
  visibility_timeout_seconds = 30
  message_retention_seconds  = 1209600 # 14 days for post-mortem & replay
  receive_wait_time_seconds  = 0
  sqs_managed_sse_enabled    = true
}

resource "aws_sqs_queue" "priority" {
  for_each = local.sqs_queues

  name                       = each.key
  visibility_timeout_seconds = each.value.visibility_timeout_seconds
  message_retention_seconds  = 345600 # 4 days
  receive_wait_time_seconds  = each.value.receive_wait_time_seconds
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter.arn
    maxReceiveCount     = each.value.max_receive_count
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "dead_letter" {
  queue_url = aws_sqs_queue.dead_letter.id

  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [for q in aws_sqs_queue.priority : q.arn]
  })
}

# -----------------------------------------------------------------------------
# SNS Topics & SES Placeholders
# -----------------------------------------------------------------------------

resource "aws_sns_topic" "ops_alerts" {
  name = "${local.name_prefix}-ops-alerts"
}

resource "aws_sns_topic_subscription" "ops_alerts_email" {
  count = var.alert_email != "" ? 1 : 0

  topic_arn = aws_sns_topic.ops_alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic" "incident_notifications" {
  name = "${local.name_prefix}-incident-notifications"
}

resource "aws_ses_configuration_set" "notifications" {
  name = "${local.name_prefix}-notifications"
}

resource "aws_ses_domain_identity" "notifications" {
  count  = var.ses_domain != "" ? 1 : 0
  domain = var.ses_domain
}

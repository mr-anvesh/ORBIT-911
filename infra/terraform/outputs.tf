output "vpc_id" {
  description = "VPC identifier."
  value       = aws_vpc.main.id
}

output "private_app_subnet_ids" {
  description = "Private application subnet IDs for ECS/EKS services and workers."
  value       = aws_subnet.private_app[*].id
}

output "private_data_subnet_ids" {
  description = "Private data subnet IDs for RDS and ElastiCache."
  value       = aws_subnet.private_data[*].id
}

output "cloudfront_domain_name" {
  description = "Single-origin CloudFront domain serving SPA, /v1/*, and /ws/*."
  value       = aws_cloudfront_distribution.edge.domain_name
}

output "alb_dns_name" {
  description = "Edge ALB DNS name (idle_timeout = 3600s)."
  value       = aws_lb.edge.dns_name
}

output "spa_bucket_name" {
  description = "Private S3 bucket backing the Vite SPA."
  value       = aws_s3_bucket.spa.id
}

output "artifacts_bucket_name" {
  description = "Private S3 bucket for call audio and dispatch archives."
  value       = aws_s3_bucket.artifacts.id
}

output "rds_endpoint" {
  description = "RDS PostgreSQL primary endpoint."
  value       = aws_db_instance.postgres.endpoint
}

output "rds_master_secret_arn" {
  description = "Secrets Manager ARN for RDS master credentials."
  value       = aws_db_instance.postgres.master_user_secret[0].secret_arn
}

output "valkey_primary_endpoint" {
  description = "ElastiCache Valkey replication group primary endpoint (TLS, non-cluster)."
  value       = aws_elasticache_replication_group.valkey.primary_endpoint_address
}

output "valkey_reader_endpoint" {
  description = "ElastiCache Valkey replication group reader endpoint (TLS, non-cluster)."
  value       = aws_elasticache_replication_group.valkey.reader_endpoint_address
}

output "sqs_queue_urls" {
  description = "Map of priority SQS queue names to queue URLs."
  value       = { for name, q in aws_sqs_queue.priority : name => q.url }
}

output "sqs_dead_letter_queue_arn" {
  description = "ARN of the orbit-dead dead-letter queue."
  value       = aws_sqs_queue.dead_letter.arn
}

output "ops_alerts_sns_topic_arn" {
  description = "SNS topic ARN receiving DLQ and error-rate CloudWatch alarms."
  value       = aws_sns_topic.ops_alerts.arn
}

output "ecr_repository_urls" {
  description = "Map of service/worker/frontend names to ECR repository URLs."
  value       = { for name, repo in aws_ecr_repository.service : name => repo.repository_url }
}

output "secret_placeholder_arns" {
  description = "Map of placeholder secret paths to Secrets Manager ARNs."
  value       = { for name, secret in aws_secretsmanager_secret.placeholder : name => secret.arn }
}

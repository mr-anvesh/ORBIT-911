variable "project_name" {
  description = "Short lowercase project prefix used in resource names."
  type        = string
  default     = "orbit"

  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.project_name))
    error_message = "project_name must contain only lowercase alphanumeric characters and hyphens."
  }
}

variable "environment" {
  description = "Deployment environment name (e.g. staging, prod)."
  type        = string
  default     = "prod"
}

variable "aws_region" {
  description = "AWS region for all regional resources."
  type        = string
  default     = "us-east-1"
}

variable "vpc_cidr" {
  description = "CIDR block for the ORBIT VPC."
  type        = string
  default     = "10.40.0.0/16"
}

variable "availability_zones" {
  description = "Two or more availability zones for Multi-AZ subnets."
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b"]

  validation {
    condition     = length(var.availability_zones) >= 2
    error_message = "At least two availability zones are required for Multi-AZ resilience."
  }
}

variable "public_subnet_cidrs" {
  description = "Public subnet CIDRs (one per AZ) for ALB and NAT gateways."
  type        = list(string)
  default     = ["10.40.0.0/24", "10.40.1.0/24"]
}

variable "private_app_subnet_cidrs" {
  description = "Private application subnet CIDRs (one per AZ) for ECS/EKS services and workers."
  type        = list(string)
  default     = ["10.40.16.0/20", "10.40.32.0/20"]
}

variable "private_data_subnet_cidrs" {
  description = "Isolated private data subnet CIDRs (one per AZ) for RDS and ElastiCache."
  type        = list(string)
  default     = ["10.40.64.0/24", "10.40.65.0/24"]
}

variable "single_nat_gateway" {
  description = "Use one NAT gateway to lower non-prod cost; set false for HA production."
  type        = bool
  default     = false
}

variable "alb_certificate_arn" {
  description = "Optional ACM certificate ARN in aws_region for the ALB HTTPS listener."
  type        = string
  default     = ""
}

variable "alb_origin_hostname" {
  description = "Origin hostname CloudFront connects to for /v1/* and /ws/* (defaults to ALB DNS when empty)."
  type        = string
  default     = ""
}

variable "rds_instance_class" {
  description = "RDS PostgreSQL instance class."
  type        = string
  default     = "db.r6g.large"
}

variable "rds_engine_version" {
  description = "RDS PostgreSQL engine version supporting PostGIS."
  type        = string
  default     = "16.4"
}

variable "rds_allocated_storage_gb" {
  description = "Initial RDS gp3 storage in GiB."
  type        = number
  default     = 100
}

variable "rds_max_allocated_storage_gb" {
  description = "Maximum RDS gp3 autoscaling storage in GiB."
  type        = number
  default     = 500
}

variable "rds_multi_az" {
  description = "Enable Multi-AZ failover for RDS PostgreSQL."
  type        = bool
  default     = true
}

variable "rds_db_name" {
  description = "Initial PostgreSQL database name."
  type        = string
  default     = "orbit"
}

variable "rds_master_username" {
  description = "Master username for RDS PostgreSQL (password managed by Secrets Manager)."
  type        = string
  default     = "orbit_admin"
}

variable "rds_deletion_protection" {
  description = "Protect RDS instance from accidental deletion."
  type        = bool
  default     = true
}

variable "valkey_node_type" {
  description = "ElastiCache Valkey node type."
  type        = string
  default     = "cache.r7g.large"
}

variable "valkey_engine_version" {
  description = "ElastiCache Valkey engine version."
  type        = string
  default     = "8.0"
}

variable "valkey_num_cache_clusters" {
  description = "Total nodes in the non-cluster Valkey replication group (1 primary + replicas)."
  type        = number
  default     = 2

  validation {
    condition     = var.valkey_num_cache_clusters >= 2
    error_message = "At least 2 cache clusters are required for automatic failover and Multi-AZ."
  }
}

variable "valkey_multi_az" {
  description = "Enable Multi-AZ failover for ElastiCache Valkey."
  type        = bool
  default     = true
}

variable "ses_domain" {
  description = "Optional domain identity to register in Amazon SES for outbound notifications."
  type        = string
  default     = ""
}

variable "alert_email" {
  description = "Optional email subscribed to the ops alerts SNS topic."
  type        = string
  default     = ""
}

variable "log_retention_days" {
  description = "CloudWatch log group retention in days."
  type        = number
  default     = 30
}

variable "extra_tags" {
  description = "Additional tags applied to all AWS resources."
  type        = map(string)
  default     = {}
}

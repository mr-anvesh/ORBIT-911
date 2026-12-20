# -----------------------------------------------------------------------------
# RDS PostgreSQL Multi-AZ (+ PostGIS extension notes)
# -----------------------------------------------------------------------------
# PostGIS is installed inside the database engine on RDS PostgreSQL 16.
# After the instance boots, run once using the master secret (direct connection,
# NOT via PgBouncer transaction pooling):
#   CREATE EXTENSION IF NOT EXISTS postgis;
#   CREATE EXTENSION IF NOT EXISTS postgis_topology;
# Prisma migrations should also use DIRECT_URL pointing at RDS primary, while
# runtime microservices/workers connect via PgBouncer (DATABASE_URL).

resource "aws_db_subnet_group" "postgres" {
  name       = "${local.name_prefix}-pg-subnets"
  subnet_ids = aws_subnet.private_data[*].id
}

resource "aws_db_parameter_group" "postgres" {
  name_prefix = "${local.name_prefix}-pg16-"
  family      = "postgres16"
  description = "ORBIT PostgreSQL 16 tuning for PostGIS and transactional dispatch."

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  parameter {
    name  = "log_min_duration_statement"
    value = "250"
  }

  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "30000"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "postgres" {
  identifier = "${local.name_prefix}-postgres"

  engine                      = "postgres"
  engine_version              = var.rds_engine_version
  instance_class              = var.rds_instance_class
  allocated_storage           = var.rds_allocated_storage_gb
  max_allocated_storage       = var.rds_max_allocated_storage_gb
  storage_type                = "gp3"
  storage_encrypted           = true
  db_name                     = var.rds_db_name
  username                    = var.rds_master_username
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.postgres.name
  vpc_security_group_ids = [aws_security_group.postgres.id]
  parameter_group_name   = aws_db_parameter_group.postgres.name

  multi_az                   = var.rds_multi_az
  publicly_accessible        = false
  backup_retention_period    = 14
  deletion_protection        = var.rds_deletion_protection
  skip_final_snapshot        = !var.rds_deletion_protection
  final_snapshot_identifier  = var.rds_deletion_protection ? "${local.name_prefix}-postgres-final" : null
  auto_minor_version_upgrade = true
  copy_tags_to_snapshot      = true

  performance_insights_enabled          = true
  performance_insights_retention_period = 7
}

# -----------------------------------------------------------------------------
# ElastiCache Valkey Replication Group (Cluster Mode Disabled, Multi-AZ + TLS)
# -----------------------------------------------------------------------------
# Matches the default single-node ioredis client (no cluster sharding / MOVED
# redirects). Automatic failover across Multi-AZ replicas preserves HA.

resource "aws_elasticache_subnet_group" "valkey" {
  name       = "${local.name_prefix}-valkey-subnets"
  subnet_ids = aws_subnet.private_data[*].id
}

resource "aws_elasticache_parameter_group" "valkey" {
  name        = "${local.name_prefix}-valkey8"
  family      = "valkey8"
  description = "ORBIT Valkey replication group parameters for GEO, Streams, and Pub/Sub."

  parameter {
    name  = "maxmemory-policy"
    value = "volatile-lru"
  }
}

resource "aws_elasticache_replication_group" "valkey" {
  replication_group_id = "${local.name_prefix}-valkey"
  description          = "ORBIT hot GEO index, GPS ingestion stream, ETA cache, and WS Pub/Sub."

  engine                     = "valkey"
  engine_version             = var.valkey_engine_version
  node_type                  = var.valkey_node_type
  port                       = 6379
  parameter_group_name       = aws_elasticache_parameter_group.valkey.name
  subnet_group_name          = aws_elasticache_subnet_group.valkey.name
  security_group_ids         = [aws_security_group.valkey.id]
  num_cache_clusters         = var.valkey_num_cache_clusters
  automatic_failover_enabled = true
  multi_az_enabled           = var.valkey_multi_az

  transit_encryption_enabled = true
  transit_encryption_mode    = "required"
  at_rest_encryption_enabled = true
  snapshot_retention_limit   = 3
  apply_immediately          = false

  # Note: Enable auth_token via Secrets Manager rotation/data lookup at deploy time
  # so credentials are never hardcoded in Terraform source or state.
}

# -----------------------------------------------------------------------------
# Private S3 Bucket for Call Audio & Dispatch Archives
# -----------------------------------------------------------------------------

resource "aws_s3_bucket" "artifacts" {
  bucket_prefix = "${local.name_prefix}-artifacts-"
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# ORBIT AWS Terraform Skeleton

Modular AWS infrastructure blueprint for ORBIT 2.0. No AWS account IDs, passwords, or API keys are hardcoded.

## Layout

| File | Resources |
|---|---|
| `versions.tf` | Terraform/provider constraints, commented S3 remote state backend, default tags |
| `variables.tf` | Typed inputs and Multi-AZ validation |
| `main.tf` | VPC, public/private-app/private-data subnets, NAT, security groups, ECR repos, IAM role & Secrets Manager placeholders |
| `data.tf` | RDS PostgreSQL 16 Multi-AZ (+ PostGIS notes), ElastiCache Valkey 8 Cluster (TLS), private S3 artifacts bucket |
| `sqs.tf` | 6 priority standard SQS queues + `orbit-dead` DLQ (redrive `maxReceiveCount = 5`), SNS topics, SES placeholders |
| `edge.tf` | Private S3 SPA bucket + CloudFront OAC single-origin distribution (`/v1/*` and `/ws/*` -> ALB, `idle_timeout = 3600`) |
| `observability.tf` | CloudWatch log groups and alarms for `orbit-dead` depth, queue message age, ALB 5xx rate, RDS CPU/storage |
| `outputs.tf` | Endpoints, bucket names, queue URLs, ECR URLs, and secret ARNs |

## Post-Provisioning Notes

1. **Enable PostGIS on RDS** via a direct connection (not PgBouncer transaction pooling) using the generated Secrets Manager master credential:
   ```sql
   CREATE EXTENSION IF NOT EXISTS postgis;
   CREATE EXTENSION IF NOT EXISTS postgis_topology;
   ```
2. **Populate Secrets Manager placeholders** (`secret_placeholder_arns` output) out-of-band before starting ECS/EKS tasks.
3. **Run Prisma migrations** with `DIRECT_URL` pointing to the RDS primary; configure runtime services/workers with `DATABASE_URL` pointing at PgBouncer.
4. **TLS on ALB**: Pass `alb_certificate_arn` (ACM cert in `aws_region`) to activate the HTTPS listener and `/v1/*` + `/ws/*` forwarding rules.
5. **CloudFront Custom Domain**: Attach your ACM certificate in `us-east-1` and `aliases` when moving off the default CloudFront domain.

## Usage

```bash
cd infra/terraform
terraform init
terraform validate
terraform plan -var="environment=staging" -var="single_nat_gateway=true"
```

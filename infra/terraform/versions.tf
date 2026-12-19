terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.70"
    }
  }

  # Uncomment and configure for remote state in your target AWS account:
  # backend "s3" {
  #   bucket         = "<YOUR_TF_STATE_BUCKET>"
  #   key            = "orbit/prod/terraform.tfstate"
  #   region         = "us-east-1"
  #   dynamodb_table = "<YOUR_TF_LOCK_TABLE>"
  #   encrypt        = true
  # }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = merge(
      {
        Project     = var.project_name
        Environment = var.environment
        ManagedBy   = "terraform"
      },
      var.extra_tags
    )
  }
}

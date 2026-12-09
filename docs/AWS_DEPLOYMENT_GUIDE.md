# VIGIL-AI — AWS Deployment, Cost Control & Security Guide

Architecture deployed on AWS:
- **Amazon ECR:** Stores private Docker images (`vigil-ai-ai-service`, `vigil-ai-backend`, `vigil-ai-frontend`)
- **Amazon EC2 (Ubuntu 24.04):** Runs the 5-container `docker-compose.prod.yml` stack behind Nginx port `80`
- **Amazon S3:** Stores compressed daily PostgreSQL + `pgvector` backups (`deploy/s3-backup.sh`)
- **Amazon CloudWatch:** Collects container logs + RAM/disk metrics (`deploy/cloudwatch-agent-config.json`) with 7-day retention
- **GitHub Actions CD (`.github/workflows/deploy-aws.yml`):** Automated build -> push to ECR -> zero-guess EC2 deploy

---

## Step 1 — Set Up AWS Account & Cost Budget FIRST

> Always create your AWS Billing Budget **before** launching EC2 or ECR so you get email alerts long before charges add up.

### Estimated Monthly Costs (Approximate, `ap-south-1` Mumbai)
| Resource | Configuration | Typical Monthly Estimate |
|---|---|---|
| **EC2 Compute** | `t3.micro` (1 GB RAM + 2 GB swap) OR `t3.small` (2 GB RAM) | **$0** within new-account Free Tier / credits, or ~**$15/mo** on-demand for `t3.small` |
| **EBS Storage** | 20 GB `gp3` root volume | Free Tier (up to 30 GB for eligible accounts) or ~**$1.60/mo** |
| **Amazon ECR** | 3 private repos (keep last 5 images via Lifecycle Policy) | Free Tier 500 MB/mo; ~**$0.10–$0.30/mo** above 500 MB |
| **Amazon S3** | Compressed `pg_dump` backups (< 100 MB) | Free Tier / < **$0.05/mo** |
| **CloudWatch Logs** | 7-day retention on container logs | Free Tier covers up to 5 GB ingestion/storage |

### Configure a $5 Monthly Budget Alert
1. Log into the **AWS Console** -> search **Billing and Cost Management** -> **Budgets** -> **Create budget**.
2. Choose **Use a template (simplified)** -> **Monthly cost budget** (or **Zero spend budget** if staying strictly inside Free Tier).
3. Set Budget amount = **$5.00** -> enter your email -> click **Create budget**.

---

## Step 2 — IAM Security Setup (Never Use Root Keys)

1. In **IAM -> Security credentials**, turn on **MFA** on your Root user.
2. **Create IAM Role for EC2** (`vigil-ec2-role`):
   - Trusted entity: **AWS Service -> EC2**
   - Attach policies:
     - `AmazonEC2ContainerRegistryReadOnly`
     - `CloudWatchAgentServerPolicy`
     - Inline S3 policy scoped strictly to your backup bucket (`s3:PutObject`, `s3:ListBucket` on `arn:aws:s3:::vigil-ai-backups-*/*`)
3. **Create IAM User for GitHub Actions** (`vigil-github-deployer`):
   - Attach `AmazonEC2ContainerRegistryPowerUser`
   - Create Access Key (**Third-party service** -> GitHub Actions) and save `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

---

## Step 3 — Create ECR Repositories & S3 Bucket (`ap-south-1`)

1. **Amazon ECR -> Repositories -> Create repository** (Private) for each of:
   - `vigil-ai-ai-service`
   - `vigil-ai-backend`
   - `vigil-ai-frontend`
   *(Optional: add a Lifecycle Policy expiring untagged images older than 3 days to keep storage near $0.)*
2. **Amazon S3 -> Create bucket**:
   - Name: e.g. `vigil-ai-backups-vanshika` (must be globally unique)
   - Keep **Block all public access** enabled (`ON`).

---

## Step 4 — Launch EC2 Instance & Security Group

1. Open **EC2 -> Launch instance**:
   - **Name:** `vigil-ai-prod`
   - **AMI:** Ubuntu Server 24.04 LTS
   - **Instance type:** `t3.micro` (Free Tier) or `t3.small` (recommended if using promotional credits)
   - **Key pair:** Create `.pem` key pair (download & save securely; paste its contents into GitHub secret `EC2_SSH_KEY`)
   - **Storage:** 20 GB `gp3`
   - **Advanced -> IAM instance profile:** Select `vigil-ec2-role`
2. **Security Group Rules (Strict Least Exposure):**
   - Allow **SSH (22)** -> Source: **My IP** (and temporarily/or GitHub Actions runner if using SSH CD; prefer SSM/self-hosted runner in stricter orgs)
   - Allow **HTTP (80)** -> Source: `0.0.0.0/0` (Nginx frontend)
   - Allow **HTTPS (443)** -> Source: `0.0.0.0/0` (once attaching a domain + Certbot TLS)
   - **NEVER open ports `5432`, `5433`, `6379`, `6380`, `5001`, or `8001` publicly!** `docker-compose.prod.yml` binds only port `80` to the host.

---

## Step 5 — Bootstrap EC2 & Configure Secrets

SSH into your EC2 instance:
```bash
chmod 400 ~/Downloads/vigil-ai-key.pem
ssh -i ~/Downloads/vigil-ai-key.pem ubuntu@<EC2_PUBLIC_IP>
```

Copy `deploy/ec2-setup.sh` or run it once on the instance, then create `~/vigil-ai/.env`:
```bash
mkdir -p ~/vigil-ai
cat > ~/vigil-ai/.env <<'EOF'
AWS_ECR_REGISTRY=<ACCOUNT_ID>.dkr.ecr.ap-south-1.amazonaws.com
ECR_REPO_PREFIX=vigil-ai
POSTGRES_USER=vigil
POSTGRES_PASSWORD=<STRONG_RANDOM_PASSWORD>
POSTGRES_DB=vigil
JWT_SECRET=<STRONG_32_PLUS_CHAR_SECRET>
JWT_REFRESH_SECRET=<STRONG_32_PLUS_CHAR_SECRET>
INTERNAL_SERVICE_SECRET=<STRONG_INTERNAL_SECRET>
WEBHOOK_SECRET=<STRONG_WEBHOOK_SECRET>
FRONTEND_URL=http://<EC2_PUBLIC_IP>
GROQ_API_KEY=<YOUR_GROQ_KEY>
GROQ_MODEL=openai/gpt-oss-120b
GROQ_FAST_MODEL=openai/gpt-oss-20b
EOF
chmod 600 ~/vigil-ai/.env
```

Enable CloudWatch Agent & Daily S3 PostgreSQL Backups on EC2:
```bash
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl \
  -a fetch-config -m ec2 -s -c file:$HOME/vigil-ai/deploy/cloudwatch-agent-config.json

# Test manual S3 backup:
S3_BACKUP_BUCKET=vigil-ai-backups-vanshika bash ~/vigil-ai/deploy/s3-backup.sh
```

---

## Step 6 — Configure GitHub Actions CD

In your GitHub repo (`vanshikaaaaa45/vigil-ai` -> **Settings -> Secrets and variables -> Actions**):
- **Secrets:**
  - `AWS_ACCESS_KEY_ID`
  - `AWS_SECRET_ACCESS_KEY`
  - `AWS_REGION` (e.g. `ap-south-1`)
  - `EC2_HOST` (`<EC2_PUBLIC_IP>`)
  - `EC2_USER` (`ubuntu`)
  - `EC2_SSH_KEY` (full `.pem` private key)
- **Variables:**
  - `AWS_DEPLOY_ENABLED` = `true`

Trigger **Actions -> Deploy VIGIL-AI to AWS -> Run workflow**! Once finished, open `http://<EC2_PUBLIC_IP>` from any browser in the world!


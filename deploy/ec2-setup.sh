#!/usr/bin/env bash
set -euo pipefail

# Bootstrap script for Ubuntu 24.04 / 22.04 EC2 instance (t3.micro or t3.small).
# Installs Docker Engine, Docker Compose plugin, AWS CLI v2, and configures 2GB swap.

sudo apt-get update -y
sudo apt-get install -y ca-certificates curl gnupg unzip

# 1) Configure 2 GB swap so Free-Tier 1 GB instances stay stable during deploys
if ! swapon --show | grep -q '/swapfile'; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

# 2) Install Docker Engine & Compose v2
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
fi

# 3) Install AWS CLI v2 (for ECR login, S3 backups, and CloudWatch log shipping)
if ! command -v aws >/dev/null 2>&1; then
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "/tmp/awscliv2.zip"
  unzip -q /tmp/awscliv2.zip -d /tmp
  sudo /tmp/aws/install
  rm -rf /tmp/aws /tmp/awscliv2.zip
fi

# 4) Install Amazon CloudWatch Agent (optional; reads deploy/cloudwatch-agent-config.json)
if ! dpkg -l | grep -q amazon-cloudwatch-agent; then
  curl -fsSL "https://s3.amazonaws.com/amazoncloudwatch-agent/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb" -o "/tmp/cw.deb"
  sudo dpkg -i /tmp/cw.deb || true
  rm -f /tmp/cw.deb
fi

mkdir -p "$HOME/vigil-ai"
echo "EC2 bootstrap complete. Re-login (or run 'newgrp docker') before running docker commands."


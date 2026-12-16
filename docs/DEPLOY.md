# VIGIL-AI Deployment Guide

> **Note:** Actual cloud/EC2 deployment is performed by the user. The AWS workflow (`.github/workflows/deploy-aws.yml`) and `deploy/` scripts are **experimental and untested** against live AWS infrastructure in this repository.

## 1. Local Development (Docker Compose)

1. Copy `.env.example` to `.env` at the repo root and fill in non-empty values for:
   - `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`
   - `INTERNAL_SERVICE_SECRET`
   - `JWT_SECRET`, `JWT_REFRESH_SECRET`
   - `GROQ_API_KEY` (optional; falls back to deterministic correlation if unset)
2. Start all services:
   ```bash
   docker compose up -d --build
   ```
   - `ai-service` port `8001` is **not** published on the host in `docker-compose.yml`; only `backend` (`5001`) and `frontend` (`5173`) are exposed.
   - `ENABLE_DEMO=true` is enabled in dev compose so the 1-click outage simulator works locally (`NODE_ENV=development`).

## 2. Production Docker Compose (`docker-compose.prod.yml`)

1. Ensure `.env` on the target host sets all required variables:
   - `POSTGRES_PASSWORD`
   - `INTERNAL_SERVICE_SECRET`
   - `JWT_SECRET` (32+ chars)
   - `JWT_REFRESH_SECRET` (32+ chars)
   - `FRONTEND_URL`
   - `AWS_ECR_REGISTRY` (if pulling from ECR)
   - Optional: `GROQ_API_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`
2. Validate compose configuration:
   ```bash
   docker compose -f docker-compose.prod.yml config -q
   ```
3. Start the stack (only Nginx frontend port `80` is exposed publicly):
   ```bash
   docker compose --env-file .env -f docker-compose.prod.yml up -d
   ```
4. Run database migrations:
   ```bash
   docker compose exec backend node migrations/run.js
   ```
5. Run the smoke script (in non-production staging with `ENABLE_DEMO=true` if testing the simulator):
   ```bash
   chmod +x scripts/smoke_prod.sh
   BASE_URL=http://localhost ./scripts/smoke_prod.sh
   ```
   In production (`NODE_ENV=production`), `POST /api/ai/simulate-outage` is disabled and returns `404`.

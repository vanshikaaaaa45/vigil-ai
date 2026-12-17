# VIGIL-AI

**Event-Driven Observability & Bounded Agentic SRE Incident Investigation Platform**

> **Watch** (Uptime Monitors) · **Stream** (Logs & Alert Rules) · **Relay** (Webhooks) · **AI War Room** (LangGraph + FastMCP + pgvector + Human-in-the-Loop)

VIGIL-AI combines a multi-tenant observability backend (Node.js, Express, BullMQ, PostgreSQL, Redis) with an internal Python FastAPI AI investigation service (LangGraph + FastMCP + pgvector). When failures occur across uptime checks, log alert rules, or webhook deliveries, VIGIL correlates cross-pillar telemetry, proposes an allowlisted remediation action, and pauses at an atomic **Human-in-the-Loop (HITL)** approval gate before executing any side effects.

---

## Architecture

```text
React 18 + Vite UI (AI War Room · Watch · Stream · Relay)
        │  REST (/api/*) + Socket.IO (real-time ai:investigation events)
        ▼
Node.js + Express + BullMQ Backend (:5001)
  ├─ Watch Ping Worker  (down / SLA breach) ────────┐
  ├─ Stream Alert Rules (error log bursts) ──────────┼─► aiTriggerGuard (rate/cooldown/dedupe/budget)
  ├─ Relay Webhook Fanout (final delivery fail) ─────┤     └─► POST /investigate (x-internal-secret)
  └─ Demo Simulator (/api/ai/simulate-outage, ENABLE_DEMO=true)
                                                     ▼
                                     Python FastAPI AI Service (internal :8001)
                                       ├─ mode=pipeline (default): triage -> gather_telemetry -> recall_memory -> synthesize_rca
                                       ├─ mode=agent: bounded tool-calling loop (MAX_STEPS=6, Pydantic args, server user_id)
                                       ├─ [HITL PAUSE: atomic DB claim + interrupt_before execute_action]
                                       ├─ FastMCP Server (6 tenant-isolated tools, stdio & in-process)
                                       └─ ActionExecutor ──► POST /api/ai/internal/execute-action
                                                     │        └─► action_executions (atomic claim & idempotency)
                                                     ▼
                           PostgreSQL 16 + pgvector (:5433)  &  Redis 7 (:6380)
```

---

## Key Features

### Observability SaaS Layer
- **Watch (Uptime):** Scheduled BullMQ HTTP checks with latency/SLA tracking, maintenance windows, and automatic incident creation/resolution.
- **Stream (Logs & Alerts):** Structured log ingestion (`X-API-Key` or JWT) with configurable alert rules and cooldowns.
- **Relay (Webhooks):** Event ingestion, HMAC-signed webhook fanout with retries, and delivery audit logs.

### Agentic AI & Remediation Layer
- **Two Investigation Modes:**
  - `mode=pipeline` *(default)*: Deterministic LangGraph workflow gathering cross-pillar evidence in parallel via FastMCP.
  - `mode=agent`: Bounded LLM tool-calling loop (`MAX_STEPS=6`, token/time budgets, duplicate-call detection, Pydantic argument validation, server-side `user_id` injection, and full `agent_trace` persistence).
- **6 Tenant-Scoped FastMCP Tools (`mcp==1.12.4`):** `get_monitor_metrics`, `get_past_incidents`, `search_logs`, `get_error_spikes`, `get_failed_relay_deliveries`, and `search_similar_incidents`.
- **Approval & Execution Lifecycle:** `investigating` → `awaiting_approval` → `approved` → `executing` → `completed` (or `execution_failed`). Approval uses an atomic SQL claim (`WHERE status='awaiting_approval' RETURNING *`) returning `409 Conflict` on concurrent/duplicate approvals, backed by `action_executions` (`UNIQUE (investigation_id, execution_key)`) and startup crash recovery.
- **Real Escalation:** `escalate_incident_report` sends notifications through SSRF-guarded Slack-compatible webhooks (5s timeout, bounded retries) and existing SMTP email.
- **Episodic Memory (`pgvector`):** Configurable `EMBEDDING_BACKEND=hash|minilm` (`hash` is deterministic lexical n-gram hashing by default; `minilm` uses `all-MiniLM-L6-v2` when `sentence-transformers` is installed).
- **Security & Cost Controls:** Constant-time `x-internal-secret` auth on all non-`/health` AI endpoints, port `8001` unpublished in Compose, strict callback verification against persisted `proposed_action`, IDOR ownership checks (including monitor charts), outbound SSRF guard (IPv4/IPv6/alternate encodings/redirects), `<UNTRUSTED_TELEMETRY>` prompt-injection delimiters, and Redis/Postgres trigger-storm deduplication & daily budgets.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 18, Vite, TanStack Query, Socket.IO Client, Recharts |
| **Backend API & Workers** | Node.js 20, Express, BullMQ, PostgreSQL (`pg`), Redis (`ioredis`), Nodemailer |
| **AI Microservice** | Python 3.11, FastAPI, LangGraph, FastMCP, Groq (`langchain-groq`), Pydantic v2, `psycopg`, `pgvector` |
| **Infrastructure & CI** | Docker Compose (`pgvector/pgvector:pg16`, `redis:7-alpine`, Nginx), GitHub Actions |

---

## Quick Start (Docker Compose)

```bash
git clone https://github.com/vanshikaaaaa45/vigil-ai.git
cd vigil-ai
cp .env.example .env   # Fill in POSTGRES_*, INTERNAL_SERVICE_SECRET, JWT_*, and optional GROQ_API_KEY
docker compose up -d --build
```

- **React War Room UI:** `http://localhost:5173`
- **Node.js API:** `http://localhost:5001/api/health`
- **Python AI Service:** Internal to `vigil-net` (port `8001` is not published on the host)
- **PostgreSQL + pgvector:** `localhost:5433`
- **Redis:** `localhost:6380`

To run the API smoke check (with `ENABLE_DEMO=true` in local dev):
```bash
BASE_URL=http://localhost:5001 ./scripts/smoke_prod.sh
```

---

## Evaluation Results

Deterministic, non-LLM-judge scoring across 20 scenarios (12 standard, 4 noisy/insufficient-evidence, 4 recurrence) in [ai-service/eval/](ai-service/eval/run_eval.py):

| Mode | Status | Root-Cause Top-1 | Action Correct | Blast Precision / Recall | Avg Tool Calls | Avg Latency | Avg Tokens |
|---|---|---:|---:|---:|---:|---:|---:|
| `heuristic` (20 scenarios) | `EXECUTED_HEURISTIC` | 90.00% | 100.00% | 100.00% / 100.00% | 6.0 | 1.78 ms | 0 |
| `pipeline+scripted_llm` (20 scenarios) | `EXECUTED_MOCK` | 100.00% | 100.00% | 100.00% / 100.00% | 6.0 | 1.68 ms | 0 |
| `agent+scripted_llm` (20 scenarios) | `EXECUTED_MOCK` | 90.00% | 100.00% | 100.00% / 100.00% | 3.2 | 1.88 ms | 619.5 |
| `pipeline+groq` (6 scenarios) | `EXECUTED_REAL_SERVICE` | 83.33% | 66.67% | 69.45% / 75.00% | 6.0 | 1739.17 ms | 0 |
| `agent+groq` (6 scenarios*) | `EXECUTED_REAL_SERVICE` | 100.00% | 33.33% | 100.00% / 91.67% | 1.83 | 15909.95 ms | 2053.3 |

*\*Note: On `agent+groq`, the last 3 scenarios hit Groq's 100 RPD free-tier cap and fell back cleanly to `heuristic_fallback`.*

Recurrence ablation (4 recurrence scenarios): **50.00%** top-1 accuracy with episodic memory vs **25.00%** without memory.

Run locally:
```bash
cd ai-service
.venv/bin/python -m eval.run_eval
# With live Groq key:
.venv/bin/python -m eval.run_eval --live-groq
```

---

## Running Tests

```bash
# Python AI Service (25 tests, including real pgvector Postgres 10-thread concurrency & crash recovery)
cd ai-service
TEST_DATABASE_URL="postgresql://vigil:vigil_dev_pass@localhost:5433/vigil" .venv/bin/pytest -v tests/

# Node.js Backend (10 tests: SSRF, trigger storms, callback verification, monitor chart IDOR, real Postgres & Redis)
cd backend
TEST_DATABASE_URL="postgresql://vigil:vigil_dev_pass@localhost:5433/vigil" TEST_REDIS_URL="redis://localhost:6380" node --test tests/*.test.js

# SDKs & Frontend Build
cd vigil-sdk-py && ../ai-service/.venv/bin/pytest -v test_vigil_client.py
cd vigil-sdk && NODE_PATH=../backend/node_modules node --test test/index.test.js
cd frontend && npm run build
```

---

## Verification Status

- **Implemented & Automated-Test Verified:** AI service `x-internal-secret` auth, production weak-secret rejection, atomic HITL approval (`409` on 10 concurrent threads on real PostgreSQL), `action_executions` idempotency & crash recovery, callback ownership/proposal verification, monitor chart IDOR fix, outbound SSRF guard, trigger-storm dedupe/budgeting on real Redis/Postgres, `<UNTRUSTED_TELEMETRY>` prompt-injection defenses, `mode=agent` bounded loop, real `escalate_incident_report`, demo simulator gating (`ENABLE_DEMO=true`), SDK tests, and Vite build.
- **Live Integration Verified:** Docker Compose local stack (`./scripts/smoke_prod.sh`), container auth check (`health: 200`, `unauth /mcp/tools: 401`), Playwright E2E (`2/2` approve + reject flows in `frontend/tests/smoke.spec.mjs`), live Groq evaluation (`--live-groq --limit 6`), GitHub Actions CI (`ubuntu-24.04` with PostgreSQL 16 + `pgvector` and Redis), and EC2 `docker-compose.prod.yml` deployment (`/api/health` 200).
- **Mocked:** `scripted_llm` evaluation runs, `MemoryStore`/`ScriptedCursor` unit tests, and SDK HTTP mocks.
- **Not Implemented / Pending:** `langgraph-checkpoint-postgres` (uses `MemorySaver` + database-backed state reconstruction on restart).

---

## Project Structure

```text
├── ai-service/          # Python FastAPI, LangGraph (pipeline & agent), FastMCP server, eval suite & pytest
├── backend/             # Node.js Express API, BullMQ workers, migrations (001-011), SSRF/trigger guards & tests
├── frontend/            # React 18 + Vite UI (Watch, Stream, Relay, AI War Room) & Playwright smoke spec
├── vigil-sdk/           # Node.js telemetry SDK + tests
├── vigil-sdk-py/        # Python telemetry SDK + tests
├── deploy/              # EC2 setup, CloudWatch config & S3 backup scripts
├── scripts/             # Production/compose smoke test script
├── docker-compose.yml
└── docker-compose.prod.yml
```

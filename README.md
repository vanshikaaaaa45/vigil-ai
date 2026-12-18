# VIGIL-AI

**Event-Driven Observability & Bounded Agentic SRE Incident Investigation Platform**

> **Watch** (Uptime Monitors) · **Stream** (Logs & Alert Rules) · **Relay** (Webhooks) · **AI War Room** (LangGraph + FastMCP + pgvector + Human-in-the-Loop)

- **Live Demo (AWS EC2):** `http://13.239.146.191` *(login required; `ENABLE_DEMO=false` in production)*
- **GitHub:** `https://github.com/vanshikaaaaa45/vigil-ai`

---

## Overview & Problem Solved

When production incidents hit, engineers lose critical MTTR jumping between uptime monitors, application logs, and webhook delivery queues before deciding on a safe fix. **VIGIL-AI** unifies all three observability pillars with an internal Python FastAPI + LangGraph investigation service. When a failure occurs, VIGIL-AI correlates cross-pillar telemetry through a 6-tool read-only FastMCP server, recalls similar past incidents via `pgvector`, proposes an allowlisted remediation action, and pauses at an **atomic Human-in-the-Loop (HITL) approval gate** before executing any side effects.

---

## Architecture

```text
React 18 + Vite UI (AI War Room · Watch · Stream · Relay)
        │  REST (/api/*) + Socket.IO (real-time ai:investigation events)
        ▼
Node.js + Express + BullMQ Backend (:5001)
  ├─ Watch Ping Worker  (down / SLA breach) ────────┐
  ├─ Stream Alert Rules (error log bursts) ──────────┼─► aiTriggerGuard (Postgres advisory lock + Redis Lua)
  ├─ Relay Webhook Fanout (final delivery fail) ─────┤     └─► POST /investigate (x-internal-secret)
  └─ Demo Simulator (/api/ai/simulate-outage, dev) ──┘
                                                     ▼
                                     Python FastAPI AI Service (internal :8001)
                                       ├─ mode=pipeline (default): triage -> gather_telemetry -> recall_memory -> synthesize_rca
                                       ├─ mode=agent: bounded tool-calling loop (MAX_STEPS=6, Pydantic args, server user_id)
                                       ├─ [HITL PAUSE: atomic DB claim + interrupt_before execute_action]
                                       ├─ FastMCP Server (6 tenant-isolated tools, stdio & in-process)
                                       └─ ActionExecutor ──► POST /api/ai/internal/execute-action
                                                     │        └─► action_executions (atomic lease & idempotency)
                                                     ▼
                           PostgreSQL 16 + pgvector (:5433)  &  Redis 7 (:6380)
```

---

## How the End-to-End Workflow Works

1. **Incident Trigger & Deduplication:** A BullMQ ping failure (`Watch`), sliding-window log alert (`Stream`), or exhausted webhook retry (`Relay`) calls `aiTriggerGuard`, which acquires a PostgreSQL advisory lock for open-investigation deduplication and atomically reserves cooldown/daily-budget quota via a Redis Lua script.
2. **Telemetry Gathering (`pipeline` or `agent`):**
   - `mode=pipeline` *(default, also used by the War Room manual modal)* runs a deterministic LangGraph flow that queries all 6 FastMCP telemetry tools in parallel.
   - `mode=agent` *(available via `POST /api/ai/investigate` with `mode="agent"`)* runs a bounded `ChatGroq.bind_tools` loop (`agent_max_steps=6`, `agent_max_tokens=12000`, `agent_timeout_seconds=30s`, strict `extra="forbid"` Pydantic argument schemas, server-injected `user_id`, and `agent_trace` persistence).
3. **Episodic Memory & RCA:** `recall_memory` queries `incident_memory_vectors` (`pgvector`) scoped by `user_id`. `synthesize_rca` generates a structured `RCADiagnosis` (falling back deterministically to `_heuristic_rca` if Groq is unavailable/rate-limited) and pauses at `interrupt_before=["execute_action"]`.
4. **Atomic HITL Approval & Execution:** An engineer approves or rejects in the React War Room. `claim_investigation_for_resolution` atomically claims `WHERE status='awaiting_approval'` (returning `409 Conflict` to concurrent approvers), verifies the canonical SHA-256 `proposal_hash`, acquires an `action_executions` lease, and executes one of 4 allowlisted actions (`replay_relay_deliveries`, `trigger_monitor_check`, `create_maintenance_window`, `escalate_incident_report`).

---

## Key Features & Security Controls

- **Watch, Stream & Relay:** BullMQ HTTP checks with maintenance windows, structured log ingestion (`X-API-Key` / JWT) with Socket.IO live streaming, and HMAC-SHA256 signed webhook delivery with exponential retries (`5s`, `30s`, `120s`).
- **6 Tenant-Scoped FastMCP Tools (`mcp==1.12.4`):** `get_monitor_metrics`, `get_past_incidents`, `search_logs`, `get_error_spikes`, `get_failed_relay_deliveries`, and `search_similar_incidents` (in-process & `stdio` transports).
- **Crash Recovery:** Missing `MemorySaver` snapshots on restart trigger PostgreSQL state rehydration, and a 30s background `_recovery_loop` (`pg_try_advisory_lock(904217)`) reconciles interrupted `approved`/`executing` runs.
- **Security Hardening:** Constant-time `x-internal-secret` auth, port `8001` unpublished on host, outbound DNS-pinned SSRF guard (`backend/utils/ssrfGuard.js`), `<UNTRUSTED_TELEMETRY>` prompt-injection delimiters with byte caps, team RBAC (`viewer` blocked from mutations), and IDOR ownership checks.
- **Episodic Memory (`pgvector`):** Configurable `EMBEDDING_BACKEND=hash|minilm` (`hash` is deterministic 384-dim lexical n-gram hashing by default; `minilm` uses `all-MiniLM-L6-v2` when `sentence-transformers` is installed).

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
- **Python AI Service:** Internal to `vigil-net` (port `8001` not published on host)
- **PostgreSQL + pgvector:** `localhost:5433` · **Redis:** `localhost:6380`

Run the local smoke check (with `ENABLE_DEMO=true`):
```bash
BASE_URL=http://localhost:5001 ./scripts/smoke_prod.sh
```

---

## Evaluation & Test Results

### Investigation Evaluation (`ai-service/eval/run_eval.py`)
Deterministic scoring across 20 scenarios (12 standard, 4 noisy/insufficient-evidence, 4 recurrence) in `ai-service/eval/results/eval_results.json`:

| Mode | Execution Type | Root-Cause Top-1 | Action Correct | Blast P / R | Avg Tool Calls | Avg Latency | Avg Tokens |
|---|---|---:|---:|---:|---:|---:|---:|
| `heuristic` (20 scenarios) | `EXECUTED_HEURISTIC` | 90.00% | 100.00% | 100% / 100% | 6.0 | 1.78 ms | 0 |
| `pipeline+scripted_llm` (20) | `EXECUTED_MOCK` | 100.00% | 100.00% | 100% / 100% | 6.0 | 1.68 ms | 0 |
| `agent+scripted_llm` (20) | `EXECUTED_MOCK` | 90.00% | 100.00% | 100% / 100% | 3.2 | 1.88 ms | 619.5 |
| `pipeline+groq` (6 scenarios) | `EXECUTED_REAL_SERVICE` | 83.33% | 66.67% | 69.45% / 75.00% | 6.0 | 1739.17 ms | 0 |
| `agent+groq` (6 scenarios*) | `EXECUTED_REAL_SERVICE` | 100.00% | 33.33% | 100% / 91.67% | 1.83 | 15909.95 ms | 2053.3 |

*\*On `agent+groq`, the last 3 scenarios hit Groq's 100 RPD free-tier cap and fell back cleanly to `heuristic_fallback`. Recurrence ablation (4 scenarios): **50.00%** top-1 accuracy with episodic memory vs **25.00%** without memory.*

### Running Tests

```bash
# Python unit tests (27 unit tests)
cd ai-service && .venv/bin/pytest -v tests/ --ignore=tests/test_postgres_integration.py

# Python real PostgreSQL + pgvector integration tests (10-thread concurrency, idempotency, crash recovery)
TEST_DATABASE_URL="postgresql://vigil:vigil_dev_pass@localhost:5433/vigil" .venv/bin/pytest -v tests/test_postgres_integration.py

# Node.js unit & real Postgres/Redis integration tests
cd backend && TEST_DATABASE_URL="postgresql://vigil:vigil_dev_pass@localhost:5433/vigil" TEST_REDIS_URL="redis://localhost:6380" node --test tests/*.test.js

# SDKs & Frontend Build
cd vigil-sdk-py && ../ai-service/.venv/bin/pytest -v test_vigil_client.py
cd vigil-sdk && NODE_PATH=../backend/node_modules node --test test/index.test.js
cd frontend && npm run build
```

### Verification Status
- **Automated Tests:** 27 Python unit tests, real PostgreSQL/`pgvector` concurrency & crash-recovery integration tests, Node.js SSRF/trigger-guard/IDOR tests, and Playwright E2E smoke spec (`frontend/tests/smoke.spec.mjs`).
- **Live Deployment:** Running on AWS EC2 (`http://13.239.146.191/api/health` returning `200 OK`).

---

## Project Structure

```text
├── ai-service/          # FastAPI, LangGraph (pipeline & agent), FastMCP server, eval suite & pytest
├── backend/             # Node.js Express API, BullMQ workers, SQL migrations (001-012), SSRF/trigger guards
├── frontend/            # React 18 + Vite UI (Watch, Stream, Relay, AI War Room) & Playwright smoke spec
├── vigil-sdk/           # Node.js telemetry SDK + tests
├── vigil-sdk-py/        # Python telemetry SDK + tests
├── scripts/             # Production/compose smoke test script
├── docker-compose.yml
└── docker-compose.prod.yml
```

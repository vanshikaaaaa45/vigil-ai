# VIGIL-AI — Event-Driven Observability & Autonomous SRE Investigation Platform

> **Watch (Uptime) · Stream (Logs & Alerts) · Relay (Webhooks) · AI SRE War Room (LangGraph + MCP + pgvector + Human-in-the-Loop)**

VIGIL-AI extends the VIGIL observability platform with an autonomous **Python / FastAPI / LangGraph** SRE microservice connected via **Model Context Protocol (MCP)** to correlate failures across uptime monitors, application error bursts, failed webhook deliveries, and `pgvector` episodic incident memory — pausing at a strict **Human-in-the-Loop (HITL)** approval gate before executing any remediation action.

---

## Architecture Overview

```text
React 18 + Vite UI (AI SRE War Room · Watch · Stream · Relay)
        │  REST (/api/*) + Socket.IO (live ai:investigation push)
        ▼
Node.js + Express + BullMQ Backend (:5001)
  ├─ Watch Ping Worker  (down / SLA slow) ──────────┐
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
                                                     │
                                                     ▼
                           PostgreSQL 16 + pgvector (:5433)  &  Redis 7 (:6380)
```

---

## Quick Start

```bash
cd VIGIL-UPDATED
cp .env.example .env   # Fill in secrets before starting
docker compose up --build
```

- **React War Room UI:** `http://localhost:5173`
- **Node.js API:** `http://localhost:5001/api/health`
- **Python AI Service:** Internal to `vigil-net` (port `8001` is not published on the host)
- **PostgreSQL + pgvector:** `localhost:5433`
- **Redis:** `localhost:6380`

See [docs/DEPLOY.md](docs/DEPLOY.md) for production compose steps and [ai-service/eval/results/eval_summary.md](ai-service/eval/results/eval_summary.md) for scenario evaluation output.

---

## Verification & Honesty Status

### Implemented
- Shared-secret authentication (`x-internal-secret` with constant-time compare) on all AI service endpoints except `/health`, with port `8001` unpublished in `docker-compose.yml`.
- Atomic HITL approval (`UPDATE ... WHERE id=%s AND user_id=%s AND status='awaiting_approval' RETURNING *`) returning `409 Conflict` on concurrent/duplicate approvals, recording `decided_by`, `decided_at`, and `execution_key`.
- `executeInternalAction` allowlist, payload schema validation, `execution_key` idempotency check, and `user_id` ownership verification (including `create_maintenance_window`).
- Trigger storm protection (`backend/services/aiTriggerGuard.js`): per-user rate limit, per-service cooldown, open-investigation dedupe/merge, and daily budget.
- Prompt injection delimiters (`<UNTRUSTED_TELEMETRY>`) and action allowlist sanitization.
- Bounded tool-calling agent mode (`mode=agent`, `MAX_STEPS=6`, token/time budget, duplicate-call detection, Pydantic argument validation, server-injected `user_id`, full `agent_trace`).
- 20-scenario evaluation suite (`ai-service/eval/`) with deterministic non-LLM scoring.
- Real `escalate_incident_report` via SSRF-guarded Slack webhook (timeout + retry limit) and SMTP email.
- `EMBEDDING_BACKEND=hash|minilm` toggle (default `hash` lexical n-gram hashing, not a trained model).
- Demo seed data isolated to `backend/services/demoOutage.js` and gated by `ENABLE_DEMO=true` and `NODE_ENV !== 'production'`.

### Automated-Test Verified
- Python unit & API tests (`ai-service/tests/`): AI service 401 auth, 409 double-approve, tenant isolation, prompt injection sanitization, `mode=agent` scripted loop, step limits, invalid arg rejection, model-supplied `user_id` ignored, MCP stdio & in-process tool discovery.
- Node unit tests (`backend/tests/`): SSRF guard, trigger storm 50-failures-to-1-investigation dedupe, daily budget cap, `executeInternalAction` validation, demo gating.
- SDK tests (`vigil-sdk/test/index.test.js`, `vigil-sdk-py/test_vigil_client.py`).
- Frontend Vite production build (`npm run build`).

### Mocked
- `pipeline+scripted_llm` and `agent+scripted_llm` in `ai-service/eval/run_eval.py` use deterministic scripted LLMs.
- Unit tests in `test_agent_phase3.py`, `test_agent_mode_priority2.py`, and `test_security_priority1.py` use `MemoryStore` and `ScriptedCursor`.

### Live Verification: Pending
- Live Groq LLM evaluation (`pipeline+groq`, `agent+groq`): `NOT RUN` (run `cd ai-service && .venv/bin/python -m eval.run_eval --live-groq`).
- Full `docker-compose.prod.yml` stack & `scripts/smoke_prod.sh` & Playwright E2E smoke test: `NOT RUN` locally (Docker daemon not running in this environment).
- AWS deployment (`.github/workflows/deploy-aws.yml`, `deploy/`): experimental, untested against live AWS; actual cloud deployment is performed by the user.

### Not Implemented
- LangGraph `PostgresSaver` checkpointer (`langgraph-checkpoint-postgres` is not in dependencies; intended restart behavior is atomic DB claim + state rebuild from `ai_investigations`).
- `sentence-transformers` pre-installed in `ai-service/requirements.txt` (`EMBEDDING_BACKEND=minilm` requires installing `sentence-transformers` separately).

# VIGIL-AI — Event-Driven Observability & Autonomous SRE Investigation Platform

> **Watch (Uptime) · Stream (Logs & Alerts) · Relay (Webhooks) · AI SRE War Room (LangGraph + MCP + pgvector + Human-in-the-Loop)**

VIGIL-AI extends the full-stack VIGIL observability platform with an autonomous **Python / FastAPI / LangGraph** SRE microservice connected via **Model Context Protocol (MCP)** to correlate failures across uptime monitors, application error bursts, failed webhook deliveries, and `pgvector` episodic incident memory — pausing at a strict **Human-in-the-Loop (HITL)** approval gate before executing any remediation action.

---

## Architecture Overview

```text
React 18 + Vite UI (AI SRE War Room · Watch · Stream · Relay)
        │  REST (/api/*) + Socket.IO (live ai:investigation push)
        ▼
Node.js + Express + BullMQ Backend (:5001)
  ├─ Watch Ping Worker  (down / SLA slow) ──────────┐
  ├─ Stream Alert Rules (error log bursts) ──────────┼─► POST /investigate
  ├─ Relay Webhook Fanout (final delivery fail) ─────┤
  └─ 1-Click Outage Simulator (/api/ai/simulate-outage)
                                                     ▼
                                     Python FastAPI AI Service (:8001)
                                       ├─ LangGraph StateGraph (MemorySaver)
                                       │    triage ─► gather_telemetry (MCP)
                                       │      ─► recall_memory (pgvector)
                                       │      ─► synthesize_rca (Groq / fallback)
                                       │      ─► [HITL PAUSE: interrupt_before execute_action]
                                       │      ─► execute_action ─► finalize_postmortem
                                       ├─ FastMCP Server (6 tenant-isolated tools, stdio & in-process)
                                       └─ ActionExecutor ──► POST /api/ai/internal/execute-action
                                                     │
                                                     ▼
                           PostgreSQL 16 + pgvector (:5433)  &  Redis 7 (:6380)
```

---

## Key Engineering Highlights

- **Event-Driven Cross-Pillar Correlation:** Failures in **Watch** (`backend/workers/ping.js`), **Stream** (`backend/controllers/logs.js`), and **Relay** (`backend/controllers/relay.js`) automatically trigger autonomous LangGraph investigations and stream results over Socket.IO.
- **Standardized Operational MCP Server (`mcp==1.12.4`):** Exposes 6 strictly `user_id`-scoped tools (`get_monitor_metrics`, `get_past_incidents`, `search_logs`, `get_error_spikes`, `get_failed_relay_deliveries`, `search_similar_incidents`) over both in-process async calls and `stdio` JSON-RPC transport.
- **Human-in-the-Loop Safety Gate:** Compiled with LangGraph `MemorySaver` + `interrupt_before=["execute_action"]`, ensuring zero mutating actions (such as Relay webhook replay or Watch checks) run without explicit human engineer approval (`POST /api/ai/investigations/:id/approve`).
- **pgvector Episodic Memory:** Approved resolutions are embedded into `incident_memory_vectors` (`vector(384)`) via a deterministic pure-Python n-gram embedder so recurring outages surface historical fixes via cosine similarity (`<=>`).
- **1-Click Cascading Outage Simulator:** `POST /api/ai/simulate-outage` injects correlated Watch 503, Stream DB pool exhaustion logs/alerts, and Relay 502 webhook failures to demonstrate end-to-end AI diagnosis and human-approved recovery in seconds.

---

## Quick Start (Full Docker Compose Stack)

```bash
cd VIGIL-UPDATED
cp .env.example .env
docker compose up --build
```

Services come up automatically with PostgreSQL migrations (`001`–`009`) applied:
- **React War Room UI:** `http://localhost:5173` (Nginx proxies `/api` and `/socket.io` -> `backend:5001`)
- **Node.js API:** `http://localhost:5001/api/health`
- **Python FastAPI AI Service & Swagger:** `http://localhost:8001/docs`
- **PostgreSQL + pgvector:** `localhost:5433`
- **Redis:** `localhost:6380`

> See [docs/TESTING_AND_VERIFICATION_GUIDE.md](docs/TESTING_AND_VERIFICATION_GUIDE.md) for local 4-terminal development mode, automated Pytest/Node/Vite checks, and live War Room verification steps.
> See [docs/ARCHITECTURE_AND_INTERVIEW_GUIDE.md](docs/ARCHITECTURE_AND_INTERVIEW_GUIDE.md) for deep design decisions and interview walkthroughs.


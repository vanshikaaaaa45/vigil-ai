# VIGIL-AI — Architecture, Design Decisions & Interview Guide

## 1. Problem Statement
Monitoring platforms notify engineers *that* something broke, but SREs still waste critical minutes jumping across 3 disconnected surfaces during an outage:
1. **Uptime checks (Watch):** Endpoint returning HTTP 503.
2. **Application logs & alerts (Stream):** Connection pool exhaustion logs flooding a service.
3. **Webhook deliveries (Relay):** Downstream partner webhooks failing with HTTP 502.

**VIGIL-AI** solves this by placing an autonomous **LangGraph** investigation agent directly on top of Watch, Stream, and Relay via **MCP**, synthesizing a single cross-pillar Root Cause Analysis + Blast Radius + safe Remediation Action that **pauses for human approval** before touching production state.

---

## 2. Repository File Map

```text
VIGIL-UPDATED/
├── docker-compose.yml                   # 5-service stack: pgvector, redis, ai-service, backend, frontend
├── .github/workflows/ci.yml             # CI: pytest (Python), node --check (JS), vite build (React)
├── ai-service/
│   ├── Dockerfile
│   ├── requirements.txt                 # FastAPI, LangGraph 0.2.28, LangChain-Groq, MCP 1.12.4, pgvector, Pytest
│   ├── app/
│   │   ├── main.py                      # /health, /ready, /mcp/tools, /investigate, /investigations, /approve
│   │   ├── config.py                    # Pydantic settings (ports 5433/6380/8001, Groq models)
│   │   ├── db.py                        # psycopg dict_row pool + health check
│   │   ├── telemetry_repo.py            # Strictly user_id-scoped SQL + 384-dim pure-Python embed_text()
│   │   ├── investigation_store.py       # CRUD for ai_investigations & incident_memory_vectors
│   │   ├── action_executor.py           # Executes human-approved remediation via Node /internal/execute-action
│   │   ├── mcp_client.py                # Dual in-process + stdio subprocess MCP client
│   │   ├── mcp_servers/vigil_mcp.py     # FastMCP server exposing 6 operational tools
│   │   └── agent/
│   │       ├── schemas.py               # Pydantic RCADiagnosis, BlastRadiusItem, ProposedAction, state
│   │       ├── nodes.py                 # triage, gather_telemetry, recall_memory, synthesize_rca, execute_action, postmortem
│   │       └── graph.py                 # LangGraph StateGraph + MemorySaver + interrupt_before=["execute_action"]
│   └── tests/
│       ├── test_health_phase1.py
│       ├── test_mcp_phase2.py
│       └── test_agent_phase3.py
├── backend/
│   ├── Dockerfile
│   ├── migrations/009_ai_investigations.sql  # vector extension, ai_investigations, incident_memory_vectors
│   ├── services/aiClient.js             # Fire-and-forget triggerInvestigation + Socket.IO broadcast
│   ├── controllers/ai.js                # /api/ai/* proxy, simulateOutage, executeInternalAction
│   ├── routes/index.js                  # JWT + team-owner guarded /api/ai/* routes
│   ├── workers/ping.js                  # Watch down / slow auto-investigation trigger
│   ├── controllers/logs.js              # Stream alert_events trigger
│   └── controllers/relay.js             # Relay final delivery failure trigger
└── frontend/
    ├── Dockerfile & nginx.conf          # Production Nginx static build + /api & /socket.io reverse proxy
    └── src/
        ├── App.jsx                      # /investigate route
        ├── components/shared/Layout.jsx # AI War Room sidebar nav + live HITL pending count badge
        └── pages/Investigate.jsx        # War Room UI (Queue, Blast Radius, HITL Approval, MCP Audit, Postmortem)
```

---

## 3. Key Technical & Architectural Decisions

1. **Why a Python AI Microservice alongside Node.js instead of rewriting VIGIL?**
   - VIGIL's existing Express API, JWT auth, BullMQ ping workers, and Socket.IO infrastructure are battle-tested in Node.js.
   - Python owns LangGraph, MCP Python SDK, Pydantic structured outputs, and `pgvector`. Separating them over clean HTTP boundaries + shared `x-internal-secret` mirrors production polyglot microservice teams.

2. **Why `FastMCP` over direct function calls inside agent nodes?**
   - Decouples telemetry access from the LangGraph agent via standardized JSON schemas (`inputSchema`), tool discovery (`/mcp/tools`), per-tool latency instrumentation, and `stdio` JSON-RPC transport compatibility (`python -m app.mcp_servers.vigil_mcp`).
   - Every tool enforces mandatory `user_id` parameter binding (`WHERE user_id = %s`) so multi-tenant SaaS isolation is never delegated to prompt instructions.

3. **Why LangGraph `interrupt_before=["execute_action"]`?**
   - Autonomous remediation (replaying failed webhooks, triggering checks, creating suppression windows) carries operational risk. Compiling the graph with `MemorySaver` and `interrupt_before=["execute_action"]` freezes graph state durably before `execute_action`, persists diagnosis to PostgreSQL, and waits for an explicit engineer decision (`POST /approve`).
   - If the FastAPI process restarts before human review, `InvestigationRunner.resolve_investigation()` automatically re-hydrates state from `ai_investigations` so approvals never dead-end.

4. **Why a Deterministic 384-dim Hash Embedder for Episodic Memory?**
   - Rather than bundling ~900 MB of PyTorch/HuggingFace transformer weights inside the observability microservice (slow Docker builds and memory overhead on small instances), `embed_text()` builds deterministic L2-normalized token + 3-gram vectors in `<1 ms` with zero ML runtime dependencies while storing standard `vector(384)` rows in `pgvector`.

---

## 4. Concise Interview Q&A Prompts
- **"Walk me through what happens when a monitor goes down in VIGIL-AI."**
  `workers/ping.js` opens a Watch `incidents` row and fires `triggerInvestigation()` to FastAPI `:8001`. LangGraph runs `triage`, then invokes 5 MCP tools concurrently via `asyncio.gather` across Watch (`monitors`), Stream (`log_entries`, `alert_events`), and Relay (`relay_deliveries`), plus `pgvector` similarity search (`incident_memory_vectors`). Groq (or deterministic fallback) returns `RCADiagnosis`, persists `awaiting_approval`, pauses before `execute_action`, and notifies the React War Room via Socket.IO.
- **"How do you prevent an AI agent from modifying the wrong tenant's data?"**
  Tenant `user_id` comes strictly from the verified JWT / team context (`resolveTeamOwner`) on the Node gateway, never from free-form LLM output, and `TelemetryRepository` and `InvestigationStore` enforce `user_id = %s` in every parameterized SQL statement.


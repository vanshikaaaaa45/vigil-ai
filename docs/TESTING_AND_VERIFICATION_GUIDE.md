# VIGIL-AI — Testing & Verification Guide

All verification commands below were tested directly against the `VIGIL-UPDATED` codebase.

---

## 1. Automated Verification (Pytest + Node Syntax + Vite Build)

### A. Python AI Service Suite (12 tests — Phase 1, 2 & 3)
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED/ai-service
./.venv/bin/python -m pytest -v tests/
```
Covers:
- `/health` & `/ready` probes + `009_ai_investigations.sql` migration validation
- Deterministic `embed_text()` normalization and cosine ranking
- Strict `user_id` SQL binding across Watch, Stream, Relay, Memory, and `InvestigationStore`
- In-process `FastMCP` tool calls + live subprocess `stdio` MCP tool discovery + `GET /mcp/tools`
- End-to-end LangGraph cross-pillar correlation, `interrupt_before=["execute_action"]` HITL pause/resume, human rejection safety, `incident_memory_vectors` saving, and tenant isolation on `/investigations/{id}`

### B. Node.js Backend Syntax Checks
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED
node --check backend/server.js
node --check backend/routes/index.js
node --check backend/controllers/ai.js
node --check backend/controllers/logs.js
node --check backend/controllers/relay.js
node --check backend/workers/ping.js
node --check backend/services/aiClient.js
node --check backend/migrations/run.js
```

### C. React Frontend Production Build
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED/frontend
npm run build
```

---

## 2. Running Locally in 4 Terminal Tabs (Recommended for Active Development)

*(Uses ports `5433` for Docker pgvector Postgres and `6380` for Docker Redis so local macOS Postgres/Redis on `5432`/`6379` do not conflict.)*

### Terminal 1 — Database, Redis & Migrations
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED
docker compose up -d postgres redis
cd backend
DATABASE_URL=postgresql://vigil:vigil_dev_pass@localhost:5433/vigil npm run migrate
```

### Terminal 2 — Python FastAPI AI Service (`:8001`)
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED/ai-service
DATABASE_URL=postgresql://vigil:vigil_dev_pass@localhost:5433/vigil \
REDIS_URL=redis://localhost:6380 \
./.venv/bin/uvicorn app.main:app --reload --port 8001
```
Quick check:
```bash
curl -s http://localhost:8001/ready
curl -s http://localhost:8001/mcp/tools | python3 -m json.tool
```

### Terminal 3 — Node.js Backend (`:5001`)
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED/backend
DATABASE_URL=postgresql://vigil:vigil_dev_pass@localhost:5433/vigil \
REDIS_URL=redis://localhost:6380 \
AI_SERVICE_URL=http://localhost:8001 \
npm run dev
```

### Terminal 4 — React Frontend (`:5173`)
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED/frontend
npm run dev
```

---

## 3. Running Everything via Full Docker Compose (Production Simulation)

If stopping local dev terminals first so ports `5001`, `5173`, `8001` are free:
```bash
cd /Users/vanshikachauhan/Desktop/AI_ENGINEER/VIGIL-UPDATED
docker compose up --build
```
Verify all services:
- `curl -s http://localhost:8001/ready`
- `curl -s http://localhost:5001/api/health`
- Open `http://localhost:5173`

---

## 4. End-to-End Live War Room Test Flow
1. Open `http://localhost:5173`, sign up / log in.
2. Click **AI War Room** in the left sidebar.
3. Verify the top badge displays **`LANGGRAPH + MCP ONLINE (6 TOOLS)`**.
4. Click **⚡ Simulate Outage**:
   - Inspect **Cross-Pillar Blast Radius**: should show `WATCH · UPTIME` (HTTP 503), `STREAM · LOGS` (PostgreSQL pool exhaustion logs), and `RELAY · WEBHOOK` (HTTP 502 delivery failures).
   - Inspect **MCP Tool Calls (6)**: verify latency metrics for all 6 operational MCP tools.
5. In the **HUMAN-IN-THE-LOOP APPROVAL REQUIRED** banner, add an optional engineering note and click **✓ Approve & Execute**:
   - Verify status switches to **`RESOLVED`** and **Postmortem Report** is generated.
   - Verify Watch monitor recovers to **`up`** and Relay webhook deliveries show **`delivered`**.
6. Click **⚡ Simulate Outage** a second time and inspect the **Episodic Memory (pgvector)** tab to confirm the previous outage & fix appear as a historical match.


"""FastAPI entrypoint for VIGIL-AI Agentic Incident Investigation service."""

from typing import Optional

from fastapi import FastAPI, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.agent.graph import get_runner
from app.agent.schemas import ApprovalRequest, InvestigateRequest
from app.config import get_settings
from app.db import check_db_health
from app.mcp_client import get_mcp_client

settings = get_settings()

app = FastAPI(
    title="VIGIL-AI Incident Investigation Service",
    description="LangGraph + MCP + pgvector autonomous root-cause investigation service for VIGIL.",
    version="0.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health():
    """Liveness probe."""
    return {"status": "ok", "service": "vigil-ai", "version": "0.1.0"}


@app.get("/ready")
async def ready():
    """Readiness probe verifying PostgreSQL and pgvector connectivity."""
    db_ok, detail = check_db_health()
    if not db_ok:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"status": "not_ready", "database": detail},
        )
    return {"status": "ready", "database": detail}


@app.get("/mcp/tools")
async def list_mcp_tools():
    """List operational Watch/Stream/Relay/Memory MCP tools exposed to the agent."""
    tools = await get_mcp_client().list_tools()
    return {"count": len(tools), "tools": tools}


@app.post("/investigate")
async def start_investigation(req: InvestigateRequest):
    """Run LangGraph cross-pillar investigation and pause for human approval."""
    runner = get_runner()
    return await runner.start_investigation(req)


@app.get("/investigations")
async def list_investigations(
    user_id: str = Query(..., min_length=1),
    status_filter: Optional[str] = Query(default=None, alias="status"),
    limit: int = Query(default=25, ge=1, le=100),
):
    """List AI investigations scoped strictly to the tenant user_id."""
    rows = get_runner().store.list_investigations(
        user_id=user_id,
        status=status_filter,
        limit=limit,
    )
    return {"count": len(rows), "investigations": rows}


@app.get("/investigations/{investigation_id}")
async def get_investigation(
    investigation_id: str,
    user_id: str = Query(..., min_length=1),
):
    """Retrieve a single tenant-scoped AI investigation."""
    row = get_runner().store.get_investigation(investigation_id=investigation_id, user_id=user_id)
    if not row:
        raise HTTPException(status_code=404, detail="Investigation not found")
    return row


@app.post("/investigations/{investigation_id}/approve")
async def approve_investigation(investigation_id: str, req: ApprovalRequest):
    """Resume a paused investigation with human approve/reject decision."""
    row = await get_runner().resolve_investigation(investigation_id=investigation_id, req=req)
    if not row:
        raise HTTPException(status_code=404, detail="Investigation not found")
    return row


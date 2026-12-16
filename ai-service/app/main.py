"""FastAPI entrypoint for VIGIL-AI Agentic Incident Investigation service."""

import hmac
from typing import Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.agent.graph import get_runner
from app.agent.schemas import ApprovalRequest, InvestigateRequest
from app.config import get_settings
from app.db import check_db_health
from app.mcp_client import get_mcp_client

settings = get_settings()


def verify_internal_secret(
    x_internal_secret: Optional[str] = Header(default=None, alias="x-internal-secret"),
) -> None:
    """Require constant-time matching shared secret on all non-health endpoints."""
    expected = get_settings().internal_service_secret
    if not expected or not x_internal_secret:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorized")
    if not hmac.compare_digest(x_internal_secret.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorized")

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


@app.get("/ready", dependencies=[Depends(verify_internal_secret)])
async def ready():
    """Readiness probe verifying PostgreSQL and pgvector connectivity."""
    db_ok, detail = check_db_health()
    if not db_ok:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"status": "not_ready", "database": detail},
        )
    return {"status": "ready", "database": detail}


@app.get("/mcp/tools", dependencies=[Depends(verify_internal_secret)])
async def list_mcp_tools():
    """List operational Watch/Stream/Relay/Memory MCP tools exposed to the agent."""
    tools = await get_mcp_client().list_tools()
    return {"count": len(tools), "tools": tools}


@app.post("/investigate", dependencies=[Depends(verify_internal_secret)])
async def start_investigation(req: InvestigateRequest):
    """Run LangGraph cross-pillar investigation and pause for human approval."""
    runner = get_runner()
    return await runner.start_investigation(req)


@app.get("/investigations", dependencies=[Depends(verify_internal_secret)])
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


@app.get("/investigations/{investigation_id}", dependencies=[Depends(verify_internal_secret)])
async def get_investigation(
    investigation_id: str,
    user_id: str = Query(..., min_length=1),
):
    """Retrieve a single tenant-scoped AI investigation."""
    row = get_runner().store.get_investigation(investigation_id=investigation_id, user_id=user_id)
    if not row:
        raise HTTPException(status_code=404, detail="Investigation not found")
    return row


@app.post("/investigations/{investigation_id}/approve", dependencies=[Depends(verify_internal_secret)])
async def approve_investigation(investigation_id: str, req: ApprovalRequest):
    """Resume a paused investigation with human approve/reject decision."""
    outcome, row = await get_runner().resolve_investigation(investigation_id=investigation_id, req=req)
    if outcome == "not_found" or not row:
        raise HTTPException(status_code=404, detail="Investigation not found")
    if outcome == "conflict":
        raise HTTPException(
            status_code=409,
            detail=f"Investigation already claimed or resolved (status={row.get('status')})",
        )
    return row


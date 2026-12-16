"""Phase 3 tests: LangGraph cross-pillar correlation, HITL pause/resume, episodic memory, and API."""

from __future__ import annotations

import uuid
from contextlib import contextmanager
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app import main as main_module
from app.action_executor import ActionExecutor
from app.agent.graph import InvestigationRunner
from app.agent.schemas import (
    ApprovalRequest,
    BlastRadiusItem,
    InvestigateRequest,
    ProposedAction,
    RCADiagnosis,
)
from app.config import Settings
from app.investigation_store import InvestigationStore
from app.mcp_client import VigilMCPClient
from app.mcp_servers.vigil_mcp import build_vigil_mcp_server
from app.telemetry_repo import TelemetryRepository


class MemoryStore:
    """In-memory drop-in matching InvestigationStore for unit/API testing."""

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}
        self.memories: list[dict] = []

    def create_investigation(self, **kwargs):
        inv_id = str(uuid.uuid4())
        row = {
            "id": inv_id,
            "user_id": kwargs["user_id"],
            "thread_id": kwargs["thread_id"],
            "trigger_type": kwargs["trigger_type"],
            "trigger_ref_id": kwargs.get("trigger_ref_id"),
            "service_name": kwargs.get("service_name"),
            "title": kwargs["title"],
            "severity": kwargs.get("severity", "high"),
            "status": "investigating",
            "root_cause": None,
            "confidence": 0.0,
            "blast_radius": [],
            "evidence": {},
            "mcp_tool_calls": [],
            "timeline": [],
            "similar_incidents": [],
            "proposed_action": None,
            "mode": kwargs.get("mode", "pipeline"),
            "agent_trace": [],
            "human_decision": None,
            "human_comment": None,
            "decided_by": None,
            "action_result": None,
            "postmortem_md": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        self.rows[inv_id] = row
        return dict(row)

    def update_investigation_diagnosis(self, **kwargs):
        row = self.rows.get(kwargs["investigation_id"])
        if not row or row["user_id"] != kwargs["user_id"]:
            return None
        row.update(
            {
                "status": kwargs["status"],
                "severity": kwargs["severity"],
                "service_name": kwargs["service_name"] or row.get("service_name"),
                "root_cause": kwargs["root_cause"],
                "confidence": kwargs["confidence"],
                "blast_radius": kwargs["blast_radius"],
                "evidence": kwargs["evidence"],
                "mcp_tool_calls": kwargs["mcp_tool_calls"],
                "timeline": kwargs["timeline"],
                "similar_incidents": kwargs["similar_incidents"],
                "proposed_action": kwargs["proposed_action"],
                "agent_trace": kwargs.get("agent_trace", []),
                "diagnosis_mode": kwargs.get("diagnosis_mode", "pipeline_heuristic"),
                "fallback_reason": kwargs.get("fallback_reason"),
                "incomplete": kwargs.get("incomplete", False),
                "budget_exhausted": kwargs.get("budget_exhausted", False),
            }
        )
        return dict(row)

    def claim_investigation_for_resolution(
        self,
        *,
        investigation_id: str,
        user_id: str,
        decision: str,
        human_comment: str,
        decided_by,
        execution_key,
    ):
        row = self.rows.get(investigation_id)
        if not row or row["user_id"] != user_id:
            return ("not_found", None)
        if row["status"] != "awaiting_approval":
            return ("conflict", dict(row))
        row["status"] = "approved" if decision == "approved" else "rejected"
        row["human_decision"] = decision
        row["human_comment"] = human_comment
        row["decided_by"] = decided_by
        row["decided_at"] = datetime.now(timezone.utc).isoformat()
        if decision == "approved" and not row.get("execution_key"):
            row["execution_key"] = execution_key
        return ("claimed", dict(row))

    def record_human_resolution(self, **kwargs):
        row = self.rows.get(kwargs["investigation_id"])
        if not row or row["user_id"] != kwargs["user_id"]:
            return None
        row.update(
            {
                "human_decision": kwargs["decision"],
                "human_comment": kwargs["human_comment"],
                "decided_by": kwargs["decided_by"],
                "status": kwargs["status"],
                "action_result": kwargs["action_result"],
                "postmortem_md": kwargs["postmortem_md"],
            }
        )
        return dict(row)

    def mark_failed(self, **kwargs):
        row = self.rows.get(kwargs["investigation_id"])
        if row and row["user_id"] == kwargs["user_id"]:
            row["status"] = "failed"

    def save_episodic_memory(self, **kwargs):
        mem = {"id": str(uuid.uuid4()), **kwargs}
        self.memories.append(mem)
        return mem

    def get_investigation(self, *, investigation_id: str, user_id: str):
        row = self.rows.get(investigation_id)
        if row and row["user_id"] == user_id:
            return dict(row)
        return None

    def list_investigations(self, *, user_id: str, status=None, limit: int = 25):
        items = [dict(r) for r in self.rows.values() if r["user_id"] == user_id]
        if status:
            items = [r for r in items if r["status"] == status]
        return items[:limit]


class ScriptedCursor:
    """Returns canned rows per SQL table signature so parallel MCP calls are order-independent."""

    def __init__(self) -> None:
        self._last_rows: list[dict] = []

    def execute(self, sql: str, params: tuple = ()) -> None:
        s = " ".join(sql.lower().split())
        if "from monitors" in s and "monitor_results" not in s:
            self._last_rows = [
                {
                    "id": "mon-1",
                    "name": "Payments API",
                    "url": "https://payments.internal/health",
                    "last_status": "down",
                    "last_response_ms": 5004,
                    "sla_ms": 1000,
                }
            ]
        elif "from monitor_results" in s:
            self._last_rows = [
                {
                    "id": "chk-1",
                    "monitor_id": "mon-1",
                    "monitor_name": "Payments API",
                    "is_up": False,
                    "status_code": 503,
                    "response_ms": 5004,
                    "error_message": "HTTP 503: upstream db timeout",
                    "checked_at": "2026-12-09T06:40:00Z",
                }
            ]
        elif "from log_entries" in s and "group by service" in s:
            self._last_rows = [
                {"service": "payments-api", "level": "error", "event_count": 34, "latest_at": "2026-12-09T06:40:10Z"}
            ]
        elif "from log_entries" in s:
            self._last_rows = [
                {
                    "id": "log-1",
                    "service": "payments-api",
                    "level": "error",
                    "message": "PostgreSQL connection pool exhausted after 5000ms",
                    "meta": {"pool": "primary"},
                    "timestamp": "2026-12-09T06:40:05Z",
                }
            ]
        elif "from alert_events" in s:
            self._last_rows = [
                {"id": "ae-1", "rule_name": "Payments 5xx spike", "service": "payments-api", "count": 34}
            ]
        elif "from relay_deliveries" in s:
            self._last_rows = [
                {
                    "delivery_id": "del-1",
                    "event_id": "evt-99",
                    "status": "failed",
                    "http_status": 502,
                    "channel_slug": "billing-webhooks",
                    "listener_name": "Ledger Sink",
                    "listener_url": "https://ledger.internal/hook",
                }
            ]
        elif "from incident_memory_vectors" in s:
            self._last_rows = [
                {
                    "id": "mem-1",
                    "service_name": "payments-api",
                    "summary_text": "PostgreSQL pool exhausted during traffic spike",
                    "resolution_text": "Replay failed billing webhooks & verify monitor health",
                    "similarity": 0.89,
                }
            ]
        else:
            self._last_rows = []

    def fetchall(self) -> list[dict]:
        return list(self._last_rows)

    def fetchone(self):
        return self._last_rows[0] if self._last_rows else None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None


class ScriptedConn:
    def cursor(self):
        return ScriptedCursor()

    def commit(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None


def _build_test_runner(executed_actions: list, llm_fn=None):
    @contextmanager
    def conn_factory():
        yield ScriptedConn()

    repo = TelemetryRepository(conn_factory=conn_factory)
    mcp_client = VigilMCPClient(in_process_server=build_vigil_mcp_server(repo=repo))
    store = MemoryStore()

    async def fake_exec(uid: str, action: dict):
        executed_actions.append({"user_id": uid, "action": action})
        return {"replayed": action.get("payload", {}).get("event_ids", [])}

    executor = ActionExecutor(settings=Settings(groq_api_key=""), handler=fake_exec)
    return InvestigationRunner(
        mcp_client=mcp_client,
        store=store,  # type: ignore[arg-type]
        action_executor=executor,
        settings=Settings(groq_api_key=""),
        llm_fn=llm_fn,
    )


@pytest.mark.anyio
async def test_langgraph_cross_pillar_correlation_and_hitl_approve():
    executed: list = []
    runner = _build_test_runner(executed)

    started = await runner.start_investigation(
        InvestigateRequest(
            user_id="tenant-1",
            trigger_type="watch_down",
            service_name="payments-api",
            title="Payments API 503 outage",
            symptom="Watch monitor down + billing webhook failures",
        )
    )

    # Paused right before execute_action
    assert started["status"] == "awaiting_approval"
    assert len(started["mcp_tool_calls"]) == 6
    pillars = {item["pillar"] for item in started["blast_radius"]}
    assert {"watch", "stream", "relay"}.issubset(pillars)
    assert started["proposed_action"]["action_type"] == "replay_relay_deliveries"
    assert executed == []  # Nothing mutated prior to human approval

    # Verify LangGraph thread really is paused at execute_action
    snap = runner.graph.get_state({"configurable": {"thread_id": started["thread_id"]}})
    assert snap.next == ("execute_action",)

    # Approve remediation
    outcome, resolved = await runner.resolve_investigation(
        investigation_id=started["id"],
        req=ApprovalRequest(
            user_id="tenant-1",
            decision="approved",
            comment="DB pool recovered; safe to replay webhooks",
        ),
    )

    assert outcome == "claimed"
    assert resolved is not None
    assert resolved["status"] == "completed"
    assert resolved["human_decision"] == "approved"
    assert resolved["action_result"]["executed"] is True
    assert len(executed) == 1
    assert "# Incident Postmortem:" in resolved["postmortem_md"]
    # Episodic memory saved on approved resolution
    assert len(runner.store.memories) == 1


@pytest.mark.anyio
async def test_hitl_rejection_skips_remediation_and_memory():
    executed: list = []

    async def scripted_llm(title: str, ctx: dict) -> RCADiagnosis:
        return RCADiagnosis(
            root_cause="Synthetic LLM diagnosis: connection pool exhaustion",
            confidence=0.92,
            severity="critical",
            service_name="payments-api",
            blast_radius=[
                BlastRadiusItem(component="Payments API", pillar="watch", impact_level="critical", detail="HTTP 503")
            ],
            proposed_action=ProposedAction(
                action_type="trigger_monitor_check",
                target_id="mon-1",
                target_label="Re-ping Payments API",
                reason="Check recovery",
                risk_level="low",
                payload={"monitor_id": "mon-1"},
            ),
        )

    runner = _build_test_runner(executed, llm_fn=scripted_llm)
    started = await runner.start_investigation(
        InvestigateRequest(user_id="tenant-1", trigger_type="manual", title="Manual DB check")
    )
    assert started["status"] == "awaiting_approval"
    assert "Synthetic LLM diagnosis" in started["root_cause"]

    outcome, rejected = await runner.resolve_investigation(
        investigation_id=started["id"],
        req=ApprovalRequest(user_id="tenant-1", decision="rejected", comment="Ongoing maintenance"),
    )
    assert outcome == "claimed"
    assert rejected is not None
    assert rejected["status"] == "rejected"
    assert rejected["action_result"]["executed"] is False
    assert executed == []
    assert runner.store.memories == []


def test_investigation_store_sql_and_tenant_binding():
    recorded_queries: list[tuple[str, tuple]] = []

    class RecordingCursor:
        def execute(self, sql: str, params: tuple = ()):
            recorded_queries.append((sql, params))

        def fetchone(self):
            return {"id": "11111111-1111-1111-1111-111111111111", "user_id": "22222222-2222-2222-2222-222222222222"}

        def fetchall(self):
            return [self.fetchone()]

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    class RecordingConn:
        def cursor(self):
            return RecordingCursor()

        def commit(self):
            return None

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    @contextmanager
    def rec_factory():
        yield RecordingConn()

    store = InvestigationStore(conn_factory=rec_factory)
    uid = "22222222-2222-2222-2222-222222222222"
    inv_id = "11111111-1111-1111-1111-111111111111"

    store.create_investigation(user_id=uid, thread_id="t-1", trigger_type="manual", title="Test outage")
    store.get_investigation(investigation_id=inv_id, user_id=uid)
    store.list_investigations(user_id=uid, status="awaiting_approval")
    store.save_episodic_memory(
        investigation_id=inv_id,
        user_id=uid,
        service_name="auth",
        summary_text="Redis OOM",
        resolution_text="Flush cache",
    )

    assert len(recorded_queries) == 4
    for sql, params in recorded_queries:
        assert uid in params


def test_fastapi_investigate_and_approve_endpoints_with_tenant_isolation(monkeypatch):
    executed: list = []
    runner = _build_test_runner(executed)
    monkeypatch.setattr(main_module, "get_runner", lambda: runner)

    headers = {"x-internal-secret": Settings().internal_service_secret}
    client = TestClient(main_module.app)
    resp = client.post(
        "/investigate",
        headers=headers,
        json={
            "user_id": "tenant-A",
            "trigger_type": "simulated",
            "service_name": "payments-api",
            "title": "Simulated Payment Outage",
        },
    )
    assert resp.status_code == 200
    inv = resp.json()
    assert inv["status"] == "awaiting_approval"

    # Tenant B cannot read Tenant A's investigation
    cross_tenant = client.get(f"/investigations/{inv['id']}", headers=headers, params={"user_id": "tenant-B"})
    assert cross_tenant.status_code == 404

    list_resp = client.get("/investigations", headers=headers, params={"user_id": "tenant-A"})
    assert list_resp.status_code == 200
    assert list_resp.json()["count"] == 1

    approve_resp = client.post(
        f"/investigations/{inv['id']}/approve",
        headers=headers,
        json={"user_id": "tenant-A", "decision": "approved", "comment": "Proceed"},
    )
    assert approve_resp.status_code == 200
    assert approve_resp.json()["status"] == "completed"
    assert len(executed) == 1


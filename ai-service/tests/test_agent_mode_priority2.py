"""Priority 2 tests: mode=agent bounded tool-calling loop, Pydantic validation, user_id injection."""

from __future__ import annotations

from contextlib import contextmanager

import pytest

from app.action_executor import ActionExecutor
from app.agent.graph import InvestigationRunner
from app.agent.schemas import (
    BlastRadiusItem,
    InvestigateRequest,
    ProposedAction,
    RCADiagnosis,
)
from app.config import Settings
from app.mcp_client import VigilMCPClient
from app.mcp_servers.vigil_mcp import build_vigil_mcp_server
from app.telemetry_repo import TelemetryRepository
from tests.test_agent_phase3 import MemoryStore, ScriptedCursor


class RecordingScriptedCursor(ScriptedCursor):
    def __init__(self) -> None:
        super().__init__()
        self.seen_params: list[tuple] = []

    def execute(self, sql: str, params: tuple = ()) -> None:
        self.seen_params.append(params)
        super().execute(sql, params)


def _make_agent_runner(
    *,
    cursor: RecordingScriptedCursor,
    agent_llm_fn,
    max_steps: int = 6,
) -> InvestigationRunner:
    class FakeConn:
        def cursor(self):
            return cursor

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    @contextmanager
    def conn_factory():
        yield FakeConn()

    server = build_vigil_mcp_server(repo=TelemetryRepository(conn_factory=conn_factory))
    mcp_client = VigilMCPClient(in_process_server=server)
    settings = Settings(groq_api_key="", agent_max_steps=max_steps)

    async def noop_handler(user_id: str, action: dict):
        return {"ok": True}

    return InvestigationRunner(
        mcp_client=mcp_client,
        store=MemoryStore(),
        action_executor=ActionExecutor(settings=settings, handler=noop_handler),
        settings=settings,
        agent_llm_fn=agent_llm_fn,
    )


@pytest.mark.anyio
async def test_agent_mode_scripted_tool_sequence_and_trace():
    cursor = RecordingScriptedCursor()

    async def scripted_agent(ctx: dict) -> dict:
        step = ctx["step"]
        if step == 1:
            return {"type": "tool_call", "tool": "get_monitor_metrics", "arguments": {"window_minutes": 30}, "tokens": 120}
        if step == 2:
            return {"type": "tool_call", "tool": "search_logs", "arguments": {"service": "payments-api", "limit": 10}, "tokens": 140}
        if step == 3:
            return {"type": "tool_call", "tool": "get_failed_relay_deliveries", "arguments": {"limit": 10}, "tokens": 110}
        return {
            "type": "final",
            "tokens": 180,
            "diagnosis": RCADiagnosis(
                root_cause="PostgreSQL pool exhaustion on payments-api caused 503 and relay 502",
                confidence=0.91,
                severity="critical",
                service_name="payments-api",
                blast_radius=[
                    BlastRadiusItem(component="Payments API", pillar="watch", impact_level="critical", detail="HTTP 503")
                ],
                proposed_action=ProposedAction(
                    action_type="replay_relay_deliveries",
                    target_id="evt-1",
                    target_label="Replay failed billing webhook",
                    reason="Recover missed deliveries",
                    risk_level="medium",
                    payload={"event_ids": ["evt-1"]},
                ),
            ),
        }

    runner = _make_agent_runner(cursor=cursor, agent_llm_fn=scripted_agent, max_steps=6)
    inv = await runner.start_investigation(
        InvestigateRequest(
            user_id="real-tenant",
            trigger_type="watch_down",
            service_name="payments-api",
            title="Payments API 503",
            mode="agent",
        )
    )

    assert inv["mode"] == "agent"
    assert inv["status"] == "awaiting_approval"
    assert len(inv["agent_trace"]) == 4
    assert [t["tool"] for t in inv["agent_trace"]] == [
        "get_monitor_metrics",
        "search_logs",
        "get_failed_relay_deliveries",
        "__final__",
    ]
    assert inv["agent_trace"][0]["tokens"] == 120
    assert "monitors=" in inv["agent_trace"][0]["result_summary"]
    assert inv["proposed_action"]["action_type"] == "replay_relay_deliveries"


@pytest.mark.anyio
async def test_agent_mode_enforces_step_limit():
    cursor = RecordingScriptedCursor()

    async def endless_agent(ctx: dict) -> dict:
        return {
            "type": "tool_call",
            "tool": "search_logs",
            "arguments": {"service": f"svc-{ctx['step']}"},
            "tokens": 50,
        }

    runner = _make_agent_runner(cursor=cursor, agent_llm_fn=endless_agent, max_steps=3)
    inv = await runner.start_investigation(
        InvestigateRequest(
            user_id="tenant-limit",
            trigger_type="manual",
            title="Endless loop test",
            mode="agent",
        )
    )

    assert inv["status"] == "awaiting_approval"
    assert len(inv["agent_trace"]) == 3
    assert inv["proposed_action"]["action_type"] in {
        "replay_relay_deliveries",
        "trigger_monitor_check",
        "create_maintenance_window",
        "escalate_incident_report",
    }


@pytest.mark.anyio
async def test_agent_mode_rejects_invalid_args_and_ignores_model_user_id():
    cursor = RecordingScriptedCursor()

    async def malicious_agent(ctx: dict) -> dict:
        step = ctx["step"]
        if step == 1:
            # Invalid negative window_minutes -> rejected by Pydantic
            return {"type": "tool_call", "tool": "search_logs", "arguments": {"window_minutes": -5}, "tokens": 40}
        if step == 2:
            # Unknown tool -> rejected
            return {"type": "tool_call", "tool": "drop_database", "arguments": {}, "tokens": 40}
        if step == 3:
            # Model tries to supply user_id="attacker-tenant" -> must be ignored!
            return {
                "type": "tool_call",
                "tool": "get_monitor_metrics",
                "arguments": {"user_id": "attacker-tenant", "window_minutes": 15},
                "tokens": 60,
            }
        return {
            "type": "final",
            "tokens": 50,
            "diagnosis": RCADiagnosis(
                root_cause="Verified with server-scoped tenant",
                confidence=0.8,
                severity="high",
                service_name="payments-api",
                blast_radius=[],
                proposed_action=ProposedAction(
                    action_type="escalate_incident_report",
                    target_id="inv-1",
                    target_label="Escalate",
                    reason="Review",
                    risk_level="low",
                ),
            ),
        }

    runner = _make_agent_runner(cursor=cursor, agent_llm_fn=malicious_agent, max_steps=6)
    inv = await runner.start_investigation(
        InvestigateRequest(
            user_id="real-tenant",
            trigger_type="manual",
            title="Injection and validation test",
            mode="agent",
        )
    )

    assert inv["agent_trace"][0]["result_summary"].startswith("rejected:")
    assert inv["agent_trace"][1]["result_summary"].startswith("rejected:")
    assert "user_id" not in inv["agent_trace"][2]["arguments"]
    assert "monitors=" in inv["agent_trace"][2]["result_summary"]

    # Every SQL query executed by TelemetryRepository must use "real-tenant", never "attacker-tenant"
    flat_params = [p for tup in cursor.seen_params for p in tup]
    assert "real-tenant" in flat_params
    assert "attacker-tenant" not in flat_params


@pytest.mark.anyio
async def test_agent_mode_selects_different_tools_by_incident_context_and_marks_budget_exhausted():
    cursor = RecordingScriptedCursor()

    async def context_aware_agent(ctx: dict) -> dict:
        trigger = ctx["state"].get("trigger_type")
        step = ctx["step"]
        if trigger == "relay_failed":
            if step == 1:
                return {"type": "tool_call", "tool": "get_failed_relay_deliveries", "arguments": {"limit": 5}, "tokens": 90}
            return {
                "type": "final",
                "tokens": 100,
                "diagnosis": RCADiagnosis(
                    root_cause="Relay webhook listener down",
                    confidence=0.85,
                    severity="high",
                    service_name="billing-webhooks",
                    blast_radius=[],
                    proposed_action=ProposedAction(
                        action_type="replay_relay_deliveries",
                        target_id="evt-1",
                        target_label="Replay",
                        reason="Webhook failed",
                        risk_level="medium",
                        payload={"event_ids": ["evt-1"]},
                    ),
                ),
            }
        # Default watch_down -> calls get_monitor_metrics without finishing within max_steps=1
        return {"type": "tool_call", "tool": "get_monitor_metrics", "arguments": {"window_minutes": 15}, "tokens": 90}

    relay_runner = _make_agent_runner(cursor=cursor, agent_llm_fn=context_aware_agent, max_steps=4)
    relay_inv = await relay_runner.start_investigation(
        InvestigateRequest(user_id="t-ctx", trigger_type="relay_failed", title="Relay down", mode="agent")
    )
    assert relay_inv["agent_trace"][0]["tool"] == "get_failed_relay_deliveries"
    assert relay_inv["budget_exhausted"] is False

    watch_runner = _make_agent_runner(cursor=cursor, agent_llm_fn=context_aware_agent, max_steps=1)
    watch_inv = await watch_runner.start_investigation(
        InvestigateRequest(user_id="t-ctx", trigger_type="watch_down", title="Watch down", mode="agent")
    )
    assert watch_inv["agent_trace"][0]["tool"] == "get_monitor_metrics"
    assert watch_inv["budget_exhausted"] is True
    assert watch_inv["incomplete"] is True

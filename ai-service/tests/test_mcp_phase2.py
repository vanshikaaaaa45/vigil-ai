"""Phase 2 tests: Tenant-isolated telemetry repository, FastMCP server, stdio & in-process client."""

from __future__ import annotations

import json
import math
from contextlib import contextmanager
from datetime import datetime, timezone
from decimal import Decimal
from uuid import UUID

from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import app
from app.mcp_client import VigilMCPClient
from app.mcp_servers.vigil_mcp import build_vigil_mcp_server
from app.telemetry_repo import TelemetryRepository, embed_text, format_pgvector

EXPECTED_TOOLS = {
    "get_monitor_metrics",
    "get_past_incidents",
    "search_logs",
    "get_error_spikes",
    "get_failed_relay_deliveries",
    "search_similar_incidents",
}


class FakeCursor:
    def __init__(self, responses: list[list[dict]]):
        self._responses = list(responses)
        self.calls: list[tuple[str, tuple]] = []

    def execute(self, sql: str, params: tuple = ()) -> None:
        self.calls.append((sql, params))

    def fetchall(self) -> list[dict]:
        if not self._responses:
            return []
        return self._responses.pop(0)

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *args) -> None:
        return None


class FakeConn:
    def __init__(self, cursor: FakeCursor):
        self._cursor = cursor

    def cursor(self) -> FakeCursor:
        return self._cursor

    def __enter__(self) -> "FakeConn":
        return self

    def __exit__(self, *args) -> None:
        return None


def _cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    return dot / (na * nb)


def test_embed_text_is_normalized_and_lexically_consistent():
    v1 = embed_text("payments-api PostgreSQL connection pool exhausted 503 timeout")
    v2 = embed_text("payments-api db connection pool exhausted timeout 503 error")
    v3 = embed_text("marketing static image banner resized successfully")

    assert len(v1) == 384
    norm = math.sqrt(sum(x * x for x in v1))
    assert abs(norm - 1.0) < 1e-3
    assert format_pgvector(v1).startswith("[")
    assert _cosine(v1, v2) > _cosine(v1, v3)
    assert _cosine(v1, v2) > 0.5


def test_telemetry_repo_enforces_user_id_and_serializes_types():
    now = datetime(2026, 12, 9, 6, 30, tzinfo=timezone.utc)
    sample_id = UUID("11111111-1111-1111-1111-111111111111")
    cursor = FakeCursor(
        [
            [
                {
                    "id": sample_id,
                    "name": "Payments API",
                    "url": "https://pay.internal/health",
                    "last_status": "down",
                    "last_checked_at": now,
                    "last_response_ms": 5012,
                    "sla_ms": 1000,
                }
            ],
            [
                {
                    "id": sample_id,
                    "monitor_id": sample_id,
                    "monitor_name": "Payments API",
                    "url": "https://pay.internal/health",
                    "is_up": False,
                    "status_code": 503,
                    "response_ms": 5012,
                    "error_message": "HTTP 503 Service Unavailable",
                    "checked_at": now,
                }
            ],
            [{"id": sample_id, "monitor_name": "Payments API", "status": "open", "started_at": now}],
            [{"id": sample_id, "thread_id": "t-1", "root_cause": "DB pool full", "created_at": now}],
            [{"id": sample_id, "service": "payments-api", "level": "error", "message": "pool full", "meta": {}, "timestamp": now}],
            [{"service": "payments-api", "level": "error", "event_count": 12, "latest_at": now}],
            [{"id": sample_id, "rule_name": "5xx burst", "count": 12, "fired_at": now}],
            [{"delivery_id": sample_id, "status": "failed", "http_status": 502, "channel_slug": "stripe-hooks", "received_at": now}],
            [{"id": sample_id, "service_name": "payments-api", "summary_text": "pool exhausted", "resolution_text": "restart", "created_at": now, "similarity": Decimal("0.9100")}],
        ]
    )

    @contextmanager
    def fake_conn_factory():
        yield FakeConn(cursor)

    repo = TelemetryRepository(conn_factory=fake_conn_factory)
    tenant = "tenant-uuid-42"

    m = repo.get_monitor_metrics(tenant, service_or_name="Payments", window_minutes=30)
    assert m["summary"]["down_count"] == 1
    assert isinstance(m["monitors"][0]["id"], str)
    assert isinstance(m["monitors"][0]["last_checked_at"], str)

    p = repo.get_past_incidents(tenant, status="open")
    assert len(p["monitor_incidents"]) == 1
    assert len(p["ai_investigations"]) == 1

    logs = repo.search_logs(tenant, service="payments-api", level="error", query_text="pool")
    assert logs["count"] == 1

    spikes = repo.get_error_spikes(tenant)
    assert spikes["service_error_counts"][0]["event_count"] == 12

    relay = repo.get_failed_relay_deliveries(tenant, channel_slug="stripe-hooks")
    assert relay["deliveries"][0]["http_status"] == 502

    sim = repo.search_similar_incidents(tenant, summary_text="payments-api pool exhausted")
    assert isinstance(sim["matches"][0]["similarity"], float)
    assert sim["matches"][0]["similarity"] == 0.91
    assert json.dumps(sim)

    # Every single SQL statement must bind tenant user_id
    assert len(cursor.calls) == 9
    for sql, params in cursor.calls:
        assert "user_id = %s" in sql
        assert tenant in params


def test_mcp_server_in_process_discovery_and_tool_calls():
    cursor = FakeCursor(
        [
            [{"id": "m1", "name": "Auth API", "url": "https://auth/health", "last_status": "up"}],
            [],
            [{"service": "auth-api", "level": "error", "event_count": 7, "latest_at": "2026-12-09T06:00:00Z"}],
            [],
            [{"delivery_id": "d1", "status": "failed", "http_status": 500, "channel_slug": "billing"}],
        ]
    )

    @contextmanager
    def fake_conn_factory():
        yield FakeConn(cursor)

    server = build_vigil_mcp_server(repo=TelemetryRepository(conn_factory=fake_conn_factory))
    client = VigilMCPClient(in_process_server=server)

    tools = client.list_tools_sync()
    assert {t["name"] for t in tools} == EXPECTED_TOOLS

    res_metrics = client.call_tool_sync("get_monitor_metrics", {"user_id": "u-1"})
    assert res_metrics["summary"]["total_monitors"] == 1

    res_spikes = client.call_tool_sync("get_error_spikes", {"user_id": "u-1", "window_minutes": 15})
    assert res_spikes["service_error_counts"][0]["event_count"] == 7

    res_relay = client.call_tool_sync("get_failed_relay_deliveries", {"user_id": "u-1"})
    assert res_relay["count"] == 1


def test_mcp_stdio_transport_tool_discovery():
    client = VigilMCPClient(transport="stdio")
    tools = client.list_tools_sync()
    assert {t["name"] for t in tools} == EXPECTED_TOOLS


def test_fastapi_mcp_tools_endpoint():
    client = TestClient(app)
    resp = client.get("/mcp/tools", headers={"x-internal-secret": get_settings().internal_service_secret})
    assert resp.status_code == 200
    body = resp.json()
    assert body["count"] == 6
    assert {t["name"] for t in body["tools"]} == EXPECTED_TOOLS


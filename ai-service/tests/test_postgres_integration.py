"""Real PostgreSQL (+ optional pgvector) integration & 10-thread concurrency tests."""

from __future__ import annotations

import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import psycopg
import pytest
from psycopg.rows import dict_row

from app.investigation_store import InvestigationStore
from app.telemetry_repo import TelemetryRepository


def _get_test_dsn() -> str:
    return os.getenv("TEST_DATABASE_URL") or os.getenv("DATABASE_URL") or ""


def _connect_or_skip():
    dsn = _get_test_dsn()
    if not dsn:
        pytest.skip("TEST_DATABASE_URL / DATABASE_URL not set")
    try:
        conn = psycopg.connect(dsn, row_factory=dict_row, connect_timeout=2)
        return conn
    except Exception as exc:
        pytest.skip(f"PostgreSQL not reachable for integration test: {exc}")


def _ensure_minimal_schema(conn) -> bool:
    """Ensure `users` and `ai_investigations` exist; return True if pgvector is available."""
    has_vector = False
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_available_extensions WHERE name = 'vector'")
        if cur.fetchone():
            cur.execute("CREATE EXTENSION IF NOT EXISTS vector")
            has_vector = True
        cur.execute("CREATE EXTENSION IF NOT EXISTS \"uuid-ossp\"")
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
              id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
              email VARCHAR(255) UNIQUE NOT NULL,
              password_hash VARCHAR(255) NOT NULL DEFAULT 'hash',
              name VARCHAR(255) NOT NULL DEFAULT 'Test User'
            )
            """
        )
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS ai_investigations (
              id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
              user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              thread_id VARCHAR(128) NOT NULL UNIQUE,
              trigger_type VARCHAR(30) NOT NULL,
              trigger_ref_id UUID,
              service_name VARCHAR(255),
              title VARCHAR(500) NOT NULL,
              severity VARCHAR(20) NOT NULL DEFAULT 'high',
              status VARCHAR(30) NOT NULL DEFAULT 'investigating',
              root_cause TEXT,
              confidence DOUBLE PRECISION NOT NULL DEFAULT 0.0,
              blast_radius JSONB NOT NULL DEFAULT '[]',
              evidence JSONB NOT NULL DEFAULT '{}',
              mcp_tool_calls JSONB NOT NULL DEFAULT '[]',
              timeline JSONB NOT NULL DEFAULT '[]',
              similar_incidents JSONB NOT NULL DEFAULT '[]',
              proposed_action JSONB,
              human_decision VARCHAR(20),
              human_comment TEXT,
              decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
              decided_at TIMESTAMPTZ,
              action_result JSONB,
              postmortem_md TEXT,
              execution_key VARCHAR(128),
              mode VARCHAR(20) NOT NULL DEFAULT 'pipeline',
              agent_trace JSONB NOT NULL DEFAULT '[]',
              merge_count INTEGER NOT NULL DEFAULT 0,
              diagnosis_mode VARCHAR(32) NOT NULL DEFAULT 'pipeline_heuristic',
              fallback_reason TEXT,
              incomplete BOOLEAN NOT NULL DEFAULT FALSE,
              budget_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
              proposal_version INTEGER NOT NULL DEFAULT 1,
              proposal_hash VARCHAR(64),
              canonical_proposal JSONB,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
            """
        )
        if has_vector:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS incident_memory_vectors (
                  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
                  investigation_id UUID NOT NULL REFERENCES ai_investigations(id) ON DELETE CASCADE,
                  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                  service_name VARCHAR(255),
                  summary_text TEXT NOT NULL,
                  resolution_text TEXT,
                  embedding vector(384) NOT NULL,
                  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
                """
            )
    conn.commit()
    return has_vector


def test_real_postgres_10_concurrent_approvals_claim_once():
    conn = _connect_or_skip()
    dsn = _get_test_dsn()
    try:
        has_vector = _ensure_minimal_schema(conn)
        uid_a = str(uuid.uuid4())
        uid_b = str(uuid.uuid4())
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO users (id, email, password_hash, name) VALUES (%s, %s, 'test_hash', 'User A'), (%s, %s, 'test_hash', 'User B')",
                (uid_a, f"a-{uid_a[:8]}@test.local", uid_b, f"b-{uid_b[:8]}@test.local"),
            )
        conn.commit()

        def conn_factory():
            return psycopg.connect(dsn, row_factory=dict_row)

        store = InvestigationStore(conn_factory=conn_factory)
        inv = store.create_investigation(
            user_id=uid_a,
            thread_id=f"thr-{uuid.uuid4().hex[:12]}",
            trigger_type="simulated",
            title="Real Postgres Concurrency Test",
            service_name="payments-api",
        )
        inv_id = str(inv["id"])
        store.update_investigation_diagnosis(
            investigation_id=inv_id,
            user_id=uid_a,
            status="awaiting_approval",
            severity="critical",
            service_name="payments-api",
            root_cause="DB pool exhausted",
            confidence=0.9,
            blast_radius=[],
            evidence={},
            mcp_tool_calls=[],
            timeline=[],
            similar_incidents=[],
            proposed_action={"action_type": "escalate_incident_report", "target_id": inv_id, "target_label": "Escalate", "reason": "Test", "risk_level": "low", "payload": {}},
        )

        # Tenant isolation check on real Postgres
        assert store.get_investigation(investigation_id=inv_id, user_id=uid_b) is None
        assert store.list_investigations(user_id=uid_b) == []

        def attempt_claim(idx: int):
            return store.claim_investigation_for_resolution(
                investigation_id=inv_id,
                user_id=uid_a,
                decision="approved",
                human_comment=f"Thread {idx}",
                decided_by=uid_a,
                execution_key=f"exec-{idx}-{uuid.uuid4().hex[:8]}",
            )

        with ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(attempt_claim, range(10)))

        claimed = [r for r in results if r[0] == "claimed"]
        conflicts = [r for r in results if r[0] == "conflict"]
        assert len(claimed) == 1
        assert len(conflicts) == 9
        assert claimed[0][1]["decided_by"] == uid_a
        assert claimed[0][1]["decided_at"] is not None
        assert claimed[0][1]["execution_key"] is not None

        if has_vector:
            store.save_episodic_memory(
                investigation_id=inv_id,
                user_id=uid_a,
                service_name="payments-api",
                summary_text="PostgreSQL connection pool exhausted 503",
                resolution_text="Escalated and replayed webhooks",
            )
            repo = TelemetryRepository(conn_factory=conn_factory)
            sim = repo.search_similar_incidents(
                user_id=uid_a,
                summary_text="payments-api connection pool exhausted",
                limit=3,
            )
            assert len(sim["matches"]) >= 1
            assert repo.search_similar_incidents(user_id=uid_b, summary_text="payments-api", limit=3)["matches"] == []
    finally:
        conn.close()

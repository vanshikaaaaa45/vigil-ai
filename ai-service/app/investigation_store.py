"""Persistence and pgvector episodic memory store for VIGIL-AI investigations."""

from __future__ import annotations

import hashlib
import json
from typing import Any, Callable, Optional
from uuid import UUID

from app.db import get_db_conn
from app.telemetry_repo import _json_safe, _serialize_rows, embed_text, format_pgvector


def build_canonical_proposal(
    *,
    investigation_id: str,
    user_id: str,
    action_type: str,
    target_id: str,
    payload: dict[str, Any],
    proposal_version: int = 1,
) -> tuple[dict[str, Any], str]:
    """Build deterministic canonical proposal dict and SHA-256 hash."""
    canonical = {
        "investigation_id": str(investigation_id),
        "user_id": str(user_id),
        "action_type": str(action_type),
        "target_id": str(target_id or ""),
        "payload": _json_safe(payload or {}),
        "proposal_version": int(proposal_version),
    }
    serialized = json.dumps(canonical, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
    return canonical, digest


def _valid_uuid_or_none(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    try:
        return str(UUID(str(value).strip()))
    except (ValueError, TypeError):
        return None


class InvestigationStore:
    """Tenant-scoped CRUD store for `ai_investigations` and `incident_memory_vectors`."""

    def __init__(self, conn_factory: Callable[..., Any] = get_db_conn) -> None:
        self._conn_factory = conn_factory

    def create_investigation(
        self,
        *,
        user_id: str,
        thread_id: str,
        trigger_type: str,
        title: str,
        service_name: Optional[str] = None,
        trigger_ref_id: Optional[str] = None,
        severity: str = "high",
        mode: str = "pipeline",
    ) -> dict[str, Any]:
        ref_uuid = _valid_uuid_or_none(trigger_ref_id)
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO ai_investigations (
                        user_id, thread_id, trigger_type, trigger_ref_id,
                        service_name, title, severity, status, mode
                    )
                    VALUES (%s, %s, %s, %s, %s, %s, %s, 'investigating', %s)
                    RETURNING *
                    """,
                    (user_id, thread_id, trigger_type, ref_uuid, service_name, title, severity, mode),
                )
                row = cur.fetchone()
            conn.commit()
        return _json_safe(dict(row))

    def update_investigation_diagnosis(
        self,
        *,
        investigation_id: str,
        user_id: str,
        status: str,
        severity: str,
        service_name: Optional[str],
        root_cause: str,
        confidence: float,
        blast_radius: list[dict[str, Any]],
        evidence: dict[str, Any],
        mcp_tool_calls: list[dict[str, Any]],
        timeline: list[dict[str, Any]],
        similar_incidents: list[dict[str, Any]],
        proposed_action: Optional[dict[str, Any]],
        agent_trace: Optional[list[dict[str, Any]]] = None,
        diagnosis_mode: str = "pipeline_heuristic",
        fallback_reason: Optional[str] = None,
        incomplete: bool = False,
        budget_exhausted: bool = False,
    ) -> Optional[dict[str, Any]]:
        canonical_prop = None
        prop_hash = None
        if proposed_action is not None:
            canonical_prop, prop_hash = build_canonical_proposal(
                investigation_id=investigation_id,
                user_id=user_id,
                action_type=str(proposed_action.get("action_type") or ""),
                target_id=str(proposed_action.get("target_id") or ""),
                payload=proposed_action.get("payload") or {},
                proposal_version=1,
            )
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE ai_investigations
                    SET status = %s,
                        severity = %s,
                        service_name = COALESCE(%s, service_name),
                        root_cause = %s,
                        confidence = %s,
                        blast_radius = %s::jsonb,
                        evidence = %s::jsonb,
                        mcp_tool_calls = %s::jsonb,
                        timeline = %s::jsonb,
                        similar_incidents = %s::jsonb,
                        proposed_action = %s::jsonb,
                        agent_trace = %s::jsonb,
                        diagnosis_mode = %s,
                        fallback_reason = %s,
                        incomplete = %s,
                        budget_exhausted = %s,
                        proposal_version = 1,
                        proposal_hash = %s,
                        canonical_proposal = %s::jsonb
                    WHERE id = %s AND user_id = %s
                    RETURNING *
                    """,
                    (
                        status,
                        severity,
                        service_name,
                        root_cause,
                        float(confidence),
                        json.dumps(_json_safe(blast_radius)),
                        json.dumps(_json_safe(evidence)),
                        json.dumps(_json_safe(mcp_tool_calls)),
                        json.dumps(_json_safe(timeline)),
                        json.dumps(_json_safe(similar_incidents)),
                        json.dumps(_json_safe(proposed_action)) if proposed_action is not None else None,
                        json.dumps(_json_safe(agent_trace or [])),
                        diagnosis_mode,
                        fallback_reason,
                        bool(incomplete),
                        bool(budget_exhausted),
                        prop_hash,
                        json.dumps(canonical_prop) if canonical_prop is not None else None,
                        investigation_id,
                        user_id,
                    ),
                )
                row = cur.fetchone()
            conn.commit()
        return _json_safe(dict(row)) if row else None

    def claim_investigation_for_resolution(
        self,
        *,
        investigation_id: str,
        user_id: str,
        decision: str,
        human_comment: str,
        decided_by: Optional[str],
        execution_key: Optional[str],
    ) -> tuple[str, Optional[dict[str, Any]]]:
        """Atomically claim an `awaiting_approval` investigation for execution or rejection.

        Returns ("claimed", row), ("conflict", existing_row), or ("not_found", None).
        """
        decided_uuid = _valid_uuid_or_none(decided_by) or _valid_uuid_or_none(user_id)
        target_status = "approved" if decision == "approved" else "rejected"
        exec_key = execution_key if decision == "approved" else None
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE ai_investigations
                    SET status = %s,
                        human_decision = %s,
                        human_comment = %s,
                        decided_by = %s,
                        decided_at = NOW(),
                        execution_key = COALESCE(execution_key, %s)
                    WHERE id = %s AND user_id = %s AND status = 'awaiting_approval'
                    RETURNING *
                    """,
                    (
                        target_status,
                        decision,
                        human_comment,
                        decided_uuid,
                        exec_key,
                        investigation_id,
                        user_id,
                    ),
                )
                row = cur.fetchone()
                if row:
                    conn.commit()
                    return ("claimed", _json_safe(dict(row)))

                cur.execute(
                    """
                    SELECT *
                    FROM ai_investigations
                    WHERE id = %s AND user_id = %s
                    """,
                    (investigation_id, user_id),
                )
                existing = cur.fetchone()
            conn.commit()
        if not existing:
            return ("not_found", None)
        return ("conflict", _json_safe(dict(existing)))

    def record_human_resolution(
        self,
        *,
        investigation_id: str,
        user_id: str,
        decision: str,
        human_comment: str,
        decided_by: Optional[str],
        status: str,
        action_result: dict[str, Any],
        postmortem_md: str,
    ) -> Optional[dict[str, Any]]:
        decided_uuid = _valid_uuid_or_none(decided_by) or _valid_uuid_or_none(user_id)
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE ai_investigations
                    SET human_decision = %s,
                        human_comment = %s,
                        decided_by = %s,
                        decided_at = NOW(),
                        status = %s,
                        action_result = %s::jsonb,
                        postmortem_md = %s
                    WHERE id = %s AND user_id = %s
                    RETURNING *
                    """,
                    (
                        decision,
                        human_comment,
                        decided_uuid,
                        status,
                        json.dumps(_json_safe(action_result)),
                        postmortem_md,
                        investigation_id,
                        user_id,
                    ),
                )
                row = cur.fetchone()
            conn.commit()
        return _json_safe(dict(row)) if row else None

    def mark_failed(self, *, investigation_id: str, user_id: str, error_msg: str) -> None:
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    UPDATE ai_investigations
                    SET status = 'failed',
                        root_cause = COALESCE(root_cause, %s)
                    WHERE id = %s AND user_id = %s
                    """,
                    (error_msg, investigation_id, user_id),
                )
            conn.commit()

    def save_episodic_memory(
        self,
        *,
        investigation_id: str,
        user_id: str,
        service_name: Optional[str],
        summary_text: str,
        resolution_text: str,
    ) -> dict[str, Any]:
        vec_literal = format_pgvector(embed_text(f"{service_name or ''} {summary_text}".strip()))
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO incident_memory_vectors (
                        investigation_id, user_id, service_name,
                        summary_text, resolution_text, embedding
                    )
                    VALUES (%s, %s, %s, %s, %s, %s::vector)
                    RETURNING id, investigation_id, user_id, service_name,
                              summary_text, resolution_text, created_at
                    """,
                    (
                        investigation_id,
                        user_id,
                        service_name,
                        summary_text,
                        resolution_text,
                        vec_literal,
                    ),
                )
                row = cur.fetchone()
            conn.commit()
        return _json_safe(dict(row))

    def list_recoverable_investigations(self, limit: int = 20) -> list[dict[str, Any]]:
        """Find approved/executing investigations that may have been interrupted by a crash."""
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT *
                    FROM ai_investigations
                    WHERE status IN ('approved', 'executing')
                      AND action_result IS NULL
                    ORDER BY decided_at ASC NULLS LAST, created_at ASC
                    LIMIT %s
                    """,
                    (max(1, min(int(limit), 100)),),
                )
                rows = cur.fetchall()
        return _serialize_rows(rows)

    def get_investigation(self, *, investigation_id: str, user_id: str) -> Optional[dict[str, Any]]:
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT *
                    FROM ai_investigations
                    WHERE id = %s AND user_id = %s
                    """,
                    (investigation_id, user_id),
                )
                row = cur.fetchone()
        return _json_safe(dict(row)) if row else None

    def list_investigations(
        self,
        *,
        user_id: str,
        status: Optional[str] = None,
        limit: int = 25,
    ) -> list[dict[str, Any]]:
        row_limit = max(1, min(int(limit), 100))
        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                if status:
                    cur.execute(
                        """
                        SELECT *
                        FROM ai_investigations
                        WHERE user_id = %s AND status = %s
                        ORDER BY created_at DESC
                        LIMIT %s
                        """,
                        (user_id, status, row_limit),
                    )
                else:
                    cur.execute(
                        """
                        SELECT *
                        FROM ai_investigations
                        WHERE user_id = %s
                        ORDER BY created_at DESC
                        LIMIT %s
                        """,
                        (user_id, row_limit),
                    )
                rows = cur.fetchall()
        return _serialize_rows(rows)


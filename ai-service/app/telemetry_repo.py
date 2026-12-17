"""Tenant-isolated telemetry repository for VIGIL-AI (Watch, Stream, Relay & Memory)."""

from __future__ import annotations

import hashlib
import math
import os
import re
from datetime import datetime
from decimal import Decimal
from typing import Any, Callable, Optional
from uuid import UUID

from app.db import get_db_conn

_TOKEN_RE = re.compile(r"[a-z0-9_]+")
_MINILM_MODEL: Any = None


def _embed_hash(text: str, dims: int = 384) -> list[float]:
    """Deterministic L2-normalized lexical n-gram hashing (not a trained neural model)."""
    vec = [0.0] * dims
    cleaned = (text or "").strip().lower()
    if not cleaned:
        vec[0] = 1.0
        return vec

    tokens = _TOKEN_RE.findall(cleaned)
    features: list[tuple[str, float]] = []
    for tok in tokens:
        features.append((f"w:{tok}", 2.0))
        if len(tok) >= 3:
            for i in range(len(tok) - 2):
                features.append((f"g:{tok[i : i + 3]}", 1.0))

    if not features:
        features.append((f"raw:{cleaned[:64]}", 1.0))

    for feat, weight in features:
        digest = hashlib.blake2b(feat.encode("utf-8"), digest_size=8).digest()
        idx = int.from_bytes(digest[:4], "little") % dims
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        vec[idx] += sign * weight

    norm = math.sqrt(sum(v * v for v in vec))
    if norm == 0.0:
        vec[0] = 1.0
        return vec
    return [round(v / norm, 6) for v in vec]


def _embed_minilm(text: str, dims: int = 384) -> list[float]:
    """Optional sentence-transformers all-MiniLM-L6-v2 backend (384-dim)."""
    global _MINILM_MODEL
    if _MINILM_MODEL is None:
        try:
            from sentence_transformers import SentenceTransformer  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                "EMBEDDING_BACKEND=minilm requires sentence-transformers to be installed"
            ) from exc
        _MINILM_MODEL = SentenceTransformer("all-MiniLM-L6-v2")
    vec = _MINILM_MODEL.encode(text or "", normalize_embeddings=True).tolist()
    if len(vec) != dims:
        raise ValueError(f"Expected {dims}-dim embedding, got {len(vec)}")
    return [round(float(v), 6) for v in vec]


def embed_text(text: str, dims: int = 384, backend: Optional[str] = None) -> list[float]:
    """Build a 384-dim L2-normalized embedding vector.

    Controlled by EMBEDDING_BACKEND=hash|minilm (default: hash, lexical n-gram hashing).
    """
    selected = (backend or os.getenv("EMBEDDING_BACKEND", "hash")).strip().lower()
    if selected == "minilm":
        return _embed_minilm(text, dims=dims)
    if selected != "hash":
        raise ValueError(f"Unsupported EMBEDDING_BACKEND={selected!r}; expected 'hash' or 'minilm'")
    return _embed_hash(text, dims=dims)


def format_pgvector(vec: list[float]) -> str:
    """Format an embedding vector as a pgvector literal string."""
    return "[" + ",".join(f"{v:.6f}" for v in vec) + "]"


def _json_safe(value: Any) -> Any:
    """Recursively convert DB driver types (datetime, UUID, Decimal) to JSON-safe values."""
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, dict):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(v) for v in value]
    return value


def _serialize_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [_json_safe(dict(r)) for r in rows]


class TelemetryRepository:
    """Read-only, strictly user_id-scoped queries over VIGIL telemetry tables."""

    def __init__(self, conn_factory: Callable[..., Any] = get_db_conn) -> None:
        self._conn_factory = conn_factory

    @staticmethod
    def _validate_user_id(user_id: str) -> str:
        uid = (user_id or "").strip()
        if not uid:
            raise ValueError("user_id is required for tenant-isolated telemetry queries")
        return uid

    def get_monitor_metrics(
        self,
        user_id: str,
        service_or_name: str = "",
        window_minutes: int = 60,
        limit: int = 30,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        window = max(1, min(int(window_minutes), 10080))
        row_limit = max(1, min(int(limit), 200))
        needle = (service_or_name or "").strip()

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                if needle:
                    like = f"%{needle}%"
                    cur.execute(
                        """
                        SELECT id, name, url, method, interval_seconds, timeout_ms,
                               expected_status, status, last_status, last_checked_at,
                               last_response_ms, sla_ms
                        FROM monitors
                        WHERE user_id = %s
                          AND (name ILIKE %s OR url ILIKE %s)
                        ORDER BY updated_at DESC
                        LIMIT %s
                        """,
                        (uid, like, like, row_limit),
                    )
                else:
                    cur.execute(
                        """
                        SELECT id, name, url, method, interval_seconds, timeout_ms,
                               expected_status, status, last_status, last_checked_at,
                               last_response_ms, sla_ms
                        FROM monitors
                        WHERE user_id = %s
                        ORDER BY updated_at DESC
                        LIMIT %s
                        """,
                        (uid, row_limit),
                    )
                monitors = _serialize_rows(cur.fetchall())

                if needle:
                    like = f"%{needle}%"
                    cur.execute(
                        """
                        SELECT mr.id, mr.monitor_id, m.name AS monitor_name, m.url,
                               mr.is_up, mr.status_code, mr.response_ms,
                               mr.error_message, mr.checked_at
                        FROM monitor_results mr
                        JOIN monitors m ON m.id = mr.monitor_id
                        WHERE m.user_id = %s
                          AND mr.checked_at >= NOW() - (%s * INTERVAL '1 minute')
                          AND (m.name ILIKE %s OR m.url ILIKE %s)
                        ORDER BY mr.checked_at DESC
                        LIMIT %s
                        """,
                        (uid, window, like, like, row_limit),
                    )
                else:
                    cur.execute(
                        """
                        SELECT mr.id, mr.monitor_id, m.name AS monitor_name, m.url,
                               mr.is_up, mr.status_code, mr.response_ms,
                               mr.error_message, mr.checked_at
                        FROM monitor_results mr
                        JOIN monitors m ON m.id = mr.monitor_id
                        WHERE m.user_id = %s
                          AND mr.checked_at >= NOW() - (%s * INTERVAL '1 minute')
                        ORDER BY mr.checked_at DESC
                        LIMIT %s
                        """,
                        (uid, window, row_limit),
                    )
                recent_checks = _serialize_rows(cur.fetchall())

        down_count = sum(1 for m in monitors if m.get("last_status") == "down")
        slow_count = sum(1 for m in monitors if m.get("last_status") == "slow")
        return {
            "window_minutes": window,
            "monitors": monitors,
            "recent_checks": recent_checks,
            "summary": {
                "total_monitors": len(monitors),
                "down_count": down_count,
                "slow_count": slow_count,
                "recent_failed_checks": sum(1 for c in recent_checks if c.get("is_up") is False),
            },
        }

    def get_past_incidents(
        self,
        user_id: str,
        limit: int = 15,
        status: Optional[str] = None,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        row_limit = max(1, min(int(limit), 100))
        status_filter = status.strip().lower() if status else None

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                if status_filter:
                    cur.execute(
                        """
                        SELECT i.id, i.monitor_id, m.name AS monitor_name, m.url,
                               i.title, i.status, i.started_at, i.resolved_at,
                               i.duration_seconds
                        FROM incidents i
                        JOIN monitors m ON m.id = i.monitor_id
                        WHERE i.user_id = %s
                          AND i.status = %s
                        ORDER BY i.started_at DESC
                        LIMIT %s
                        """,
                        (uid, status_filter, row_limit),
                    )
                else:
                    cur.execute(
                        """
                        SELECT i.id, i.monitor_id, m.name AS monitor_name, m.url,
                               i.title, i.status, i.started_at, i.resolved_at,
                               i.duration_seconds
                        FROM incidents i
                        JOIN monitors m ON m.id = i.monitor_id
                        WHERE i.user_id = %s
                        ORDER BY i.started_at DESC
                        LIMIT %s
                        """,
                        (uid, row_limit),
                    )
                monitor_incidents = _serialize_rows(cur.fetchall())

                cur.execute(
                    """
                    SELECT id, thread_id, trigger_type, service_name, title,
                           severity, status, root_cause, confidence,
                           human_decision, created_at
                    FROM ai_investigations
                    WHERE user_id = %s
                    ORDER BY created_at DESC
                    LIMIT %s
                    """,
                    (uid, row_limit),
                )
                ai_investigations = _serialize_rows(cur.fetchall())

        return {
            "monitor_incidents": monitor_incidents,
            "ai_investigations": ai_investigations,
        }

    def search_logs(
        self,
        user_id: str,
        service: str = "",
        level: str = "",
        query_text: str = "",
        window_minutes: int = 60,
        limit: int = 40,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        window = max(1, min(int(window_minutes), 10080))
        row_limit = max(1, min(int(limit), 200))

        conditions = [
            "user_id = %s",
            "timestamp >= NOW() - (%s * INTERVAL '1 minute')",
        ]
        params: list[Any] = [uid, window]

        svc = (service or "").strip()
        if svc:
            conditions.append("service ILIKE %s")
            params.append(f"%{svc}%")

        lvl = (level or "").strip().lower()
        if lvl:
            conditions.append("level = %s")
            params.append(lvl)

        q = (query_text or "").strip()
        if q:
            conditions.append("to_tsvector('english', message) @@ plainto_tsquery('english', %s)")
            params.append(q)

        params.append(row_limit)
        sql = f"""
            SELECT id, service, level, message, meta, timestamp
            FROM log_entries
            WHERE {' AND '.join(conditions)}
            ORDER BY timestamp DESC
            LIMIT %s
        """

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, tuple(params))
                logs = _serialize_rows(cur.fetchall())

        return {
            "window_minutes": window,
            "count": len(logs),
            "logs": logs,
        }

    def get_error_spikes(
        self,
        user_id: str,
        window_minutes: int = 60,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        window = max(1, min(int(window_minutes), 10080))

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT service, level, COUNT(*) AS event_count,
                           MAX(timestamp) AS latest_at
                    FROM log_entries
                    WHERE user_id = %s
                      AND level IN ('error', 'warn')
                      AND timestamp >= NOW() - (%s * INTERVAL '1 minute')
                    GROUP BY service, level
                    ORDER BY event_count DESC
                    LIMIT 25
                    """,
                    (uid, window),
                )
                service_error_counts = _serialize_rows(cur.fetchall())

                cur.execute(
                    """
                    SELECT ae.id, ae.rule_id, ar.name AS rule_name, ar.service,
                           ar.level, ar.threshold, ar.window_seconds,
                           ae.count, ae.fired_at
                    FROM alert_events ae
                    JOIN alert_rules ar ON ar.id = ae.rule_id
                    WHERE ae.user_id = %s
                      AND ae.fired_at >= NOW() - (%s * INTERVAL '1 minute')
                    ORDER BY ae.fired_at DESC
                    LIMIT 25
                    """,
                    (uid, window),
                )
                alert_events = _serialize_rows(cur.fetchall())

        return {
            "window_minutes": window,
            "service_error_counts": service_error_counts,
            "alert_events": alert_events,
        }

    def get_failed_relay_deliveries(
        self,
        user_id: str,
        channel_slug: str = "",
        limit: int = 25,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        row_limit = max(1, min(int(limit), 100))
        slug = (channel_slug or "").strip()

        conditions = [
            "rc.user_id = %s",
            "rd.status IN ('failed', 'retrying')",
        ]
        params: list[Any] = [uid]
        if slug:
            conditions.append("rc.slug = %s")
            params.append(slug)
        params.append(row_limit)

        sql = f"""
            SELECT rd.id AS delivery_id, rd.status, rd.attempts, rd.http_status,
                   rd.error, rd.next_retry, rd.delivered_at,
                   re.id AS event_id, re.event_type, re.received_at,
                   rc.name AS channel_name, rc.slug AS channel_slug,
                   rl.name AS listener_name, rl.url AS listener_url
            FROM relay_deliveries rd
            JOIN relay_events re ON re.id = rd.event_id
            JOIN relay_channels rc ON rc.id = re.channel_id
            JOIN relay_listeners rl ON rl.id = rd.listener_id
            WHERE {' AND '.join(conditions)}
            ORDER BY re.received_at DESC
            LIMIT %s
        """

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(sql, tuple(params))
                deliveries = _serialize_rows(cur.fetchall())

        return {
            "count": len(deliveries),
            "deliveries": deliveries,
        }

    def search_similar_incidents(
        self,
        user_id: str,
        summary_text: str,
        limit: int = 3,
    ) -> dict[str, Any]:
        uid = self._validate_user_id(user_id)
        row_limit = max(1, min(int(limit), 10))
        query_summary = (summary_text or "").strip()
        vec_literal = format_pgvector(embed_text(query_summary))

        with self._conn_factory() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT id, investigation_id, service_name, summary_text,
                           resolution_text, created_at,
                           ROUND((1 - (embedding <=> %s::vector))::numeric, 4) AS similarity
                    FROM incident_memory_vectors
                    WHERE user_id = %s
                    ORDER BY embedding <=> %s::vector ASC
                    LIMIT %s
                    """,
                    (vec_literal, uid, vec_literal, row_limit),
                )
                matches = _serialize_rows(cur.fetchall())

        return {
            "query_summary": query_summary,
            "matches": matches,
        }


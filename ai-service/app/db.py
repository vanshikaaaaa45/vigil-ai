"""PostgreSQL connection and health utilities for VIGIL-AI."""

from contextlib import contextmanager
from typing import Iterator

import psycopg
from psycopg.rows import dict_row

from app.config import get_settings


@contextmanager
def get_db_conn() -> Iterator[psycopg.Connection]:
    """Open a short-lived PostgreSQL connection with dict rows."""
    settings = get_settings()
    conn = psycopg.connect(settings.database_url, row_factory=dict_row, connect_timeout=3)
    try:
        yield conn
    finally:
        conn.close()


def check_db_health() -> tuple[bool, str]:
    """Verify PostgreSQL connectivity and pgvector extension presence."""
    try:
        with get_db_conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1 AS ok")
                cur.fetchone()
                cur.execute("SELECT extname FROM pg_extension WHERE extname = 'vector'")
                has_vector = cur.fetchone() is not None
        return True, "ok (pgvector enabled)" if has_vector else "ok (pgvector not enabled)"
    except Exception as exc:
        return False, str(exc)


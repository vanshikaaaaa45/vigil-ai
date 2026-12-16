from pathlib import Path

from fastapi.testclient import TestClient

from app import main as main_mod
from app.config import get_settings
from app.main import app

AUTH_HEADERS = {"x-internal-secret": get_settings().internal_service_secret}


def test_health_endpoint():
    client = TestClient(app)
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"
    assert res.json()["service"] == "vigil-ai"


def test_ready_endpoint_healthy_and_unhealthy(monkeypatch):
    client = TestClient(app)

    monkeypatch.setattr(main_mod, "check_db_health", lambda: (True, "ok (pgvector enabled)"))
    ok_res = client.get("/ready", headers=AUTH_HEADERS)
    assert ok_res.status_code == 200
    assert ok_res.json()["status"] == "ready"

    monkeypatch.setattr(main_mod, "check_db_health", lambda: (False, "connection refused"))
    fail_res = client.get("/ready", headers=AUTH_HEADERS)
    assert fail_res.status_code == 503
    assert fail_res.json()["status"] == "not_ready"


def test_ai_investigations_migration_exists():
    mig_path = Path(__file__).resolve().parents[2] / "backend" / "migrations" / "009_ai_investigations.sql"
    assert mig_path.exists()
    sql = mig_path.read_text()
    assert "CREATE EXTENSION IF NOT EXISTS vector" in sql
    assert "CREATE TABLE IF NOT EXISTS ai_investigations" in sql
    assert "CREATE TABLE IF NOT EXISTS incident_memory_vectors" in sql


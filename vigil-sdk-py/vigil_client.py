"""Lightweight zero-dependency Python SDK & FastAPI middleware for VIGIL-AI."""

from __future__ import annotations

import json
import threading
import traceback
import urllib.request
from typing import Any, Optional


class VigilClient:
    """Drop-in telemetry client to ship Stream logs and Relay events from Python apps."""

    def __init__(
        self,
        api_key: str,
        *,
        service: str = "python-service",
        base_url: str = "http://localhost:5001/api",
        timeout_seconds: float = 3.0,
    ) -> None:
        self.api_key = api_key.strip()
        self.service = service
        self.base_url = base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds

    def _post_async(self, path: str, payload: dict[str, Any]) -> None:
        def _send() -> None:
            try:
                data = json.dumps(payload).encode("utf-8")
                req = urllib.request.Request(
                    f"{self.base_url}{path}",
                    data=data,
                    method="POST",
                    headers={
                        "Content-Type": "application/json",
                        "X-API-Key": self.api_key,
                    },
                )
                with urllib.request.urlopen(req, timeout=self.timeout_seconds):
                    pass
            except Exception:
                # Telemetry must never crash or slow down host application requests.
                pass

        threading.Thread(target=_send, daemon=True).start()

    def log(self, level: str, message: str, meta: Optional[dict[str, Any]] = None) -> None:
        self._post_async(
            "/logs/ingest",
            {
                "service": self.service,
                "level": level,
                "message": message,
                "meta": meta or {},
            },
        )

    def info(self, message: str, meta: Optional[dict[str, Any]] = None) -> None:
        self.log("info", message, meta)

    def warn(self, message: str, meta: Optional[dict[str, Any]] = None) -> None:
        self.log("warn", message, meta)

    def error(self, message: str, meta: Optional[dict[str, Any]] = None) -> None:
        self.log("error", message, meta)

    def event(self, channel_slug: str, event_type: str, payload: Optional[dict[str, Any]] = None) -> None:
        self._post_async(
            f"/relay/in/{channel_slug}",
            {"eventType": event_type, "payload": payload or {}},
        )

    def attach_fastapi_middleware(self, app: Any) -> None:
        """Auto-capture unhandled FastAPI exceptions & 5xx responses into VIGIL Stream."""

        @app.middleware("http")
        async def vigil_error_capture(request: Any, call_next: Any) -> Any:
            try:
                response = await call_next(request)
                if response.status_code >= 500:
                    self.error(
                        f"HTTP {response.status_code} on {request.method} {request.url.path}",
                        {"status_code": response.status_code, "path": str(request.url.path)},
                    )
                return response
            except Exception as exc:
                self.error(
                    f"Unhandled {type(exc).__name__} on {request.method} {request.url.path}: {exc}",
                    {"traceback": traceback.format_exc()[-1000:]},
                )
                raise


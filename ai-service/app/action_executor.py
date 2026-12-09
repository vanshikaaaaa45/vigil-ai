"""Safe human-approved remediation action executor for VIGIL-AI."""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Optional

import httpx

from app.config import Settings, get_settings

logger = logging.getLogger("vigil.agent.executor")


class ActionExecutor:
    """Executes approved remediation actions against the VIGIL Node.js backend."""

    def __init__(
        self,
        settings: Optional[Settings] = None,
        handler: Optional[Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]] = None,
    ) -> None:
        self._settings = settings or get_settings()
        self._handler = handler

    async def execute(
        self,
        *,
        user_id: str,
        investigation_id: str,
        proposed_action: dict[str, Any],
    ) -> dict[str, Any]:
        """Dispatch an approved remediation action and return an audit record."""
        action_type = str(proposed_action.get("action_type") or "escalate_incident_report")
        executed_at = datetime.now(timezone.utc).isoformat()

        if self._handler is not None:
            result = await self._handler(user_id, proposed_action)
            return {
                "executed": True,
                "mode": "custom_handler",
                "action_type": action_type,
                "executed_at": executed_at,
                "details": result,
            }

        if action_type == "escalate_incident_report":
            return {
                "executed": True,
                "mode": "local_audit",
                "action_type": action_type,
                "executed_at": executed_at,
                "message": f"Incident report escalated for {proposed_action.get('target_label', 'service')}.",
            }

        url = f"{self._settings.vigil_backend_url.rstrip('/')}/api/ai/internal/execute-action"
        headers = {
            "Content-Type": "application/json",
            "x-internal-secret": self._settings.internal_service_secret,
        }
        body = {
            "user_id": user_id,
            "investigation_id": investigation_id,
            "action_type": action_type,
            "target_id": proposed_action.get("target_id", ""),
            "target_label": proposed_action.get("target_label", ""),
            "payload": proposed_action.get("payload", {}),
        }

        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.post(url, json=body, headers=headers)
            if resp.status_code < 400:
                return {
                    "executed": True,
                    "mode": "vigil_backend",
                    "action_type": action_type,
                    "http_status": resp.status_code,
                    "executed_at": executed_at,
                    "backend_response": resp.json(),
                }
            return {
                "executed": False,
                "mode": "vigil_backend",
                "action_type": action_type,
                "http_status": resp.status_code,
                "executed_at": executed_at,
                "error": resp.text[:300],
            }
        except Exception as exc:
            logger.warning("Backend action callback unavailable (%s): %s", url, exc)
            return {
                "executed": False,
                "mode": "deferred_offline",
                "action_type": action_type,
                "executed_at": executed_at,
                "error": f"Backend callback unreachable: {exc}",
            }


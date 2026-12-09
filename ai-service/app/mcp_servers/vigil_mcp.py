"""FastMCP observability tool server for VIGIL (Watch, Stream, Relay & Memory).

Run standalone over stdio:
    python -m app.mcp_servers.vigil_mcp
"""

import json
import logging
import sys
from typing import Optional

from mcp.server.fastmcp import FastMCP

from app.telemetry_repo import TelemetryRepository

# MCP stdio transport reserves stdout strictly for JSON-RPC frames.
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger("vigil.mcp.server")


def build_vigil_mcp_server(repo: Optional[TelemetryRepository] = None) -> FastMCP:
    """Create and configure the FastMCP server exposing VIGIL telemetry tools."""
    repository = repo or TelemetryRepository()
    mcp = FastMCP("vigil-observability-mcp")

    @mcp.tool()
    def get_monitor_metrics(
        user_id: str,
        service_or_name: str = "",
        window_minutes: int = 60,
        limit: int = 30,
    ) -> str:
        """Fetch Watch uptime monitors and recent HTTP check latency/errors for a tenant."""
        result = repository.get_monitor_metrics(
            user_id=user_id,
            service_or_name=service_or_name,
            window_minutes=window_minutes,
            limit=limit,
        )
        return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    def get_past_incidents(
        user_id: str,
        limit: int = 15,
        status: str = "",
    ) -> str:
        """Fetch recent Watch monitor incidents and AI investigation history for a tenant."""
        result = repository.get_past_incidents(
            user_id=user_id,
            limit=limit,
            status=status or None,
        )
        return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    def search_logs(
        user_id: str,
        service: str = "",
        level: str = "",
        query_text: str = "",
        window_minutes: int = 60,
        limit: int = 40,
    ) -> str:
        """Search Stream application logs using full-text search, service, and level filters."""
        result = repository.search_logs(
            user_id=user_id,
            service=service,
            level=level,
            query_text=query_text,
            window_minutes=window_minutes,
            limit=limit,
        )
        return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    def get_error_spikes(
        user_id: str,
        window_minutes: int = 60,
    ) -> str:
        """Aggregate Stream error/warn bursts by service and list recently fired alert rules."""
        result = repository.get_error_spikes(
            user_id=user_id,
            window_minutes=window_minutes,
        )
        return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    def get_failed_relay_deliveries(
        user_id: str,
        channel_slug: str = "",
        limit: int = 25,
    ) -> str:
        """Inspect failed or retrying Relay webhook deliveries for downstream blast radius."""
        result = repository.get_failed_relay_deliveries(
            user_id=user_id,
            channel_slug=channel_slug,
            limit=limit,
        )
        return json.dumps(result, ensure_ascii=False)

    @mcp.tool()
    def search_similar_incidents(
        user_id: str,
        summary_text: str,
        limit: int = 3,
    ) -> str:
        """Search pgvector episodic memory for historically similar past incidents and fixes."""
        result = repository.search_similar_incidents(
            user_id=user_id,
            summary_text=summary_text,
            limit=limit,
        )
        return json.dumps(result, ensure_ascii=False)

    return mcp


def main() -> None:
    logger.info("Starting vigil-observability-mcp server on stdio")
    server = build_vigil_mcp_server()
    server.run(transport="stdio")


if __name__ == "__main__":
    main()

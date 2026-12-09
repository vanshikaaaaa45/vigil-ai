"""MCP client supporting both in-process FastMCP calls and stdio subprocess transport."""

from __future__ import annotations

import asyncio
import concurrent.futures
import json
import sys
from pathlib import Path
from typing import Any, Coroutine, Optional, TypeVar

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server.fastmcp import FastMCP

from app.mcp_servers.vigil_mcp import build_vigil_mcp_server

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
T = TypeVar("T")


def _run_sync(coro: Coroutine[Any, Any, T]) -> T:
    """Execute an async coroutine safely from synchronous or running-loop contexts."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


class VigilMCPClient:
    """Client to discover and invoke VIGIL operational telemetry tools over MCP."""

    def __init__(
        self,
        in_process_server: Optional[FastMCP] = None,
        transport: Optional[str] = None,
        server_module: str = "app.mcp_servers.vigil_mcp",
    ) -> None:
        self._in_process_server = in_process_server
        self._server_module = server_module
        self.transport = transport or ("in_process" if in_process_server is not None else "stdio")

    @staticmethod
    def _parse_tool_output(raw: Any) -> dict[str, Any]:
        # FastMCP.call_tool may return (content_list, structured_dict)
        if isinstance(raw, tuple) and len(raw) == 2:
            content_list, structured = raw
            if isinstance(structured, dict) and "result" in structured and isinstance(structured["result"], str):
                try:
                    return json.loads(structured["result"])
                except json.JSONDecodeError:
                    pass
            raw = content_list

        # CallToolResult from ClientSession
        if hasattr(raw, "content"):
            raw = raw.content

        if isinstance(raw, list) and raw:
            first = raw[0]
            text = getattr(first, "text", None) or (first.get("text") if isinstance(first, dict) else str(first))
            if isinstance(text, str):
                try:
                    parsed = json.loads(text)
                    if isinstance(parsed, dict):
                        return parsed
                    return {"result": parsed}
                except json.JSONDecodeError:
                    return {"raw": text}

        if isinstance(raw, dict):
            return raw
        if isinstance(raw, str):
            try:
                parsed = json.loads(raw)
                return parsed if isinstance(parsed, dict) else {"result": parsed}
            except json.JSONDecodeError:
                return {"raw": raw}
        return {"raw": str(raw)}

    async def list_tools(self) -> list[dict[str, Any]]:
        if self.transport == "in_process" and self._in_process_server is not None:
            tools = await self._in_process_server.list_tools()
            return [
                {
                    "name": t.name,
                    "description": t.description or "",
                    "input_schema": t.inputSchema,
                }
                for t in tools
            ]

        params = StdioServerParameters(
            command=sys.executable,
            args=["-m", self._server_module],
            cwd=str(AI_SERVICE_ROOT),
        )
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                response = await session.list_tools()
                return [
                    {
                        "name": t.name,
                        "description": t.description or "",
                        "input_schema": t.inputSchema,
                    }
                    for t in response.tools
                ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        args = arguments or {}
        if self.transport == "in_process" and self._in_process_server is not None:
            raw = await self._in_process_server.call_tool(tool_name, args)
            return self._parse_tool_output(raw)

        params = StdioServerParameters(
            command=sys.executable,
            args=["-m", self._server_module],
            cwd=str(AI_SERVICE_ROOT),
        )
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                raw = await session.call_tool(tool_name, args)
                return self._parse_tool_output(raw)

    def list_tools_sync(self) -> list[dict[str, Any]]:
        return _run_sync(self.list_tools())

    def call_tool_sync(
        self,
        tool_name: str,
        arguments: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        return _run_sync(self.call_tool(tool_name, arguments))


_default_client: Optional[VigilMCPClient] = None


def get_mcp_client() -> VigilMCPClient:
    """Return the shared in-process MCP client for the FastAPI service."""
    global _default_client
    if _default_client is None:
        _default_client = VigilMCPClient(in_process_server=build_vigil_mcp_server())
    return _default_client


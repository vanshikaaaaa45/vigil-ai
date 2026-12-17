"""Compiled LangGraph StateGraph + HITL runner for VIGIL-AI investigations."""

from __future__ import annotations

import uuid
from typing import Any, Callable, Optional

from langgraph.checkpoint.memory import MemorySaver
from langgraph.graph import END, START, StateGraph

from app.action_executor import ActionExecutor
from app.agent.nodes import AgentDeps, create_agent_nodes
from app.agent.schemas import ApprovalRequest, InvestigateRequest, InvestigationState
from app.config import Settings, get_settings
from app.investigation_store import InvestigationStore
from app.mcp_client import VigilMCPClient, get_mcp_client


def build_investigation_graph(deps: AgentDeps):
    """Compile the stateful LangGraph SRE agent with HITL pause before remediation."""
    nodes = create_agent_nodes(deps)
    workflow = StateGraph(InvestigationState)

    workflow.add_node("triage", nodes["triage"])
    workflow.add_node("gather_telemetry", nodes["gather_telemetry"])
    workflow.add_node("recall_memory", nodes["recall_memory"])
    workflow.add_node("synthesize_rca", nodes["synthesize_rca"])
    workflow.add_node("execute_action", nodes["execute_action"])
    workflow.add_node("finalize_postmortem", nodes["finalize_postmortem"])

    workflow.add_edge(START, "triage")
    workflow.add_edge("triage", "gather_telemetry")
    workflow.add_edge("gather_telemetry", "recall_memory")
    workflow.add_edge("recall_memory", "synthesize_rca")
    workflow.add_edge("synthesize_rca", "execute_action")
    workflow.add_edge("execute_action", "finalize_postmortem")
    workflow.add_edge("finalize_postmortem", END)

    checkpointer = MemorySaver()
    return workflow.compile(
        checkpointer=checkpointer,
        interrupt_before=["execute_action"],
    )


class InvestigationRunner:
    """High-level orchestrator managing LangGraph threads + Postgres persistence."""

    def __init__(
        self,
        *,
        mcp_client: Optional[VigilMCPClient] = None,
        store: Optional[InvestigationStore] = None,
        action_executor: Optional[ActionExecutor] = None,
        settings: Optional[Settings] = None,
        llm_fn: Optional[Callable[..., Any]] = None,
        agent_llm_fn: Optional[Callable[..., Any]] = None,
    ) -> None:
        self.settings = settings or get_settings()
        self.mcp_client = mcp_client or get_mcp_client()
        self.store = store or InvestigationStore()
        self.action_executor = action_executor or ActionExecutor(settings=self.settings)
        self.deps = AgentDeps(
            mcp_client=self.mcp_client,
            store=self.store,
            action_executor=self.action_executor,
            settings=self.settings,
            llm_fn=llm_fn,
            agent_llm_fn=agent_llm_fn,
        )
        self.graph = build_investigation_graph(self.deps)

    async def start_investigation(self, req: InvestigateRequest) -> dict[str, Any]:
        """Create DB record and run LangGraph until HITL pause before `execute_action`."""
        thread_id = f"vigil-{uuid.uuid4().hex[:16]}"
        record = self.store.create_investigation(
            user_id=req.user_id,
            thread_id=thread_id,
            trigger_type=req.trigger_type,
            title=req.title,
            service_name=req.service_name,
            trigger_ref_id=req.trigger_ref_id,
            mode=req.mode,
        )
        investigation_id = str(record["id"])
        config = {"configurable": {"thread_id": thread_id}}

        initial_state: InvestigationState = {
            "investigation_id": investigation_id,
            "thread_id": thread_id,
            "user_id": req.user_id,
            "trigger_type": req.trigger_type,
            "trigger_ref_id": req.trigger_ref_id,
            "service_name": req.service_name,
            "title": req.title,
            "symptom": req.symptom,
            "window_minutes": req.window_minutes,
            "mode": req.mode,
            "agent_trace": [],
            "mcp_tool_calls": [],
            "timeline": [],
            "similar_incidents": [],
        }

        try:
            await self.graph.ainvoke(initial_state, config=config)
        except Exception as exc:
            self.store.mark_failed(
                investigation_id=investigation_id,
                user_id=req.user_id,
                error_msg=f"Investigation failed: {exc}",
            )
            raise

        saved = self.store.get_investigation(investigation_id=investigation_id, user_id=req.user_id)
        return saved or dict(record)

    async def resolve_investigation(
        self,
        *,
        investigation_id: str,
        req: ApprovalRequest,
    ) -> tuple[str, Optional[dict[str, Any]]]:
        """Atomically claim and resume paused LangGraph thread after human approve/reject."""
        execution_key = f"exec-{uuid.uuid4().hex}" if req.decision == "approved" else None
        outcome, existing = self.store.claim_investigation_for_resolution(
            investigation_id=investigation_id,
            user_id=req.user_id,
            decision=req.decision,
            human_comment=req.comment,
            decided_by=req.decided_by or req.user_id,
            execution_key=execution_key,
        )
        if outcome != "claimed" or not existing:
            return (outcome, existing)

        thread_id = existing["thread_id"]
        config = {"configurable": {"thread_id": thread_id}}
        snapshot = self.graph.get_state(config)

        human_patch = {
            "human_decision": req.decision,
            "human_comment": req.comment,
            "decided_by": req.decided_by or req.user_id,
            "execution_key": existing.get("execution_key") or execution_key,
        }

        if snapshot and snapshot.next:
            self.graph.update_state(config, human_patch)
            await self.graph.ainvoke(None, config=config)
        else:
            # Intended durable restart behavior: rebuild execution state directly from
            # PostgreSQL `ai_investigations` row (already atomically claimed above) when
            # the in-memory LangGraph checkpointer has been cleared across a process restart.
            nodes = create_agent_nodes(self.deps)
            rehydrated: InvestigationState = {
                "investigation_id": str(existing["id"]),
                "thread_id": thread_id,
                "user_id": str(existing["user_id"]),
                "trigger_type": existing.get("trigger_type", "manual"),
                "service_name": existing.get("service_name"),
                "title": existing.get("title", ""),
                "severity": existing.get("severity", "high"),
                "root_cause": existing.get("root_cause", ""),
                "confidence": float(existing.get("confidence", 0.0)),
                "blast_radius": existing.get("blast_radius") or [],
                "similar_incidents": existing.get("similar_incidents") or [],
                "proposed_action": existing.get("proposed_action") or {},
                "timeline": existing.get("timeline") or [],
                "mode": existing.get("mode", "pipeline"),
                "agent_trace": existing.get("agent_trace") or [],
                **human_patch,
            }
            step1 = await nodes["execute_action"](rehydrated)
            rehydrated.update(step1)
            await nodes["finalize_postmortem"](rehydrated)

        return ("claimed", self.store.get_investigation(investigation_id=investigation_id, user_id=req.user_id))

    async def recover_interrupted_executions(self, limit: int = 20) -> list[dict[str, Any]]:
        """Reconcile any approved/executing investigations interrupted by a process crash.

        Uses PostgreSQL advisory lock (904217) when available so concurrent recovery
        workers never claim the same interrupted investigation simultaneously.
        """
        lock_conn = None
        lock_acquired = True
        conn_factory = getattr(self.store, "_conn_factory", None)
        if callable(conn_factory):
            try:
                lock_conn = conn_factory().__enter__()
                with lock_conn.cursor() as cur:
                    cur.execute("SELECT pg_try_advisory_lock(904217) AS locked")
                    row = cur.fetchone()
                    lock_acquired = bool(row.get("locked") if isinstance(row, dict) else row[0])
            except Exception:
                lock_acquired = True
                if lock_conn is not None:
                    try:
                        lock_conn.close()
                    except Exception:
                        pass
                    lock_conn = None

        if not lock_acquired:
            if lock_conn is not None:
                try:
                    lock_conn.close()
                except Exception:
                    pass
            return []

        try:
            recoverable = self.store.list_recoverable_investigations(limit=limit)
            recovered: list[dict[str, Any]] = []
            nodes = create_agent_nodes(self.deps)

            for row in recoverable:
                rehydrated: InvestigationState = {
                    "investigation_id": str(row["id"]),
                    "thread_id": row["thread_id"],
                    "user_id": str(row["user_id"]),
                    "trigger_type": row.get("trigger_type", "manual"),
                    "service_name": row.get("service_name"),
                    "title": row.get("title", ""),
                    "severity": row.get("severity", "high"),
                    "root_cause": row.get("root_cause", ""),
                    "confidence": float(row.get("confidence", 0.0)),
                    "blast_radius": row.get("blast_radius") or [],
                    "similar_incidents": row.get("similar_incidents") or [],
                    "proposed_action": row.get("proposed_action") or {},
                    "timeline": row.get("timeline") or [],
                    "mode": row.get("mode", "pipeline"),
                    "agent_trace": row.get("agent_trace") or [],
                    "human_decision": row.get("human_decision") or "approved",
                    "human_comment": row.get("human_comment") or "Recovered after process restart",
                    "decided_by": row.get("decided_by") or str(row["user_id"]),
                    "execution_key": row.get("execution_key") or f"exec-{row['id']}",
                }
                step1 = await nodes["execute_action"](rehydrated)
                rehydrated.update(step1)
                await nodes["finalize_postmortem"](rehydrated)
                updated = self.store.get_investigation(investigation_id=str(row["id"]), user_id=str(row["user_id"]))
                if updated:
                    recovered.append(updated)
            return recovered
        finally:
            if lock_conn is not None:
                try:
                    with lock_conn.cursor() as cur:
                        cur.execute("SELECT pg_advisory_unlock(904217)")
                    lock_conn.commit()
                    lock_conn.close()
                except Exception:
                    pass


_runner: Optional[InvestigationRunner] = None


def get_runner() -> InvestigationRunner:
    global _runner
    if _runner is None:
        _runner = InvestigationRunner()
    return _runner


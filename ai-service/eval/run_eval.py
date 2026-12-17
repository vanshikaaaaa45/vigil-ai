"""Deterministic scenario evaluation runner for VIGIL-AI (no LLM judge).

Usage:
    cd ai-service
    .venv/bin/python -m eval.run_eval
    .venv/bin/python -m eval.run_eval --live-groq
"""

from __future__ import annotations

import argparse
import asyncio
import json
import statistics
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from app.action_executor import ActionExecutor
from app.agent.graph import InvestigationRunner
from app.agent.nodes import _heuristic_rca
from app.agent.schemas import (
    BlastRadiusItem,
    InvestigateRequest,
    ProposedAction,
    RCADiagnosis,
)
from app.config import Settings, get_settings
from app.mcp_client import VigilMCPClient
from app.mcp_servers.vigil_mcp import build_vigil_mcp_server
from eval.scenarios import SCENARIOS, TAXONOMY_KEYWORDS
from tests.test_agent_phase3 import MemoryStore


class ScenarioTelemetryRepo:
    """In-memory TelemetryRepository adapter serving one scenario's telemetry."""

    def __init__(self, telemetry: dict[str, Any], *, enable_memory: bool = True) -> None:
        self._tel = telemetry
        self._enable_memory = enable_memory

    def get_monitor_metrics(self, user_id: str, service_or_name: str = "", window_minutes: int = 60, limit: int = 30) -> dict[str, Any]:
        mons = self._tel.get("monitors", [])
        checks = self._tel.get("checks", [])
        return {
            "user_id": user_id,
            "monitors": mons[:limit],
            "recent_checks": checks[:limit],
            "summary": {"total_monitors": len(mons)},
        }

    def get_past_incidents(self, user_id: str, limit: int = 15, status: Optional[str] = None) -> dict[str, Any]:
        return {"user_id": user_id, "incidents": [], "past_investigations": []}

    def search_logs(self, user_id: str, service: str = "", level: str = "", query_text: str = "", window_minutes: int = 60, limit: int = 40) -> dict[str, Any]:
        logs = self._tel.get("logs", [])
        return {"user_id": user_id, "count": len(logs), "logs": logs[:limit]}

    def get_error_spikes(self, user_id: str, window_minutes: int = 60) -> dict[str, Any]:
        spikes = self._tel.get("spikes", [])
        return {"user_id": user_id, "service_error_counts": spikes, "alert_events": []}

    def get_failed_relay_deliveries(self, user_id: str, channel_slug: str = "", limit: int = 25) -> dict[str, Any]:
        relays = self._tel.get("relays", [])
        return {"user_id": user_id, "count": len(relays), "deliveries": relays[:limit]}

    def search_similar_incidents(self, user_id: str, summary_text: str, limit: int = 3) -> dict[str, Any]:
        if not self._enable_memory:
            return {"user_id": user_id, "matches": []}
        mems = self._tel.get("memories", [])
        return {"user_id": user_id, "matches": mems[:limit]}


def classify_root_cause(text: str) -> str:
    """Classify predicted root_cause string into fixed TAXONOMY without an LLM judge."""
    lower = (text or "").lower()
    scores: dict[str, int] = {}
    for label, keywords in TAXONOMY_KEYWORDS.items():
        hits = sum(1 for kw in keywords if kw in lower)
        if hits > 0:
            scores[label] = hits
    if not scores:
        return "insufficient_evidence"
    return max(scores.items(), key=lambda kv: kv[1])[0]


def score_blast_radius(predicted_items: list[dict[str, Any]], expected_services: list[str]) -> tuple[float, float]:
    """Compute blast-radius precision and recall using substring/component matching."""
    pred_comps = [str(item.get("component") or "").lower().strip() for item in predicted_items if item.get("component")]
    exp_comps = [s.lower().strip() for s in expected_services if s]
    if not pred_comps and not exp_comps:
        return 1.0, 1.0
    if not pred_comps or not exp_comps:
        return 0.0, 0.0

    def _matches(a: str, b: str) -> bool:
        return a == b or a in b or b in a

    tp_pred = sum(1 for p in pred_comps if any(_matches(p, e) for e in exp_comps))
    tp_exp = sum(1 for e in exp_comps if any(_matches(p, e) for p in pred_comps))
    precision = tp_pred / len(pred_comps)
    recall = tp_exp / len(exp_comps)
    return round(precision, 4), round(recall, 4)


def _build_scripted_pipeline_llm(scenario: dict[str, Any]):
    async def _llm(title: str, ctx: dict[str, Any]) -> RCADiagnosis:
        state = ctx["state"]
        evidence = ctx["evidence"]
        diag = _heuristic_rca(state, evidence)
        # Enhance with memory match if present
        sims = state.get("similar_incidents") or []
        if sims and "memory" not in diag.root_cause.lower():
            diag.root_cause = f"{diag.root_cause} (memory: {sims[0].get('summary_text', '')})"
        return diag

    return _llm


def _build_scripted_agent_llm(scenario: dict[str, Any]):
    async def _agent_llm(ctx: dict[str, Any]) -> dict[str, Any]:
        step = ctx["step"]
        state = ctx["state"]
        svc = state.get("service_name") or ""
        if step == 1:
            return {"type": "tool_call", "tool": "get_monitor_metrics", "arguments": {"service_or_name": svc, "window_minutes": 30}, "tokens": 110}
        if step == 2:
            return {"type": "tool_call", "tool": "search_logs", "arguments": {"service": svc, "window_minutes": 30}, "tokens": 130}
        if step == 3:
            return {"type": "tool_call", "tool": "get_failed_relay_deliveries", "arguments": {"limit": 10}, "tokens": 95}
        if step == 4 and scenario["category"] == "recurrence":
            return {"type": "tool_call", "tool": "search_similar_incidents", "arguments": {"summary_text": f"{svc} {state.get('title', '')}"[:120], "limit": 3}, "tokens": 90}

        evidence = ctx["evidence"]
        state_with_sim = {**state, "similar_incidents": ctx.get("similar_incidents") or []}
        diag = _heuristic_rca(state_with_sim, evidence)
        return {"type": "final", "diagnosis": diag, "tokens": 160}

    return _agent_llm


async def run_single(
    scenario: dict[str, Any],
    mode_name: str,
    *,
    enable_memory: bool = True,
    live_settings: Optional[Settings] = None,
) -> dict[str, Any]:
    repo = ScenarioTelemetryRepo(scenario["telemetry"], enable_memory=enable_memory)
    server = build_vigil_mcp_server(repo=repo)  # type: ignore[arg-type]
    mcp_client = VigilMCPClient(in_process_server=server)

    async def noop_handler(user_id: str, action: dict):
        return {"ok": True}

    if mode_name == "heuristic":
        settings = Settings(groq_api_key="")
        runner = InvestigationRunner(
            mcp_client=mcp_client,
            store=MemoryStore(),
            action_executor=ActionExecutor(settings=settings, handler=noop_handler),
            settings=settings,
        )
        req_mode = "pipeline"
    elif mode_name == "pipeline+scripted_llm":
        settings = Settings(groq_api_key="")
        runner = InvestigationRunner(
            mcp_client=mcp_client,
            store=MemoryStore(),
            action_executor=ActionExecutor(settings=settings, handler=noop_handler),
            settings=settings,
            llm_fn=_build_scripted_pipeline_llm(scenario),
        )
        req_mode = "pipeline"
    elif mode_name == "agent+scripted_llm":
        settings = Settings(groq_api_key="", agent_max_steps=6)
        runner = InvestigationRunner(
            mcp_client=mcp_client,
            store=MemoryStore(),
            action_executor=ActionExecutor(settings=settings, handler=noop_handler),
            settings=settings,
            agent_llm_fn=_build_scripted_agent_llm(scenario),
        )
        req_mode = "agent"
    elif mode_name == "pipeline+groq":
        assert live_settings is not None
        runner = InvestigationRunner(
            mcp_client=mcp_client,
            store=MemoryStore(),
            action_executor=ActionExecutor(settings=live_settings, handler=noop_handler),
            settings=live_settings,
        )
        req_mode = "pipeline"
    elif mode_name == "agent+groq":
        assert live_settings is not None
        runner = InvestigationRunner(
            mcp_client=mcp_client,
            store=MemoryStore(),
            action_executor=ActionExecutor(settings=live_settings, handler=noop_handler),
            settings=live_settings,
        )
        req_mode = "agent"
    else:
        raise ValueError(f"Unknown mode_name: {mode_name}")

    req_data = scenario["request"]
    t0 = time.perf_counter()
    inv = await runner.start_investigation(
        InvestigateRequest(
            user_id="eval-tenant",
            trigger_type=req_data["trigger_type"],
            service_name=req_data["service_name"],
            title=req_data["title"],
            symptom=req_data["symptom"],
            window_minutes=req_data["window_minutes"],
            mode=req_mode,  # type: ignore[arg-type]
        )
    )
    latency_ms = round((time.perf_counter() - t0) * 1000, 2)

    predicted_label = classify_root_cause(inv.get("root_cause", ""))
    rc_top1 = 1.0 if predicted_label == scenario["ground_truth_label"] else 0.0
    pred_action = (inv.get("proposed_action") or {}).get("action_type", "")
    action_correct = 1.0 if pred_action == scenario["expected_action"] else 0.0
    precision, recall = score_blast_radius(inv.get("blast_radius") or [], scenario["expected_services"])
    tool_calls = len(inv.get("mcp_tool_calls") or [])
    tokens = sum(int(step.get("tokens", 0)) for step in (inv.get("agent_trace") or []))

    return {
        "scenario_id": scenario["id"],
        "category": scenario["category"],
        "mode": mode_name,
        "predicted_label": predicted_label,
        "ground_truth_label": scenario["ground_truth_label"],
        "root_cause_top1": rc_top1,
        "predicted_action": pred_action,
        "expected_action": scenario["expected_action"],
        "action_correct": action_correct,
        "blast_precision": precision,
        "blast_recall": recall,
        "tool_calls": tool_calls,
        "latency_ms": latency_ms,
        "tokens": tokens,
    }


def aggregate_mode(records: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(records)
    return {
        "runs": n,
        "root_cause_top1_acc": round(sum(r["root_cause_top1"] for r in records) / n, 4),
        "action_correct_acc": round(sum(r["action_correct"] for r in records) / n, 4),
        "blast_precision": round(sum(r["blast_precision"] for r in records) / n, 4),
        "blast_recall": round(sum(r["blast_recall"] for r in records) / n, 4),
        "avg_tool_calls": round(statistics.mean(r["tool_calls"] for r in records), 2),
        "avg_latency_ms": round(statistics.mean(r["latency_ms"] for r in records), 2),
        "avg_tokens": round(statistics.mean(r["tokens"] for r in records), 1),
    }


async def main_async(
    live_groq: bool,
    runs_per_mode: int = 3,
    live_delay_s: float = 0.0,
    live_limit: Optional[int] = None,
) -> dict[str, Any]:
    base_modes = ["heuristic", "pipeline+scripted_llm", "agent+scripted_llm"]
    settings = get_settings()
    has_groq = bool(settings.groq_api_key.strip())

    all_records: list[dict[str, Any]] = []
    summary: dict[str, Any] = {}

    for mode_name in base_modes:
        mode_records = []
        for _run_idx in range(runs_per_mode):
            for sc in SCENARIOS:
                rec = await run_single(sc, mode_name, enable_memory=True)
                mode_records.append(rec)
                all_records.append(rec)
        summary[mode_name] = {"status": "EXECUTED_MOCK" if "scripted" in mode_name else "EXECUTED_HEURISTIC", **aggregate_mode(mode_records)}

    # Recurrence ablation: measure memory enabled vs disabled on the 4 recurrence scenarios
    recurrence_scenarios = [s for s in SCENARIOS if s["category"] == "recurrence"]
    rec_with_mem = [await run_single(s, "heuristic", enable_memory=True) for s in recurrence_scenarios]
    rec_no_mem = [await run_single(s, "heuristic", enable_memory=False) for s in recurrence_scenarios]
    recurrence_ablation = {
        "with_memory_top1_acc": aggregate_mode(rec_with_mem)["root_cause_top1_acc"],
        "without_memory_top1_acc": aggregate_mode(rec_no_mem)["root_cause_top1_acc"],
    }

    if live_groq and has_groq:
        live_scenarios = SCENARIOS[:live_limit] if live_limit else SCENARIOS
        for mode_name in ["pipeline+groq", "agent+groq"]:
            mode_records = []
            for _run_idx in range(runs_per_mode):
                for sc in live_scenarios:
                    rec = await run_single(sc, mode_name, enable_memory=True, live_settings=settings)
                    mode_records.append(rec)
                    all_records.append(rec)
                    if live_delay_s > 0:
                        await asyncio.sleep(live_delay_s)
            summary[mode_name] = {"status": "EXECUTED_REAL_SERVICE", **aggregate_mode(mode_records)}
    else:
        for mode_name in ["pipeline+groq", "agent+groq"]:
            summary[mode_name] = {
                "status": "NOT RUN",
                "command": "cd ai-service && .venv/bin/python -m eval.run_eval --live-groq",
            }

    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "scenario_count": len(SCENARIOS),
        "runs_per_scenario": runs_per_mode,
        "summary": summary,
        "recurrence_memory_ablation": recurrence_ablation,
        "records": all_records,
    }

    out_dir = Path(__file__).resolve().parent / "results"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "eval_results.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")

    md_lines = [
        "# VIGIL-AI Scenario Evaluation Summary",
        "",
        f"- **Generated:** `{payload['generated_at']}`",
        f"- **Scenarios:** {len(SCENARIOS)} (12 standard, 4 noisy/insufficient, 4 recurrence) × {runs_per_mode} runs each",
        "",
        "| Mode | Status | Root-Cause Top-1 | Action Correct | Blast Precision | Blast Recall | Avg Tool Calls | Avg Latency (ms) | Avg Tokens |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for mode_name, stats in summary.items():
        if stats["status"] == "NOT RUN":
            md_lines.append(f"| `{mode_name}` | NOT RUN | - | - | - | - | - | - | - |")
        else:
            md_lines.append(
                f"| `{mode_name}` | {stats['status']} | "
                f"{stats['root_cause_top1_acc']:.2%} | {stats['action_correct_acc']:.2%} | "
                f"{stats['blast_precision']:.2%} | {stats['blast_recall']:.2%} | "
                f"{stats['avg_tool_calls']} | {stats['avg_latency_ms']} | {stats['avg_tokens']} |"
            )

    md_lines.extend([
        "",
        "## Recurrence Memory Ablation (4 recurrence scenarios)",
        f"- **With episodic memory:** `{recurrence_ablation['with_memory_top1_acc']:.2%}` top-1 accuracy",
        f"- **Without episodic memory:** `{recurrence_ablation['without_memory_top1_acc']:.2%}` top-1 accuracy",
        "",
        "## Live Groq Command",
        "```bash",
        "cd ai-service && .venv/bin/python -m eval.run_eval --live-groq",
        "```",
    ])
    (out_dir / "eval_summary.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return payload


def main() -> None:
    parser = argparse.ArgumentParser(description="Run VIGIL-AI 20-scenario evaluation")
    parser.add_argument("--live-groq", action="store_true", help="Also run live Groq LLM modes")
    parser.add_argument("--runs", type=int, default=3, help="Runs per scenario per mode")
    parser.add_argument("--delay", type=float, default=0.0, help="Delay in seconds between live Groq calls")
    parser.add_argument("--limit", type=int, default=None, help="Optional max scenarios for live Groq")
    args = parser.parse_args()
    result = asyncio.run(
        main_async(
            live_groq=args.live_groq,
            runs_per_mode=args.runs,
            live_delay_s=args.delay,
            live_limit=args.limit,
        )
    )
    print(json.dumps(result["summary"], indent=2))
    print("Recurrence ablation:", json.dumps(result["recurrence_memory_ablation"]))


if __name__ == "__main__":
    main()

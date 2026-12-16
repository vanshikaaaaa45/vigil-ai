"""Pydantic schemas and TypedDict state for the VIGIL-AI LangGraph agent."""

from __future__ import annotations

from typing import Any, Literal, Optional, TypedDict
from pydantic import BaseModel, Field

TriggerType = Literal[
    "watch_down",
    "watch_slow",
    "stream_alert",
    "relay_failed",
    "manual",
    "simulated",
]
SeverityLevel = Literal["low", "medium", "high", "critical"]
ActionType = Literal[
    "replay_relay_deliveries",
    "trigger_monitor_check",
    "create_maintenance_window",
    "escalate_incident_report",
]


class BlastRadiusItem(BaseModel):
    component: str = Field(..., description="Affected API, monitor, log service, or webhook listener")
    pillar: Literal["watch", "stream", "relay", "database"] = Field(..., description="VIGIL telemetry pillar")
    impact_level: Literal["low", "medium", "high", "critical"] = Field(default="high")
    detail: str = Field(..., description="Concise factual evidence explaining why this component is affected")


class ProposedAction(BaseModel):
    action_type: ActionType = Field(..., description="Safe remediation action requiring human approval")
    target_id: str = Field(default="", description="Monitor ID, Relay Event ID, or service identifier")
    target_label: str = Field(..., description="Human-readable target name or endpoint")
    reason: str = Field(..., description="Why this action resolves or verifies recovery")
    risk_level: Literal["low", "medium", "high"] = Field(default="medium")
    payload: dict[str, Any] = Field(default_factory=dict)


class RCADiagnosis(BaseModel):
    """Structured root-cause diagnosis returned by Groq LLM or deterministic fallback."""

    root_cause: str = Field(..., description="Evidence-grounded explanation of the root cause")
    confidence: float = Field(ge=0.0, le=1.0, description="Confidence score between 0.0 and 1.0")
    severity: SeverityLevel = Field(default="high")
    service_name: Optional[str] = Field(default=None, description="Primary faulty service or monitor name")
    blast_radius: list[BlastRadiusItem] = Field(default_factory=list)
    proposed_action: ProposedAction
    observed_facts: list[str] = Field(default_factory=list)
    unknowns: list[str] = Field(default_factory=list)
    next_steps: list[str] = Field(default_factory=list)


InvestigationMode = Literal["pipeline", "agent"]


class InvestigateRequest(BaseModel):
    user_id: str = Field(..., min_length=1)
    trigger_type: TriggerType = "manual"
    trigger_ref_id: Optional[str] = None
    service_name: Optional[str] = None
    title: str = Field(..., min_length=3, max_length=500)
    symptom: str = Field(default="", max_length=2000)
    window_minutes: int = Field(default=60, ge=5, le=1440)
    mode: InvestigationMode = "pipeline"


class ApprovalRequest(BaseModel):
    user_id: str = Field(..., min_length=1)
    decision: Literal["approved", "rejected"]
    comment: str = Field(default="", max_length=1000)
    decided_by: Optional[str] = None


class InvestigationState(TypedDict, total=False):
    investigation_id: str
    thread_id: str
    user_id: str
    trigger_type: str
    trigger_ref_id: Optional[str]
    service_name: Optional[str]
    title: str
    symptom: str
    window_minutes: int
    severity: str
    search_query: str

    # Telemetry & Memory collected via MCP
    evidence: dict[str, Any]
    mcp_tool_calls: list[dict[str, Any]]
    similar_incidents: list[dict[str, Any]]
    timeline: list[dict[str, Any]]

    # Synthesis output
    root_cause: str
    confidence: float
    blast_radius: list[dict[str, Any]]
    proposed_action: dict[str, Any]
    llm_used: bool
    diagnosis_mode: str
    fallback_reason: Optional[str]
    incomplete: bool
    budget_exhausted: bool

    # Human-in-the-loop pause/resume
    mode: str
    agent_trace: list[dict[str, Any]]
    _agent_diagnosis: Optional[dict[str, Any]]
    execution_key: Optional[str]
    status: str
    human_decision: Optional[str]
    human_comment: str
    decided_by: Optional[str]
    action_result: dict[str, Any]
    postmortem_md: str


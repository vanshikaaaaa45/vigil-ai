"""Central configuration for VIGIL-AI Python service."""

import os
from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict

WEAK_SECRETS = frozenset(
    {
        "",
        "dev-internal-secret-change-me",
        "secret",
        "changeme",
        "replace_with_secret",
    }
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    port: int = 8001
    environment: str = os.getenv("ENVIRONMENT") or os.getenv("NODE_ENV") or "development"
    database_url: str = "postgresql://vigil:vigil_dev_pass@localhost:5433/vigil"
    redis_url: str = "redis://localhost:6380"
    vigil_backend_url: str = "http://localhost:5001"
    internal_service_secret: str = "dev-internal-secret-change-me"

    groq_api_key: str = ""
    groq_model: str = "openai/gpt-oss-120b"
    groq_fast_model: str = "openai/gpt-oss-20b"

    # Agent mode bounds (mode="agent")
    agent_max_steps: int = 6
    agent_max_tokens: int = 12000
    agent_timeout_seconds: float = 30.0
    agent_max_tool_calls_per_turn: int = 3
    agent_max_cumulative_tool_calls: int = 10
    agent_max_calls_per_tool: int = 3
    agent_tool_timeout_seconds: float = 5.0
    agent_max_tool_output_bytes: int = 4000
    agent_max_cumulative_output_bytes: int = 20000

    # Episodic memory embedding backend: "hash" | "minilm"
    embedding_backend: str = "hash"

    # Durable LangGraph Postgres checkpointer (optional)
    enable_langgraph_postgres_checkpointer: bool = False


def validate_production_secret(settings: Settings) -> None:
    """Reject weak or default internal_service_secret in production."""
    env = (settings.environment or os.getenv("NODE_ENV") or "development").strip().lower()
    if env == "production":
        sec = (settings.internal_service_secret or "").strip()
        if sec in WEAK_SECRETS or len(sec) < 16:
            raise RuntimeError(
                "Refusing to start in production with weak or default INTERNAL_SERVICE_SECRET"
            )


@lru_cache
def get_settings() -> Settings:
    return Settings()


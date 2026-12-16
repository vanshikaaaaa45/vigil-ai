"""Central configuration for VIGIL-AI Python service."""

from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    port: int = 8001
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

    # Episodic memory embedding backend: "hash" | "minilm"
    embedding_backend: str = "hash"

    # Durable LangGraph Postgres checkpointer (optional)
    enable_langgraph_postgres_checkpointer: bool = False


@lru_cache
def get_settings() -> Settings:
    return Settings()


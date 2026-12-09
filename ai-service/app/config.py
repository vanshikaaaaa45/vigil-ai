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


@lru_cache
def get_settings() -> Settings:
    return Settings()


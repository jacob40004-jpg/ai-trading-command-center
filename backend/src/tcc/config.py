"""Runtime settings. All configuration comes from environment variables (prefix ``TCC_``)
or a local ``.env`` file. Secrets are ``SecretStr`` so they never appear in logs/reprs.
Nothing here has a real credential as a default.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="TCC_",
        env_file=(REPO_ROOT / ".env", ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # --- server -----------------------------------------------------------------------
    host: str = "127.0.0.1"
    """Bind address. Localhost by default; exposing beyond it requires auth (not yet built)."""
    port: int = 8000
    cors_origins: list[str] = ["http://127.0.0.1:5173", "http://localhost:5173"]

    # --- storage ----------------------------------------------------------------------
    database_url: str = "postgresql+asyncpg://tcc:tcc@127.0.0.1:5432/tcc"

    # --- configuration files ------------------------------------------------------------
    config_dir: Path = REPO_ROOT / "config"
    risk_policy_file: str = "risk_policies/default.v2.yaml"
    profiles_dir: str = "profiles"
    account_profile: str = "dev"
    """Profile the risk engine evaluates against: ``dev`` (static, development) or a broker
    snapshot profile such as ``robinhood_live``. Shown on every decision."""
    manual_calendar_file: str = "calendars/manual_events.yaml"

    # --- ingestion ----------------------------------------------------------------------
    ingest_enabled: bool = True
    quote_symbols: list[str] = ["SPX", "SPY", "VIX", "QQQ", "IWM"]
    chain_underlyings: list[str] = ["SPX", "SPY"]
    quote_interval_seconds: int = Field(default=30, ge=5)
    chain_interval_seconds: int = Field(default=120, ge=30)
    calendar_interval_seconds: int = Field(default=6 * 3600, ge=300)
    chain_max_expiries: int = Field(default=8, ge=1, le=40)
    chain_strike_window_pct: float = Field(default=0.08, gt=0, le=1)
    chain_anchor_days: list[int] = [30, 60]
    """Also keep the expiries bracketing these tenors (constant-maturity IV needs them)."""
    analytics_max_age_seconds: int = Field(default=900, ge=60)
    # --- Stage B agents (advisory; disabled without a key) ---
    anthropic_api_key: SecretStr | None = None
    """TCC's own Anthropic API key (env TCC_ANTHROPIC_API_KEY). Never the Claude Code session's."""
    anthropic_api_url: str = "https://api.anthropic.com/v1/messages"
    agents_config_file: str = "agents/agents.v1.yaml"
    """Options analytics older than this are labeled STALE."""
    """Keep strikes within +/- this fraction of spot when storing chains."""
    http_user_agent: str = "ai-trading-command-center/0.1 (personal research; contact: repo owner)"

    # --- data-only connector bridge (inbound imports from a local Claude session) ---------
    bridge_token: SecretStr | None = None
    """Shared secret the local bridge must send (X-TCC-Bridge-Token). Unset => bridge disabled."""
    account_hash_salt: SecretStr | None = None
    """Salt for hashing account numbers (raw numbers are never stored). Required for broker imports."""
    bridge_max_payload_bytes: int = Field(default=2_000_000, ge=10_000, le=20_000_000)
    bridge_max_capture_age_hours: int = Field(default=24, ge=1, le=24 * 7)

    # --- optional providers (never required) ---------------------------------------------
    alpha_vantage_api_key: SecretStr | None = None
    fred_api_key: SecretStr | None = None
    robinhood_mcp_url: str | None = None
    """Streamable-HTTP URL of a Robinhood MCP server reachable by this backend (if any)."""
    robinhood_mcp_token: SecretStr | None = None

    def config_path(self, rel: str) -> Path:
        return self.config_dir / rel


@lru_cache
def get_settings() -> Settings:
    return Settings()

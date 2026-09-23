"""Composition root: builds providers, repository, services and the optional broker gateway."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import httpx

from tcc.accounts.profiles import ProfileError, ProfileFile, ProfileKind, load_profiles
from tcc.accounts.providers import BrokerSnapshotAccountProvider, StaticProfileAccountProvider
from tcc.agents.llm_anthropic import AnthropicClient
from tcc.app.agent_service import AgentOrchestrator, load_agents_config
from tcc.app.journal_service import JournalService
from tcc.app.options_analytics_service import OptionsAnalyticsService
from tcc.app.risk_service import RiskService
from tcc.autonomy.stages import CURRENT_STAGE
from tcc.bridge.service import BridgeConfig, BridgeService
from tcc.config import Settings
from tcc.db.agent_repo import AgentRepository
from tcc.db.analytics_repo import AnalyticsRepository
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.journal_repo import JournalRepository
from tcc.db.repository import Repository, make_engine
from tcc.gateway.connections import open_streamable_http_gateway
from tcc.gateway.mcp_gateway import GatewayCall, ReadOnlyMcpGateway
from tcc.gateway.tool_policy import ROBINHOOD_READ_ALLOWLIST
from tcc.ingest.service import Hub, IngestionService
from tcc.providers.cboe import CboeDelayedProvider
from tcc.providers.fed_calendar import FedFomcCalendarProvider
from tcc.providers.fred import FredCsvProvider
from tcc.providers.local_files import ManualCalendarProvider
from tcc.risk.policy import RiskPolicy, load_policy

log = logging.getLogger(__name__)


@dataclass
class BrokerStatus:
    configured: bool = False
    connected: bool = False
    server: str = "robinhood"
    error: str | None = None
    visible_tools: list[str] = field(default_factory=list)
    blocked_tools: list[tuple[str, str]] = field(default_factory=list)


@dataclass
class AppContext:
    settings: Settings
    repo: Repository
    hub: Hub
    http: httpx.AsyncClient
    ingestion: IngestionService
    risk: RiskService
    policy: RiskPolicy
    account_provider: StaticProfileAccountProvider | BrokerSnapshotAccountProvider
    profiles: dict[str, ProfileFile]
    bridge_repo: BridgeRepository
    journal_repo: JournalRepository
    journal: JournalService
    bridge: BridgeService
    options_analytics: OptionsAnalyticsService
    agents: AgentOrchestrator
    broker: BrokerStatus
    broker_gateway: ReadOnlyMcpGateway | None
    _stack: contextlib.AsyncExitStack

    async def close(self) -> None:
        await self.ingestion.stop()
        await self._stack.aclose()


async def build_context(settings: Settings, *, start_ingestion: bool) -> AppContext:
    stack = contextlib.AsyncExitStack()
    policy = load_policy(settings.config_path(settings.risk_policy_file))

    engine = make_engine(settings.database_url)
    stack.push_async_callback(engine.dispose)
    repo = Repository(engine)
    await repo.register_policy(policy)  # refuses to start if a known version was edited

    http = httpx.AsyncClient(headers={"User-Agent": settings.http_user_agent}, follow_redirects=True)
    stack.push_async_callback(http.aclose)

    cboe = CboeDelayedProvider(http)
    hub = Hub()
    bridge_repo = BridgeRepository(engine)
    journal_repo = JournalRepository(engine)
    profiles = load_profiles(settings.config_path(settings.profiles_dir))
    if settings.account_profile not in profiles:
        raise ProfileError(f"TCC_ACCOUNT_PROFILE={settings.account_profile!r} is not a configured profile")
    options_analytics = OptionsAnalyticsService(
        repo, AnalyticsRepository(engine), max_age_seconds=settings.analytics_max_age_seconds
    )
    ingestion = IngestionService(
        settings=settings,
        repo=repo,
        bridge_repo=bridge_repo,
        hub=hub,
        quotes=cboe,
        chains=cboe,
        bars=cboe,
        calendars=[
            FedFomcCalendarProvider(http),
            ManualCalendarProvider(settings.config_path(settings.manual_calendar_file)),
        ],
        series=FredCsvProvider(http),
        on_chain=options_analytics.on_chain,
        on_quotes=options_analytics.on_quotes,
    )
    active = profiles[settings.account_profile]
    accounts: StaticProfileAccountProvider | BrokerSnapshotAccountProvider = (
        StaticProfileAccountProvider(active)
        if active.profile.kind == ProfileKind.STATIC
        else BrokerSnapshotAccountProvider(active.profile, bridge_repo, journal_repo)
    )
    risk = RiskService(repo, accounts, policy, coverage=bridge_repo.coverage)
    journal = JournalService(journal_repo, bridge_repo, repo, profiles, policy)

    async def on_orders(profile_id: str) -> None:
        await journal.reconcile_orders(profile_id)

    bridge = BridgeService(
        BridgeConfig(
            token=settings.bridge_token.get_secret_value() if settings.bridge_token else None,
            salt=settings.account_hash_salt.get_secret_value().encode()
            if settings.account_hash_salt
            else None,
            max_payload_bytes=settings.bridge_max_payload_bytes,
            max_capture_age=timedelta(hours=settings.bridge_max_capture_age_hours),
        ),
        profiles,
        bridge_repo,
        repo,
        on_orders=on_orders,
    )

    key = settings.anthropic_api_key.get_secret_value() if settings.anthropic_api_key else None
    agents = AgentOrchestrator(
        repo=repo,
        agents=AgentRepository(engine),
        bridge=bridge_repo,
        risk=risk,
        analytics=options_analytics,
        accounts=accounts,
        policy=policy,
        llm=AnthropicClient(http, key, settings.anthropic_api_url) if key else None,
        config=load_agents_config(settings.config_path(settings.agents_config_file)),
        stage=CURRENT_STAGE,
        disabled_reason=None if key else "TCC_ANTHROPIC_API_KEY is not set: agents are disabled",
    )

    broker = BrokerStatus(configured=bool(settings.robinhood_mcp_url))
    gateway: ReadOnlyMcpGateway | None = None
    if settings.robinhood_mcp_url:

        async def audit_sink(call: GatewayCall) -> None:
            await repo.audit(
                "gateway",
                "broker_tool_call" if call.allowed else "broker_tool_blocked",
                {
                    "server": call.server,
                    "tool": call.tool,
                    "allowed": call.allowed,
                    "reason": call.reason,
                    "argument_keys": list(call.argument_keys),
                },
            )

        try:
            gateway = await stack.enter_async_context(
                open_streamable_http_gateway(
                    "robinhood", settings.robinhood_mcp_url, settings.robinhood_mcp_token, audit_sink
                )
            )
            broker.connected = True
            broker.visible_tools = await gateway.list_tools()
            broker.blocked_tools = await gateway.list_blocked_tools()
        except Exception as e:  # broker is optional; run without it and say why
            broker.error = f"{type(e).__name__}: {e}"[:300]
            log.warning("robinhood MCP unavailable: %s", broker.error)
    else:
        broker.visible_tools = sorted(ROBINHOOD_READ_ALLOWLIST)

    if start_ingestion and settings.ingest_enabled:

        async def backfill() -> None:
            # derive IV observations from snapshots already stored (idempotent, background)
            try:
                n = await options_analytics.backfill(list(settings.chain_underlyings))
                log.info("iv observations backfilled: %d new", n)
            except Exception as e:  # analytics history must never affect the app
                log.warning("iv observation backfill failed: %s", e)

        task = asyncio.create_task(backfill())

        async def cancel_backfill() -> None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

        stack.push_async_callback(cancel_backfill)
        ingestion.start()
    else:
        ingestion.register_status_only()

    return AppContext(
        settings=settings,
        repo=repo,
        hub=hub,
        http=http,
        ingestion=ingestion,
        risk=risk,
        policy=policy,
        account_provider=accounts,
        profiles=profiles,
        bridge_repo=bridge_repo,
        journal_repo=journal_repo,
        journal=journal,
        bridge=bridge,
        options_analytics=options_analytics,
        agents=agents,
        broker=broker,
        broker_gateway=gateway,
        _stack=stack,
    )


def broker_status_dict(b: BrokerStatus) -> dict[str, Any]:
    return {
        "mode": "read_only",
        "execution": "not implemented: no code path to place, cancel or exercise orders",
        "configured": b.configured,
        "connected": b.connected,
        "server": b.server,
        "error": b.error,
        "allowed_tools": b.visible_tools,
        "blocked_tools": [{"tool": t, "reason": r} for t, r in b.blocked_tools],
    }

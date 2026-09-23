"""Composition root: builds providers, repository, services and the optional broker gateway."""

from __future__ import annotations

import contextlib
import logging
from dataclasses import dataclass, field
from typing import Any

import httpx

from tcc.app.risk_service import RiskService
from tcc.config import Settings
from tcc.db.repository import Repository, make_engine
from tcc.gateway.connections import open_streamable_http_gateway
from tcc.gateway.mcp_gateway import GatewayCall, ReadOnlyMcpGateway
from tcc.gateway.tool_policy import ROBINHOOD_READ_ALLOWLIST
from tcc.ingest.service import Hub, IngestionService
from tcc.providers.cboe import CboeDelayedProvider
from tcc.providers.fed_calendar import FedFomcCalendarProvider
from tcc.providers.fred import FredCsvProvider
from tcc.providers.local_files import DevProfileAccountProvider, ManualCalendarProvider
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
    account_provider: DevProfileAccountProvider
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
    ingestion = IngestionService(
        settings=settings,
        repo=repo,
        hub=hub,
        quotes=cboe,
        chains=cboe,
        bars=cboe,
        calendars=[
            FedFomcCalendarProvider(http),
            ManualCalendarProvider(settings.config_path(settings.manual_calendar_file)),
        ],
        series=FredCsvProvider(http),
    )
    accounts = DevProfileAccountProvider(settings.config_path(settings.account_profile_file))
    risk = RiskService(repo, accounts, policy, coverage=lambda: ingestion.calendar_coverage)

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

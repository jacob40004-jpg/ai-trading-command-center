"""Account-state providers for the risk engine.

* ``StaticProfileAccountProvider`` -- the development profile (environment=development).
* ``BrokerSnapshotAccountProvider`` -- a live/paper account built ONLY from data-only bridge
  imports: latest account snapshot + latest positions snapshot + today's closed journal trades.
  ``snapshot_as_of`` is the OLDER of the two snapshots, so freshness is judged conservatively.
"""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from tcc.accounts.grouping import GroupedPosition, Leg, group_positions
from tcc.accounts.pnl import DayPnl, DayPnlUnknown, day_pnl
from tcc.accounts.profiles import AccountProfile, ProfileFile
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.journal_repo import JournalRepository
from tcc.journal.models import TradeStatus
from tcc.providers.base import ProviderError
from tcc.risk.models import AccountState, ClosedTrade, OpenPosition

NY = ZoneInfo("America/New_York")


class AccountUnavailable(ProviderError):
    """No usable account data (e.g. a broker profile that has never been synced)."""


class StaticProfileAccountProvider:
    def __init__(self, pf: ProfileFile) -> None:
        self.profile: AccountProfile = pf.profile
        self._account = pf.account or {}
        self.provider_id = "dev_profile"

    async def get_account_state(self, now: datetime) -> AccountState:
        return AccountState.model_validate(
            {
                **self._account,
                "as_of": now.isoformat(),
                "source": self.provider_id,
                "profile_id": self.profile.profile_id,
                "environment": self.profile.environment.value,
                "snapshot_as_of": None,
            }
        )


def legs_from_rows(rows: list[dict[str, Any]]) -> list[Leg]:
    out = []
    for r in rows:
        out.append(
            Leg(
                underlying=str(r["underlying"]),  # normalized (SPXW -> SPX) when imported
                instrument_type=str(r["instrument_type"]),
                side=str(r["side"]),
                quantity=Decimal(str(r["quantity"])),
                avg_price=Decimal(str(r["average_open_price"])),
                mark=Decimal(str(r["mark_price"])) if r.get("mark_price") is not None else None,
                multiplier=int(str(r["multiplier"])),
                expiration=r.get("expiration"),
                strike=Decimal(str(r["strike"])) if r.get("strike") is not None else None,
                right=str(r["option_right"]) if r.get("option_right") else None,
            )
        )
    return out


def to_open_position(g: GroupedPosition) -> OpenPosition:
    return OpenPosition(
        position_id=g.position_id,
        underlying=g.underlying,
        strategy_type=g.strategy_type,
        bias=g.bias,
        max_loss=g.max_loss,
        unrealized_pnl=g.unrealized_pnl,
    )


class BrokerSnapshotAccountProvider:
    def __init__(self, profile: AccountProfile, bridge: BridgeRepository, journal: JournalRepository) -> None:
        self.profile = profile
        self._bridge = bridge
        self._journal = journal
        self.provider_id = f"{profile.broker or 'broker'}_bridge"

    async def grouped_positions(self) -> tuple[datetime | None, list[GroupedPosition]]:
        as_of, rows = await self._position_rows()
        return as_of, group_positions(legs_from_rows(rows))

    async def _position_rows(self) -> tuple[datetime | None, list[dict[str, Any]]]:
        head, rows = await self._bridge.latest_positions(self.profile.profile_id)
        if head is None:
            return None, []
        return (rows[0]["as_of"] if rows else head["captured_at"]), rows

    async def today_pnl(self, now: datetime) -> DayPnl | DayPnlUnknown | None:
        snap = await self._bridge.latest_account_snapshot(self.profile.profile_id)
        if snap is None:
            return None
        _, rows = await self._position_rows()
        return day_pnl(snap, rows, now.astimezone(NY).date())

    async def get_account_state(self, now: datetime) -> AccountState:
        snap = await self._bridge.latest_account_snapshot(self.profile.profile_id)
        if snap is None:
            raise AccountUnavailable(
                f"profile '{self.profile.profile_id}' has no account snapshot yet; run the bridge sync first"
            )
        pos_as_of, rows = await self._position_rows()
        grouped = group_positions(legs_from_rows(rows))
        if pos_as_of is None:
            raise AccountUnavailable(f"profile '{self.profile.profile_id}' has no positions snapshot yet")
        today = now.astimezone(NY).date()
        closed = [
            ClosedTrade(
                trade_id=str(t.trade_id),
                underlying=t.underlying,
                closed_at=t.closed_at,
                realized_pnl=t.realized_pnl,
            )
            for t in await self._journal.list_trades(self.profile.profile_id, TradeStatus.CLOSED, limit=200)
            if t.closed_at is not None
            and t.realized_pnl is not None
            and t.closed_at.astimezone(NY).date() == today
        ]
        pnl = day_pnl(snap, rows, today)
        if isinstance(pnl, DayPnlUnknown):
            raise AccountUnavailable(f"today's P/L is unknown ({pnl.reason}); refusing to evaluate")
        return AccountState(
            as_of=now,
            source=self.provider_id,
            profile_id=self.profile.profile_id,
            environment=self.profile.environment,
            snapshot_as_of=min(snap["as_of"], pos_as_of),
            equity=pnl.start_of_day_equity,
            # Carried as one figure (broker prior-close basis, or realized + open-leg change
            # since the prior close; see tcc.accounts.pnl) so nothing is double counted.
            realized_pnl_today=Decimal(0),
            unrealized_pnl_today=pnl.day_pnl,
            open_positions=[to_open_position(g) for g in grouped],
            closed_trades_today=closed,
        )

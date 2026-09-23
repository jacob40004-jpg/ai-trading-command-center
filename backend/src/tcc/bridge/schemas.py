"""Bridge payload schemas (schema_version 1). Untrusted input: strict and bounded.

* ``extra="forbid"`` everywhere; unknown fields are rejected, not ignored.
* Free text only from an allow-listed character set with length caps.
* Identifiers, symbols and tool names match narrow patterns.
* Money/quantities are Decimals with bounds (no NaN/Infinity).
* Timestamps must be timezone-aware.
* ``retrieved_with`` must name only read-only connector tools (checked in the service).
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

SCHEMA_VERSION = 1

# Letters/digits (incl. unicode letters), space and a small punctuation set. No <, >, {, },
# backticks, quotes, backslashes, control characters or newlines.
_SAFE_TEXT = r"^[\w &()'.,:;%/+\-\u2013\u2014\[\]#@$!?]{1,200}$"


def _no_script_markers(v: str) -> str:
    low = v.lower()
    for marker in ("javascript:", "data:", "vbscript:", "file:"):
        if marker in low:
            raise ValueError("text contains a disallowed scheme marker")
    return v


SafeText = Annotated[str, StringConstraints(pattern=_SAFE_TEXT), AfterValidator(_no_script_markers)]
ShortText = Annotated[
    str,
    StringConstraints(pattern=r"^[\w &()'.,:;%/+\-\u2013\u2014]{0,300}$"),
    AfterValidator(_no_script_markers),
]
Ref = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9\-_]{1,64}$")]
ToolName = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{2,63}$")]
Symbol = Annotated[str, StringConstraints(pattern=r"^[A-Z]{1,6}$")]
AccountNumber = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9]{6,20}$")]
Country = Annotated[str, StringConstraints(pattern=r"^[A-Z]{2,3}$")]

Money = Annotated[
    Decimal,
    Field(ge=Decimal("-1e12"), le=Decimal("1e12"), max_digits=18, decimal_places=4, allow_inf_nan=False),
]
NonNegMoney = Annotated[
    Decimal, Field(ge=0, le=Decimal("1e12"), max_digits=18, decimal_places=4, allow_inf_nan=False)
]
Price = Annotated[
    Decimal, Field(ge=0, le=Decimal("1e6"), max_digits=14, decimal_places=4, allow_inf_nan=False)
]
Strike = Annotated[
    Decimal, Field(gt=0, le=Decimal("1e6"), max_digits=12, decimal_places=3, allow_inf_nan=False)
]
Qty = Annotated[Decimal, Field(gt=0, le=Decimal("1e6"), max_digits=14, decimal_places=4, allow_inf_nan=False)]
Stat = Annotated[float, Field(ge=-1e9, le=1e9, allow_inf_nan=False)]


class BridgeSource(StrEnum):
    ROBINHOOD = "robinhood_via_claude"
    BIGDATA = "bigdata_via_claude"


class ImportKind(StrEnum):
    ACCOUNT_SNAPSHOT = "account_snapshot"
    POSITIONS = "positions"
    ORDERS = "orders"
    ECONOMIC_EVENTS = "economic_events"


KIND_SOURCE: dict[ImportKind, BridgeSource] = {
    ImportKind.ACCOUNT_SNAPSHOT: BridgeSource.ROBINHOOD,
    ImportKind.POSITIONS: BridgeSource.ROBINHOOD,
    ImportKind.ORDERS: BridgeSource.ROBINHOOD,
    ImportKind.ECONOMIC_EVENTS: BridgeSource.BIGDATA,
}


class _Strict(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", str_strip_whitespace=False)


class Envelope(_Strict):
    schema_version: Literal[1]
    source: BridgeSource
    captured_at: AwareDatetime
    """When the Claude bridge read the data from the connector."""
    retrieved_with: list[ToolName] = Field(min_length=1, max_length=12)
    """Connector tools used to obtain the data. Must all be read-only allowlisted tools."""


class BrokerEnvelope(Envelope):
    environment: Literal["live", "paper"]
    profile_id: Ref
    account_number: AccountNumber
    """Received over localhost only; hashed + masked immediately, never stored raw."""


# ------------------------------------------------------------------ account snapshot
class AccountSnapshotImport(BrokerEnvelope):
    as_of: AwareDatetime
    currency: Literal["USD"]
    equity: NonNegMoney
    equity_previous_close: NonNegMoney = Field(gt=0)
    """Start-of-day equity; the basis for percentage risk limits."""
    cash: Money | None = None
    buying_power: NonNegMoney | None = None
    options_buying_power: NonNegMoney | None = None


# ------------------------------------------------------------------ positions
class PositionLegIn(_Strict):
    instrument_type: Literal["option", "equity"]
    underlying: Symbol
    option_root: Symbol | None = None
    """OCC root, e.g. SPXW, SPX, SPY. Options only."""
    expiration: date | None = None
    strike: Strike | None = None
    right: Literal["call", "put"] | None = None
    side: Literal["long", "short"]
    quantity: Qty
    average_open_price_per_share: Price
    """Per-share premium/price (Robinhood option average_price is per contract: divide by 100)."""
    mark_price_per_share: Price | None = None
    multiplier: int = Field(ge=1, le=1000)

    @model_validator(mode="after")
    def _shape(self) -> PositionLegIn:
        opt_fields = (self.option_root, self.expiration, self.strike, self.right)
        if self.instrument_type == "option":
            if any(v is None for v in opt_fields):
                raise ValueError("option legs need option_root, expiration, strike and right")
            if (
                self.right == "put"
                and self.strike is not None
                and self.average_open_price_per_share > self.strike
            ):
                raise ValueError("put premium above strike: price is probably per contract, not per share")
        elif any(v is not None for v in opt_fields):
            raise ValueError("equity legs must not carry option fields")
        return self


class PositionsImport(BrokerEnvelope):
    as_of: AwareDatetime
    legs: list[PositionLegIn] = Field(max_length=500)


# ------------------------------------------------------------------ orders
class OrderState(StrEnum):
    QUEUED = "queued"
    CONFIRMED = "confirmed"
    PARTIALLY_FILLED = "partially_filled"
    FILLED = "filled"
    CANCELLED = "cancelled"
    REJECTED = "rejected"
    FAILED = "failed"
    EXPIRED = "expired"


class OrderLegIn(_Strict):
    side: Literal["buy", "sell"]
    position_effect: Literal["open", "close"]
    option_root: Symbol
    underlying: Symbol
    expiration: date
    strike: Strike
    right: Literal["call", "put"]
    ratio_quantity: int = Field(ge=1, le=10)


class OrderIn(_Strict):
    broker_order_ref: Ref
    created_at: AwareDatetime
    updated_at: AwareDatetime
    state: OrderState
    order_type: Literal["limit", "market", "stop_limit", "stop_market"]
    time_in_force: Literal["gfd", "gtc", "ioc", "opg"] | None = None
    direction: Literal["credit", "debit"] | None = None
    quantity: Qty
    processed_quantity: Annotated[Decimal, Field(ge=0, le=Decimal("1e6"), allow_inf_nan=False)]
    limit_price: Price | None = None
    average_net_fill_price: Price | None = None
    """Net premium per unit of the whole (multi-leg) order, always positive."""
    legs: list[OrderLegIn] = Field(min_length=1, max_length=4)
    strategy_hint: Annotated[str, StringConstraints(pattern=r"^[a-z_]{1,40}$")] | None = None

    @model_validator(mode="after")
    def _consistent(self) -> OrderIn:
        if self.processed_quantity > self.quantity:
            raise ValueError("processed_quantity exceeds quantity")
        if self.updated_at < self.created_at:
            raise ValueError("updated_at before created_at")
        if len(self.legs) > 1 and self.direction is None:
            raise ValueError("multi-leg orders need a direction")
        if self.state == OrderState.FILLED and self.average_net_fill_price is None:
            raise ValueError("filled orders need average_net_fill_price")
        if len({leg.underlying for leg in self.legs}) != 1:
            raise ValueError("all legs must share one underlying")
        return self


class OrdersImport(BrokerEnvelope):
    as_of: AwareDatetime
    orders: list[OrderIn] = Field(max_length=1000)

    @model_validator(mode="after")
    def _unique(self) -> OrdersImport:
        refs = [o.broker_order_ref for o in self.orders]
        if len(refs) != len(set(refs)):
            raise ValueError("duplicate broker_order_ref in payload")
        return self


# ------------------------------------------------------------------ economic events
class Impact(StrEnum):
    HIGH = "HIGH"
    MEDIUM = "MEDIUM"
    LOW = "LOW"
    NONE = "NONE"


class CalendarQuery(_Strict):
    """Exactly what the bridge asked the calendar for (determines what counts as covered)."""

    countries: list[Country] = Field(min_length=1, max_length=20)
    impacts: list[Impact] | None = None
    categories: list[Annotated[str, StringConstraints(pattern=r"^[a-z\-]{2,32}$")]] | None = None
    start_date: date
    end_date: date

    @model_validator(mode="after")
    def _window(self) -> CalendarQuery:
        if self.end_date < self.start_date:
            raise ValueError("end_date before start_date")
        if (self.end_date - self.start_date).days > 120:
            raise ValueError("calendar window longer than 120 days")
        return self


class EconomicEventIn(_Strict):
    name: SafeText
    country: Country
    category: Annotated[str, StringConstraints(pattern=r"^[a-z\-]{2,32}$")] | None = None
    impact: Impact
    scheduled_at: AwareDatetime
    consensus: Stat | None = None
    prior: Stat | None = None
    actual: Stat | None = None
    revised: Stat | None = None
    unit: Annotated[str, StringConstraints(pattern=r"^[A-Za-z%$]{1,8}$")] | None = None


class EconomicEventsImport(Envelope):
    query: CalendarQuery
    events: list[EconomicEventIn] = Field(max_length=2000)

    @model_validator(mode="after")
    def _inside_window(self) -> EconomicEventsImport:
        for e in self.events:
            d = e.scheduled_at.date()
            if (d - self.query.start_date).days < -1 or (d - self.query.end_date).days > 1:
                raise ValueError(f"event '{e.name}' at {e.scheduled_at} is outside the queried window")
        return self


IMPORT_MODELS: dict[ImportKind, type[Envelope]] = {
    ImportKind.ACCOUNT_SNAPSHOT: AccountSnapshotImport,
    ImportKind.POSITIONS: PositionsImport,
    ImportKind.ORDERS: OrdersImport,
    ImportKind.ECONOMIC_EVENTS: EconomicEventsImport,
}

"""Option contracts, quotes and chain snapshots."""

from __future__ import annotations

import re
from datetime import date
from decimal import Decimal
from enum import StrEnum

from pydantic import BaseModel, ConfigDict

from tcc.domain.provenance import Provenance


class OptionRight(StrEnum):
    CALL = "call"
    PUT = "put"


class ExerciseStyle(StrEnum):
    AMERICAN = "american"
    EUROPEAN = "european"


class Settlement(StrEnum):
    """When the settlement value is determined."""

    AM = "am"  # e.g. standard monthly SPX (settles on the opening print)
    PM = "pm"  # e.g. SPXW weeklies/dailies and SPY


class SettlementType(StrEnum):
    CASH = "cash"
    PHYSICAL = "physical"


# OCC symbology: ROOT (1-6 chars) + YYMMDD + C/P + strike * 1000 (8 digits).
_OCC_RE = re.compile(r"^(?P<root>[A-Z]{1,6})(?P<ymd>\d{6})(?P<cp>[CP])(?P<strike>\d{8})$")

# Roots we understand for the initial SPY/SPX focus. Anything else is parsed generically.
_ROOT_UNDERLYING = {"SPXW": "SPX", "SPX": "SPX", "SPY": "SPY", "XSP": "XSP", "QQQ": "QQQ", "IWM": "IWM"}


class OptionContract(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    occ_symbol: str
    underlying: str
    root: str
    expiration: date
    strike: Decimal
    right: OptionRight
    exercise_style: ExerciseStyle
    settlement: Settlement
    settlement_type: SettlementType
    multiplier: int = 100


class OccParseError(ValueError):
    pass


def parse_occ_symbol(symbol: str) -> OptionContract:
    """Parse an OCC option symbol (spaces allowed) into an OptionContract.

    Contract-style metadata is derived from the root:
    * ``SPX``  -> European, cash-settled, AM-settled (monthly)
    * ``SPXW`` -> European, cash-settled, PM-settled (weeklies / dailies / 0DTE)
    * ``SPY``  and other ETFs/equities -> American, physically settled, PM
    """
    m = _OCC_RE.match(symbol.replace(" ", ""))
    if m is None:
        raise OccParseError(f"not an OCC option symbol: {symbol!r}")
    root = m["root"]
    ymd = m["ymd"]
    expiration = date(2000 + int(ymd[0:2]), int(ymd[2:4]), int(ymd[4:6]))
    strike = Decimal(int(m["strike"])) / Decimal(1000)
    right = OptionRight.CALL if m["cp"] == "C" else OptionRight.PUT
    underlying = _ROOT_UNDERLYING.get(root, root)
    if root in ("SPX", "SPXW", "XSP"):
        style, settle_type = ExerciseStyle.EUROPEAN, SettlementType.CASH
        settlement = Settlement.AM if root == "SPX" else Settlement.PM
    else:
        style, settle_type, settlement = ExerciseStyle.AMERICAN, SettlementType.PHYSICAL, Settlement.PM
    return OptionContract(
        occ_symbol=f"{root}{ymd}{m['cp']}{m['strike']}",
        underlying=underlying,
        root=root,
        expiration=expiration,
        strike=strike,
        right=right,
        exercise_style=style,
        settlement=settlement,
        settlement_type=settle_type,
    )


class OptionQuote(BaseModel):
    """One contract's market in a chain snapshot. Greeks/IV here are vendor-supplied."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    contract: OptionContract
    bid: float | None
    ask: float | None
    last: float | None = None
    volume: float | None = None
    open_interest: float | None = None
    iv: float | None = None
    """Implied volatility as a decimal (0.18 == 18%)."""
    delta: float | None = None
    gamma: float | None = None
    theta: float | None = None
    vega: float | None = None

    @property
    def mid(self) -> float | None:
        if self.bid is None or self.ask is None or self.ask <= 0 or self.bid < 0:
            return None
        return (self.bid + self.ask) / 2


class OptionChainSnapshot(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    underlying: str
    underlying_price: float
    quotes: list[OptionQuote]
    provenance: Provenance

    def expirations(self) -> list[date]:
        return sorted({q.contract.expiration for q in self.quotes})

    def for_expiration(self, expiration: date) -> list[OptionQuote]:
        return [q for q in self.quotes if q.contract.expiration == expiration]

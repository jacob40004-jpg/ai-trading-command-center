"""Bridge ingestion service: the trust boundary for connector-derived data.

Every payload is untrusted. Acceptance requires, in order:
1. bridge enabled (token + account-hash salt configured) and a matching token;
2. size limit;
3. strict schema validation for the declared import kind (unknown fields rejected);
4. source matches the kind (Robinhood -> account/positions/orders, Bigdata.com -> calendar);
5. ``retrieved_with`` names only read-only allowlisted connector tools;
6. timestamps sane (not in the future, not too old);
7. broker imports: profile exists, is a broker-snapshot profile of the same environment that
   accepts this source, and (if pinned) the account's last 4 characters match;
8. idempotency: an identical payload returns the original receipt.
Raw account numbers are replaced by a salted HMAC key and a ``****1234`` label before
anything is stored. Rejections are audited without storing payload contents.
There is no code path here (or anywhere in TCC) that sends anything to a broker.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from pydantic import BaseModel, ConfigDict, ValidationError

from tcc.accounts.grouping import normalize_underlying
from tcc.accounts.profiles import ProfileFile, ProfileKind
from tcc.bridge.classify import classify, covered_types, importance
from tcc.bridge.schemas import (
    IMPORT_MODELS,
    KIND_SOURCE,
    AccountSnapshotImport,
    BridgeSource,
    BrokerEnvelope,
    EconomicEventsImport,
    Envelope,
    ImportKind,
    OrdersImport,
    PositionsImport,
)
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.repository import Repository
from tcc.gateway.tool_policy import BIGDATA_READ_ALLOWLIST, ROBINHOOD_READ_ALLOWLIST, WRITE_VERB_PATTERN

FUTURE_SKEW = timedelta(minutes=5)
SOURCE_TOOLS: dict[BridgeSource, frozenset[str]] = {
    BridgeSource.ROBINHOOD: ROBINHOOD_READ_ALLOWLIST,
    BridgeSource.BIGDATA: BIGDATA_READ_ALLOWLIST,
}


class BridgeDisabled(RuntimeError):
    pass


class BridgeUnauthorized(PermissionError):
    pass


class BridgeRejected(ValueError):
    def __init__(self, reasons: list[str]) -> None:
        super().__init__("; ".join(reasons))
        self.reasons = reasons


class ImportReceipt(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    import_id: uuid.UUID
    kind: ImportKind
    duplicate: bool
    record_count: int
    profile_id: str
    environment: str
    account_label: str | None
    received_at: datetime
    warnings: list[str]


@dataclass
class BridgeConfig:
    token: str | None
    salt: bytes | None
    max_payload_bytes: int
    max_capture_age: timedelta


OnOrders = Callable[[str], Awaitable[None]]


def _validation_reasons(e: ValidationError) -> list[str]:
    # Never echo input values back (they are untrusted); report location + message only.
    out = []
    for err in e.errors(include_url=False, include_input=False)[:20]:
        loc = ".".join(str(p) for p in err.get("loc", ()))
        out.append(f"{loc or '<root>'}: {err.get('msg', 'invalid')}")
    return out


class BridgeService:
    def __init__(
        self,
        cfg: BridgeConfig,
        profiles: dict[str, ProfileFile],
        repo: BridgeRepository,
        audit_repo: Repository,
        on_orders: OnOrders | None = None,
    ) -> None:
        self._cfg = cfg
        self._profiles = profiles
        self._repo = repo
        self._audit = audit_repo
        self._on_orders = on_orders

    @property
    def enabled(self) -> bool:
        return bool(self._cfg.token) and bool(self._cfg.salt)

    def check_token(self, presented: str | None) -> None:
        if not self.enabled:
            raise BridgeDisabled("bridge disabled: set TCC_BRIDGE_TOKEN and TCC_ACCOUNT_HASH_SALT")
        assert self._cfg.token is not None
        if presented is None or not hmac.compare_digest(presented.encode(), self._cfg.token.encode()):
            raise BridgeUnauthorized("missing or invalid bridge token")

    # ------------------------------------------------------------------ entry point
    async def ingest(self, kind: ImportKind, body: bytes, token: str | None, now: datetime) -> ImportReceipt:
        self.check_token(token)
        raw_sha = hashlib.sha256(body).hexdigest()
        try:
            if len(body) > self._cfg.max_payload_bytes:
                raise BridgeRejected([f"payload exceeds {self._cfg.max_payload_bytes} bytes"])
            try:
                env = IMPORT_MODELS[kind].model_validate_json(body)
            except ValidationError as e:
                raise BridgeRejected(_validation_reasons(e)) from None
            self._check_common(kind, env, now)
            return await self._dispatch(kind, env, now)
        except BridgeRejected as rej:
            await self._audit.audit(
                "bridge",
                "bridge_rejected",
                {
                    "kind": kind.value,
                    "reasons": rej.reasons[:10],
                    "payload_sha256": raw_sha,
                    "bytes": len(body),
                },
            )
            raise

    # ------------------------------------------------------------------ checks
    def _check_common(self, kind: ImportKind, env: Envelope, now: datetime) -> None:
        reasons = []
        if env.source != KIND_SOURCE[kind]:
            reasons.append(f"source {env.source.value} cannot provide {kind.value}")
        allowed = SOURCE_TOOLS[env.source]
        for tool in env.retrieved_with:
            if WRITE_VERB_PATTERN.search(tool):
                reasons.append(f"retrieved_with names a write/execution tool: {tool}")
            elif tool not in allowed:
                reasons.append(f"retrieved_with names a tool that is not read-only allowlisted: {tool}")
        if env.captured_at > now + FUTURE_SKEW:
            reasons.append("captured_at is in the future")
        if now - env.captured_at > self._cfg.max_capture_age:
            reasons.append("captured_at is too old for import")
        as_of = getattr(env, "as_of", None)
        if as_of is not None and as_of > env.captured_at + FUTURE_SKEW:
            reasons.append("as_of is after captured_at")
        if reasons:
            raise BridgeRejected(reasons)

    def _broker_profile(self, env: BrokerEnvelope) -> ProfileFile:
        pf = self._profiles.get(env.profile_id)
        if pf is None:
            raise BridgeRejected([f"unknown profile_id {env.profile_id}"])
        p = pf.profile
        reasons = []
        if p.kind != ProfileKind.BROKER_SNAPSHOT:
            reasons.append(
                f"profile {p.profile_id} is a {p.kind.value} ({p.environment.value}) profile and "
                "cannot receive broker imports"
            )
        if p.environment.value != env.environment:
            reasons.append(
                f"environment {env.environment} does not match profile environment {p.environment.value}"
            )
        if env.source.value not in p.accepts_bridge_sources:
            reasons.append(f"profile {p.profile_id} does not accept source {env.source.value}")
        if p.expected_account_last4 and env.account_number[-4:] != p.expected_account_last4:
            reasons.append("account does not match the account pinned to this profile")
        if reasons:
            raise BridgeRejected(reasons)
        return pf

    def _account_key(self, number: str) -> tuple[str, str]:
        assert self._cfg.salt is not None
        key = hmac.new(self._cfg.salt, number.encode(), hashlib.sha256).hexdigest()
        return key, "****" + number[-4:]

    # ------------------------------------------------------------------ dispatch
    async def _dispatch(self, kind: ImportKind, env: Envelope, now: datetime) -> ImportReceipt:
        account_key = account_label = None
        canonical = env.model_dump(mode="json")
        profile_id, environment = "calendar", "n/a"
        if isinstance(env, BrokerEnvelope):
            pf = self._broker_profile(env)
            account_key, account_label = self._account_key(env.account_number)
            canonical["account_number"] = account_key  # hash, never the raw number
            profile_id, environment = pf.profile.profile_id, pf.profile.environment.value
        digest = hashlib.sha256(
            (kind.value + json.dumps(canonical, sort_keys=True, separators=(",", ":"))).encode()
        ).hexdigest()
        existing = await self._repo.find_import(digest)
        if existing is not None:
            return ImportReceipt(
                import_id=existing["import_id"],
                kind=kind,
                duplicate=True,
                record_count=existing["record_count"],
                profile_id=existing["profile_id"],
                environment=existing["environment"],
                account_label=existing["account_label"],
                received_at=existing["received_at"],
                warnings=list(existing["warnings"]),
            )
        import_id = uuid.uuid4()
        warnings: list[str] = []
        meta: dict[str, Any] = {
            "import_id": import_id,
            "kind": kind.value,
            "schema_version": env.schema_version,
            "source": env.source.value,
            "environment": environment,
            "profile_id": profile_id,
            "captured_at": env.captured_at,
            "received_at": now,
            "payload_sha256": digest,
            "retrieved_with": list(env.retrieved_with),
            "account_key": account_key,
            "account_label": account_label,
        }
        if isinstance(env, BrokerEnvelope):
            pf = self._profiles[env.profile_id]
            if not pf.profile.expected_account_last4:
                warnings.append("profile is not pinned to an account (set expected_account_last4)")

        if isinstance(env, AccountSnapshotImport):
            if env.equity_previous_close is None and env.realized_pnl_today is None:
                warnings.append(
                    "no prior-close equity and no realized P/L: today's P/L is unknown, so live "
                    "risk evaluation will be refused until both inputs are synced"
                )
            count = 1
            meta.update(record_count=count, warnings=warnings)
            await self._repo.store_account_snapshot(
                meta,
                {
                    "import_id": import_id,
                    "profile_id": profile_id,
                    "environment": environment,
                    "source": env.source.value,
                    "account_key": account_key,
                    "account_label": account_label,
                    "as_of": env.as_of,
                    "currency": env.currency,
                    "equity": env.equity,
                    "equity_previous_close": env.equity_previous_close,
                    "realized_pnl_today": env.realized_pnl_today,
                    "realized_pnl_date": env.realized_pnl_date,
                    "cash": env.cash,
                    "buying_power": env.buying_power,
                    "options_buying_power": env.options_buying_power,
                    "received_at": now,
                },
            )
        elif isinstance(env, PositionsImport):
            rows = []
            for i, leg in enumerate(env.legs):
                occ = None
                if leg.instrument_type == "option":
                    assert leg.expiration is not None
                    assert leg.strike is not None
                    assert leg.right is not None
                    assert leg.option_root is not None
                    occ = (
                        f"{leg.option_root}{leg.expiration:%y%m%d}{'C' if leg.right == 'call' else 'P'}"
                        f"{int(leg.strike * 1000):08d}"
                    )
                rows.append(
                    {
                        "import_id": import_id,
                        "leg_index": i,
                        "profile_id": profile_id,
                        "environment": environment,
                        "account_key": account_key,
                        "as_of": env.as_of,
                        "instrument_type": leg.instrument_type,
                        "underlying": normalize_underlying(leg.underlying, leg.option_root),
                        "occ_symbol": occ,
                        "expiration": leg.expiration,
                        "strike": leg.strike,
                        "option_right": leg.right,
                        "side": leg.side,
                        "quantity": leg.quantity,
                        "average_open_price": leg.average_open_price_per_share,
                        "mark_price": leg.mark_price_per_share,
                        "previous_close_price": leg.previous_close_price_per_share,
                        "previous_close_date": leg.previous_close_date,
                        "intraday_quantity": leg.intraday_quantity,
                        "intraday_average_open_price": leg.intraday_average_open_price_per_share,
                        "multiplier": leg.multiplier,
                    }
                )
            if any(leg.mark_price_per_share is None for leg in env.legs):
                warnings.append("some legs have no mark: unrealized P/L for those positions is unknown")
            if any(
                leg.previous_close_price_per_share is None or leg.intraday_quantity is None
                for leg in env.legs
            ):
                warnings.append("some legs lack a prior close or intraday quantity: today's P/L is unknown")
            count = len(rows)
            meta.update(record_count=count, warnings=warnings)
            await self._repo.store_positions(meta, rows)
        elif isinstance(env, OrdersImport):
            rows = [
                {
                    "profile_id": profile_id,
                    "broker_order_ref": o.broker_order_ref,
                    "environment": environment,
                    "account_key": account_key,
                    "last_import_id": import_id,
                    "created_at": o.created_at,
                    "updated_at": o.updated_at,
                    "state": o.state.value,
                    "order_type": o.order_type,
                    "time_in_force": o.time_in_force,
                    "direction": o.direction,
                    "quantity": o.quantity,
                    "processed_quantity": o.processed_quantity,
                    "limit_price": o.limit_price,
                    "average_net_fill_price": o.average_net_fill_price,
                    "filled_at": o.filled_at,
                    "placed_by": o.placed_by,
                    "legs": [leg.model_dump(mode="json") for leg in o.legs],
                    "strategy_hint": o.strategy_hint,
                    "last_seen_at": now,
                }
                for o in env.orders
            ]
            count = len(rows)
            meta.update(record_count=count, warnings=warnings)
            changed = await self._repo.store_orders(meta, rows)
            if changed and self._on_orders is not None:
                await self._on_orders(profile_id)
        elif isinstance(env, EconomicEventsImport):
            events = []
            for e in env.events:
                et = classify(e)
                events.append(
                    {
                        "event_type": et.value,
                        "name": e.name,
                        "scheduled_at": e.scheduled_at,
                        "importance": importance(e).value,
                        "source": "bigdata",
                        "country": e.country,
                        "category": e.category,
                        "consensus": e.consensus,
                        "prior": e.prior,
                        "actual": e.actual,
                        "revised": e.revised,
                        "unit": e.unit,
                        "import_id": import_id,
                        "received_at": now,
                    }
                )
            covered = covered_types(env.query)
            if not covered:
                warnings.append("query filters mean no event type can be considered covered")
            coverage = [
                {
                    "source": "bigdata",
                    "event_type": t.value,
                    "covered_from": env.query.start_date,
                    "covered_through": env.query.end_date,
                    "refreshed_at": env.captured_at,
                    "import_id": import_id,
                }
                for t in sorted(covered)
            ]
            count = len(events)
            meta.update(record_count=count, warnings=warnings)
            await self._repo.store_events(meta, events, coverage)
        else:  # pragma: no cover - exhaustive over IMPORT_MODELS
            raise BridgeRejected([f"unsupported kind {kind.value}"])

        await self._audit.audit(
            "bridge",
            "bridge_import",
            {
                "import_id": str(import_id),
                "kind": kind.value,
                "source": env.source.value,
                "profile_id": profile_id,
                "environment": environment,
                "records": count,
                "warnings": warnings,
            },
        )
        return ImportReceipt(
            import_id=import_id,
            kind=kind,
            duplicate=False,
            record_count=count,
            profile_id=profile_id,
            environment=environment,
            account_label=account_label,
            received_at=now,
            warnings=warnings,
        )

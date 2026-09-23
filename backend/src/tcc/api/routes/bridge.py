"""Inbound, data-only bridge endpoints.

Only four import operations exist. Each accepts a typed snapshot and stores it; none can
send anything to a broker. Requests must carry ``X-TCC-Bridge-Token`` and are bound to
localhost like the rest of the API.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Header, HTTPException, Request

from tcc.api.deps import Ctx
from tcc.bridge.schemas import SCHEMA_VERSION, ImportKind
from tcc.bridge.service import BridgeDisabled, BridgeRejected, BridgeUnauthorized, ImportReceipt

router = APIRouter(prefix="/api/bridge/v1", tags=["bridge"])


async def _ingest(ctx: Ctx, request: Request, kind: ImportKind, token: str | None) -> ImportReceipt:
    declared = request.headers.get("content-length")
    limit = ctx.settings.bridge_max_payload_bytes
    if declared is not None and declared.isdigit() and int(declared) > limit:
        raise HTTPException(413, f"payload exceeds {limit} bytes")
    body = await request.body()
    try:
        return await ctx.bridge.ingest(kind, body, token, datetime.now(UTC))
    except BridgeDisabled as e:
        raise HTTPException(503, str(e)) from None
    except BridgeUnauthorized as e:
        raise HTTPException(401, str(e)) from None
    except BridgeRejected as e:
        raise HTTPException(422, {"rejected": True, "reasons": e.reasons}) from None


Token = Annotated[str | None, Header(alias="X-TCC-Bridge-Token")]


@router.post("/import_account_snapshot")
async def import_account_snapshot(ctx: Ctx, request: Request, token: Token = None) -> ImportReceipt:
    return await _ingest(ctx, request, ImportKind.ACCOUNT_SNAPSHOT, token)


@router.post("/import_positions")
async def import_positions(ctx: Ctx, request: Request, token: Token = None) -> ImportReceipt:
    return await _ingest(ctx, request, ImportKind.POSITIONS, token)


@router.post("/import_orders")
async def import_orders(ctx: Ctx, request: Request, token: Token = None) -> ImportReceipt:
    return await _ingest(ctx, request, ImportKind.ORDERS, token)


@router.post("/import_economic_events")
async def import_economic_events(ctx: Ctx, request: Request, token: Token = None) -> ImportReceipt:
    return await _ingest(ctx, request, ImportKind.ECONOMIC_EVENTS, token)


@router.get("/status")
async def status(ctx: Ctx) -> dict[str, Any]:
    recent = await ctx.bridge_repo.recent_imports(15)
    return {
        "enabled": ctx.bridge.enabled,
        "schema_version": SCHEMA_VERSION,
        "direction": "inbound data only; no operation sends anything to a broker",
        "operations": [f"import_{k.value}" for k in ImportKind],
        "counts": await ctx.bridge_repo.import_counts(),
        "recent": [
            {
                k: r[k]
                for k in (
                    "import_id",
                    "kind",
                    "source",
                    "profile_id",
                    "environment",
                    "captured_at",
                    "received_at",
                    "record_count",
                    "account_label",
                    "warnings",
                )
            }
            for r in recent
        ],
    }

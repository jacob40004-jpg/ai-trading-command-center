"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from tcc import __version__
from tcc.api.routes import (
    accounts,
    agents,
    bridge,
    broker,
    journal,
    macro,
    market,
    options,
    risk,
    stream,
    system,
)
from tcc.app.container import build_context
from tcc.config import Settings, get_settings


def create_app(settings: Settings | None = None, *, start_ingestion: bool = True) -> FastAPI:
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        ctx = await build_context(settings, start_ingestion=start_ingestion)
        app.state.ctx = ctx
        try:
            yield
        finally:
            await ctx.close()

    app = FastAPI(
        title="AI Trading Command Center",
        version=__version__,
        description="Read-only market intelligence and deterministic risk evaluation. No trade execution.",
        lifespan=lifespan,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_methods=["GET", "POST"],
        allow_headers=["Content-Type"],  # the bridge token header is not CORS-allowed: browsers cannot import
    )
    for r in (
        system.router,
        accounts.router,
        market.router,
        options.router,
        macro.router,
        risk.router,
        journal.router,
        broker.router,
        bridge.router,
        agents.router,
        stream.router,
    ):
        app.include_router(r)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    return app

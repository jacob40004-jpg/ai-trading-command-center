from __future__ import annotations

import asyncio
import contextlib

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.encoders import jsonable_encoder

from tcc.app.container import AppContext

router = APIRouter(tags=["stream"])


@router.websocket("/ws/stream")
async def stream(ws: WebSocket) -> None:
    ctx: AppContext = ws.app.state.ctx
    await ws.accept()
    q = ctx.hub.subscribe()
    try:
        await ws.send_json(
            {
                "type": "hello",
                "ingestion": jsonable_encoder([js.as_dict() for js in ctx.ingestion.status.values()]),
            }
        )
        while True:
            try:
                msg = await asyncio.wait_for(q.get(), timeout=25)
            except TimeoutError:
                msg = {"type": "ping"}
            await ws.send_json(jsonable_encoder(msg))
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        ctx.hub.unsubscribe(q)
        with contextlib.suppress(RuntimeError):
            await ws.close()

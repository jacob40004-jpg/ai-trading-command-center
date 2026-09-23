from __future__ import annotations

from typing import Annotated, cast

from fastapi import Depends, Request

from tcc.app.container import AppContext


def get_ctx(request: Request) -> AppContext:
    return cast(AppContext, request.app.state.ctx)


Ctx = Annotated[AppContext, Depends(get_ctx)]

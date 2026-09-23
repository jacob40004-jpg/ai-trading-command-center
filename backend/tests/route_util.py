"""Flatten every route of a FastAPI app, including nested (included) routers."""

from __future__ import annotations

from typing import Any


def all_routes(app: Any) -> list[tuple[str, frozenset[str]]]:
    """(path, methods) for every route; websocket routes have an empty method set."""
    out: list[tuple[str, frozenset[str]]] = []

    def walk(routes: list[Any], prefix: str) -> None:
        for r in routes:
            inner = getattr(r, "original_router", None)
            if inner is not None:  # FastAPI >= 0.13x wraps included routers
                ctx = getattr(r, "include_context", None)
                walk(inner.routes, prefix + (getattr(ctx, "prefix", "") or ""))
                continue
            sub = getattr(r, "routes", None)
            path = getattr(r, "path", None)
            if path is None and sub is not None:
                walk(sub, prefix)
                continue
            if path is not None:
                out.append((prefix + path, frozenset(getattr(r, "methods", None) or ())))

    walk(app.routes, "")
    return out

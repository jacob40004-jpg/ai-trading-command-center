"""Command line: ``tcc serve | migrate | check``."""

from __future__ import annotations

import argparse
import ipaddress
import subprocess
import sys
from pathlib import Path

from tcc.config import get_settings
from tcc.risk.policy import load_policy

BACKEND_DIR = Path(__file__).resolve().parents[2]


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="tcc")
    sub = parser.add_subparsers(dest="cmd", required=True)
    serve = sub.add_parser("serve", help="run the API server")
    serve.add_argument("--reload", action="store_true")
    serve.add_argument(
        "--allow-non-loopback",
        action="store_true",
        help="required to bind a non-localhost address (there is no authentication yet)",
    )
    sub.add_parser("migrate", help="apply database migrations")
    sub.add_parser("check", help="validate configuration and risk policy")
    args = parser.parse_args(argv)
    settings = get_settings()

    if args.cmd == "check":
        policy = load_policy(settings.config_path(settings.risk_policy_file))
        print(f"risk policy {policy.policy_id} v{policy.version} OK, fingerprint {policy.fingerprint[:16]}…")
        print(f"bind {settings.host}:{settings.port} (loopback={_is_loopback(settings.host)})")
        return 0
    if args.cmd == "migrate":
        return subprocess.call(["alembic", "upgrade", "head"], cwd=BACKEND_DIR)  # noqa: S607

    if not _is_loopback(settings.host) and not args.allow_non_loopback:
        print(
            f"refusing to bind {settings.host}: the API has no authentication yet. "
            "Use 127.0.0.1, or pass --allow-non-loopback if you understand the risk.",
            file=sys.stderr,
        )
        return 2
    import uvicorn

    uvicorn.run(
        "tcc.api.app:create_app",
        factory=True,
        host=settings.host,
        port=settings.port,
        reload=args.reload,
        proxy_headers=False,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Sanitize captured Robinhood connector output before it becomes a test fixture.

Usage: uv run python scripts/sanitize_robinhood_capture.py <raw.json> <fixture.json>

* removes the connector's ``guide`` text (tool instructions, not data);
* replaces every account number (``account_number``/``rhs_account_number``/``rhc_account_number``)
  with ``000000000`` and drops ``nickname``;
* replaces broker UUIDs (order, leg, execution, instrument, chain ids) with deterministic
  uuid5 pseudonyms, consistent across files so cross-references still resolve.
Market data (strikes, prices, quantities, timestamps) is kept verbatim: it is the point of the
fixture. Review the output before committing it.
"""

from __future__ import annotations

import json
import re
import sys
import uuid
from typing import Any

_NS = uuid.UUID("5b1f1d2e-7c0a-4e55-9d4e-3a2c9e7b1f00")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_ACCOUNT_KEYS = {"account_number", "rhs_account_number", "rhc_account_number"}
_DROP_KEYS = {"guide", "nickname"}


def _clean(v: Any) -> Any:
    if isinstance(v, dict):
        out = {}
        for k, x in v.items():
            if k in _DROP_KEYS:
                continue
            out[k] = "000000000" if k in _ACCOUNT_KEYS and x else _clean(x)
        return out
    if isinstance(v, list):
        return [_clean(x) for x in v]
    if isinstance(v, str) and _UUID.match(v):
        return str(uuid.uuid5(_NS, v))
    return v


def main() -> None:
    src, dst = sys.argv[1], sys.argv[2]
    with open(src) as f:
        data = json.load(f)
    with open(dst, "w") as f:
        json.dump(_clean(data), f, indent=1, sort_keys=False)
        f.write("\n")


if __name__ == "__main__":
    main()

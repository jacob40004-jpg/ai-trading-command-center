"""Data minimization before anything leaves the backend (LLM prompts, logs, exports).

* Keys that identify the person or account are masked (last 4 kept) or dropped.
* Free-text values that look like account numbers are masked.
* Callers should additionally pass only the fields an analysis needs.
"""

from __future__ import annotations

import re
from typing import Any

MASK_KEYS = frozenset({"account_number", "account", "account_id", "rhs_account_number", "brokerage_account"})
DROP_KEYS = frozenset(
    {
        "ssn",
        "tax_id",
        "taxpayer_id",
        "email",
        "phone",
        "phone_number",
        "address",
        "street",
        "zip",
        "zipcode",
        "postal_code",
        "date_of_birth",
        "dob",
        "first_name",
        "last_name",
        "full_name",
        "user_id",
        "user",
        "username",
        "bank_account",
        "routing_number",
        "ach_relationship",
    }
)
_ACCOUNT_LIKE = re.compile(r"\b(?=[A-Z0-9]*\d)[A-Z0-9]{8,12}\b")
_URL_ACCOUNT = re.compile(r"(/accounts/)([^/\s]+)")


def mask_value(value: str) -> str:
    v = str(value)
    return "****" + v[-4:] if len(v) > 4 else "****"


def _mask_text(s: str) -> str:
    s = _URL_ACCOUNT.sub(lambda m: m.group(1) + mask_value(m.group(2)), s)
    return _ACCOUNT_LIKE.sub(lambda m: mask_value(m.group(0)), s)


def minimize(obj: Any, *, mask_free_text: bool = False) -> Any:
    """Return a copy of ``obj`` with identifying fields masked or removed."""
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            key = str(k).lower()
            if key in DROP_KEYS:
                continue
            if key in MASK_KEYS and isinstance(v, str | int):
                out[k] = mask_value(str(v))
            else:
                out[k] = minimize(v, mask_free_text=mask_free_text)
        return out
    if isinstance(obj, list):
        return [minimize(v, mask_free_text=mask_free_text) for v in obj]
    if isinstance(obj, str):
        s = _URL_ACCOUNT.sub(lambda m: m.group(1) + mask_value(m.group(2)), obj)
        return _mask_text(s) if mask_free_text else s
    return obj

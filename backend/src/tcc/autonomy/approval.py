"""Signed, time-limited risk approvals (for stages D/E; not wired to anything yet).

An executor must never trust a caller's claim that a trade was approved. It trusts only
an ``SignedApproval`` whose HMAC was produced with a key that the risk service holds and
the AI layer never sees, bound to:

* the exact decision, input fingerprint and policy fingerprint;
* the exact structure (legs, limit price) via a canonical hash;
* a maximum quantity no larger than the engine's sizing guidance;
* the account profile/environment the decision was made against;
* a short expiry, and a nonce (single use is enforced by the executor's ledger).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from datetime import datetime, timedelta
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from tcc.domain.strategies import StrategyStructure
from tcc.risk.models import AccountEnvironment, RiskDecision, TradeProposal, Verdict

MAX_APPROVAL_TTL = timedelta(minutes=5)
_MIN_KEY_BYTES = 32


class ApprovalError(ValueError):
    """Raised when an approval cannot be issued or does not verify."""


def structure_hash(structure: StrategyStructure) -> str:
    blob = json.dumps(structure.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode()).hexdigest()


class ApprovalClaims(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    decision_id: UUID
    proposal_id: UUID
    input_fingerprint: str
    policy_id: str
    policy_version: int
    policy_fingerprint: str
    engine_version: str
    structure_sha256: str
    max_quantity: int = Field(ge=1)
    account_profile_id: str
    account_environment: AccountEnvironment
    issued_at: AwareDatetime
    expires_at: AwareDatetime
    nonce: str


class SignedApproval(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    claims: ApprovalClaims
    signature: str


def _sign(claims: ApprovalClaims, key: bytes) -> str:
    blob = json.dumps(claims.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return hmac.new(key, blob.encode(), hashlib.sha256).hexdigest()


def _check_key(key: bytes) -> None:
    if len(key) < _MIN_KEY_BYTES:
        raise ApprovalError("approval signing key too short")


def issue_approval(
    proposal: TradeProposal, decision: RiskDecision, key: bytes, now: datetime, ttl: timedelta
) -> SignedApproval:
    """Only an APPROVED decision for this exact proposal can be turned into an approval."""
    _check_key(key)
    if decision.verdict != Verdict.APPROVED:
        raise ApprovalError("rejected decisions cannot be signed")
    if decision.proposal_id != proposal.proposal_id:
        raise ApprovalError("decision does not belong to this proposal")
    if ttl <= timedelta(0) or ttl > MAX_APPROVAL_TTL:
        raise ApprovalError(f"approval ttl must be within (0, {MAX_APPROVAL_TTL}]")
    max_units = decision.sizing.max_units_allowed if decision.sizing else 0
    qty = proposal.structure.quantity
    if qty > max_units:
        raise ApprovalError(f"quantity {qty} exceeds engine sizing guidance {max_units}")
    claims = ApprovalClaims(
        decision_id=decision.decision_id,
        proposal_id=proposal.proposal_id,
        input_fingerprint=decision.input_fingerprint,
        policy_id=decision.policy_id,
        policy_version=decision.policy_version,
        policy_fingerprint=decision.policy_fingerprint,
        engine_version=decision.engine_version,
        structure_sha256=structure_hash(proposal.structure),
        max_quantity=qty,
        account_profile_id=decision.account_profile_id,
        account_environment=decision.account_environment,
        issued_at=now,
        expires_at=now + ttl,
        nonce=secrets.token_hex(16),
    )
    return SignedApproval(claims=claims, signature=_sign(claims, key))


def verify_approval(
    approval: SignedApproval,
    key: bytes,
    *,
    now: datetime,
    structure: StrategyStructure,
    account_profile_id: str,
    account_environment: AccountEnvironment,
) -> ApprovalClaims:
    """Executor-side verification. Raises ApprovalError on any mismatch."""
    _check_key(key)
    expected = _sign(approval.claims, key)
    if not hmac.compare_digest(expected, approval.signature):
        raise ApprovalError("signature invalid")
    c = approval.claims
    if not (c.issued_at <= now < c.expires_at):
        raise ApprovalError("approval expired or not yet valid")
    if c.structure_sha256 != structure_hash(structure):
        raise ApprovalError("structure differs from the approved structure")
    if structure.quantity > c.max_quantity:
        raise ApprovalError("quantity exceeds approved maximum")
    if c.account_profile_id != account_profile_id or c.account_environment != account_environment:
        raise ApprovalError("approval was issued for a different account/environment")
    if account_environment == AccountEnvironment.DEVELOPMENT:
        raise ApprovalError("development-profile approvals can never be executed")
    return c

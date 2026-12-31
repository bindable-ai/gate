# bindable-gate/src/bindable_gate/core/derivation.py
"""The released/blocked rule, the one place this package states it.

    released  iff  verdict == "passed"
    blocked   for every other verdict, and for any Review that cannot be read

The comparison is exact: ``"Passed"``, ``" passed"`` and ``True`` all block.
The rule and its words are the Gate's own and need no other package. Every
form of the Gate takes them from here, so there is no second copy to drift;
tests/core/test_derivation.py holds the answers fixed.

On top of the rule sits one precondition this Gate adds, and it is a
precondition for RELEASE only:

    releasing also requires a Receipt carrying a receipt_id.

The Receipt is persisted before release, so a passed verdict the
Gate cannot tie to a Receipt is a malformed Review — it must fail closed
rather than release blind. Blocking needs no Receipt: a pre-review denial,
a duplicate, or a ledger write failure legitimately arrives without one.

Presence is all that is checked. Verifying the Receipt's signature is the
engine's job and the offline verifier's.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

__all__ = ["BLOCKED", "PASSED", "RELEASED", "decision_from", "receipt_id_of", "release_permitted"]

#: The two enforcement outcomes, as the wire spells them.
RELEASED = "released"
BLOCKED = "blocked"

#: The one verdict that releases an action.
PASSED = "passed"


def decision_from(receipt: Mapping[str, Any] | None) -> str:
    """``"released"`` when ``receipt``'s verdict is exactly ``"passed"``, and
    ``"blocked"`` for everything else, unreadable values included. Never raises.

    It reads the verdict and nothing more: it does not say the Receipt is
    authentic.
    """
    try:
        passed = isinstance(receipt, Mapping) and receipt.get("verdict") == PASSED
    except Exception:  # noqa: BLE001 - a Receipt that cannot be read blocks
        return BLOCKED
    return RELEASED if passed else BLOCKED


def receipt_id_of(review: Mapping[str, Any] | None) -> str | None:
    """The Receipt id a Review carries, or None when it carries none."""
    if not isinstance(review, Mapping):
        return None
    receipt = review.get("receipt")
    if not isinstance(receipt, Mapping):
        return None
    receipt_id = receipt.get("receipt_id")
    return receipt_id if isinstance(receipt_id, str) and receipt_id else None


def release_permitted(review: Mapping[str, Any] | None) -> bool:
    """True only when the verdict releases AND a Receipt anchors it.

    Anything else is False — which means blocked when the verdict is a real
    non-passing verdict, and fail-closed when the Review is malformed. The
    caller distinguishes those two; this answers only "may the action run?"
    """
    return decision_from(review) == RELEASED and receipt_id_of(review) is not None

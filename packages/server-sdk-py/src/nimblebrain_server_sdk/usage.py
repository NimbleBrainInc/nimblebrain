"""Reporting what a tool call used, on the call's own result.

A host asks a server for a usage report by sending ``_meta["ai.nimblebrain/usage"] = {}`` on a
``tools/call``. A server answers with a report on the result's ``_meta`` under the same key: one
entry per meter the call used (``search.request``, ``email.validation``, ``model.input``), each a
non-negative decimal quantity of a unit from a closed list, and what the provider said it cost
(``cost``, ``{amount, unit}``) when the provider said so. The host attributes it to the person, workspace, run and client, which
the server never learns. Its shape is the published schema
``https://schemas.nimblebrain.ai/usage/v1/usage.schema.json``; the decision is ADR-0084 in the
NimbleBrain repository.

Provider code calls :func:`record_usage` where the spend happens. :func:`add_usage` installs the
middleware that collects a call's entries and puts the report on its result, only when the
request asked. :func:`record_usage` is a no-op outside a call that middleware is handling, so
provider code calls it unconditionally.
"""

from __future__ import annotations

import logging
import math
import re
from collections.abc import Mapping
from contextvars import ContextVar
from dataclasses import dataclass
from decimal import MAX_EMAX, MAX_PREC, MIN_EMIN, Context, Decimal, InvalidOperation
from typing import Any, Literal

import mcp.types as mt
from fastmcp import FastMCP
from fastmcp.server.middleware import CallNext, Middleware, MiddlewareContext
from fastmcp.tools import InputRequiredToolResult, ToolResult

__all__ = [
    "USAGE_META_KEY",
    "USAGE_UNITS",
    "UsageMiddleware",
    "UsageStatus",
    "UsageUnit",
    "add_usage",
    "record_usage",
]

logger = logging.getLogger("nimblebrain_server_sdk.usage")

#: The ``_meta`` key a host asks for a report under, and a server answers it under.
USAGE_META_KEY = "ai.nimblebrain/usage"

UsageUnit = Literal["request", "result", "page", "token", "check", "second", "byte"]
UsageStatus = Literal["final", "estimated"]

#: What one of a quantity is. The schema holds the same closed list.
USAGE_UNITS: frozenset[str] = frozenset(
    {"request", "result", "page", "token", "check", "second", "byte"}
)

_MAX_ITEMS = 16
_MAX_DECIMAL_CHARS = 32
_METER = re.compile(r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*")
_CURRENCY = re.compile(r"[A-Z]{3}")
# Exact arithmetic whatever the ambient context: figures are bounded before they reach it.
_EXACT = Context(prec=MAX_PREC, Emax=MAX_EMAX, Emin=MIN_EMIN)


@dataclass(frozen=True, slots=True)
class _Entry:
    meter: str
    quantity: Decimal
    unit: str
    status: str
    cost: Decimal | None
    currency: str | None


# The entries of the call the middleware is handling; None outside one.
_current: ContextVar[list[_Entry] | None] = ContextVar("nimblebrain_usage", default=None)


def _decimal(value: object) -> Decimal | None:
    """A finite, non-negative ``Decimal`` from a number or numeric string, else ``None``.

    ``None`` too when the figure, written out, is longer than the schema allows, so no figure
    that could not be reported reaches the arithmetic.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, int):
        number = Decimal(value)
    elif isinstance(value, float):
        number = Decimal(str(value))
    elif isinstance(value, Decimal):
        number = value
    elif isinstance(value, str):
        try:
            number = Decimal(value.strip())
        except InvalidOperation:
            return None
    else:
        return None
    if not number.is_finite() or number < 0:
        return None
    if not number:
        return Decimal(0)
    if not -_MAX_DECIMAL_CHARS < number.adjusted() < _MAX_DECIMAL_CHARS:
        return None
    return number if _wire(number) is not None else None


def _wire(number: Decimal) -> str | None:
    """The schema's decimal string for ``number``, or ``None`` when it does not fit."""
    text = format(number, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text if len(text) <= _MAX_DECIMAL_CHARS else None


def record_usage(
    meter: str,
    quantity: int | float | Decimal | str,
    unit: UsageUnit,
    *,
    status: UsageStatus = "final",
    cost: int | float | Decimal | str | None = None,
    currency: str | None = None,
) -> None:
    """Record that the current tool call used ``quantity`` ``unit`` of ``meter``.

    ``meter`` is a dotted lowercase name for what was used (``search.request``,
    ``page.render``, ``model.input``), never an upstream vendor's name, product or unit, so
    swapping the provider keeps its meters. ``unit`` is one of :data:`USAGE_UNITS`. ``status``
    is ``"final"`` when the figure is what the provider said the call used, ``"estimated"``
    when the server counted it itself. ``cost`` and ``currency`` (ISO 4217) go together, and
    only when the provider returned what the entry cost; never derive them from a rate. On the
    wire they are the entry's ``cost: {amount, unit}``.

    Entries of one meter, unit, status and currency are summed into one report entry. A
    meter, unit, status or currency outside the rules is a programming error and raises
    ``ValueError``. A quantity or cost that is not a finite, non-negative number, or is longer
    than the schema's 32 characters written out (a provider figure gone wrong), is logged and
    the entry dropped, so a bad figure never fails the call. Sums are exact.
    Outside a call that :func:`add_usage` is handling, nothing is recorded.
    """
    if not isinstance(meter, str) or len(meter) > 64 or _METER.fullmatch(meter) is None:
        raise ValueError(f"record_usage: meter {meter!r} is not a dotted lowercase name")
    if unit not in USAGE_UNITS:
        raise ValueError(f"record_usage: unit {unit!r} is not one of {sorted(USAGE_UNITS)}")
    if status not in ("final", "estimated"):
        raise ValueError(f"record_usage: status {status!r} is not 'final' or 'estimated'")
    if (cost is None) != (currency is None):
        raise ValueError("record_usage: cost and currency go together")
    if currency is not None and _CURRENCY.fullmatch(currency) is None:
        raise ValueError(f"record_usage: currency {currency!r} is not an ISO 4217 code")
    entries = _current.get()
    if entries is None:
        return
    number = _decimal(quantity)
    price = _decimal(cost) if cost is not None else None
    if number is None or (cost is not None and price is None):
        logger.warning("usage_entry_dropped", extra={"meter": meter, "reason": "bad_number"})
        return
    entries.append(_Entry(meter, number, unit, status, price, currency))


@dataclass(slots=True)
class _Total:
    quantity: Decimal
    cost: Decimal | None


def _report(entries: list[_Entry]) -> dict[str, Any] | None:
    """The report for a call's entries, or ``None`` when it has none.

    Entries of one meter, unit, status and currency are summed; an entry with a cost and one
    without are kept apart, so a summed cost always covers the whole quantity beside it.
    A report holds at most 16 entries; past that the rest are logged and left out.
    """
    totals: dict[tuple[str, str, str, str | None, bool], _Total] = {}
    for entry in entries:
        priced = entry.cost is not None
        key = (entry.meter, entry.unit, entry.status, entry.currency, priced)
        total = totals.setdefault(key, _Total(Decimal(0), Decimal(0) if priced else None))
        total.quantity = _EXACT.add(total.quantity, entry.quantity)
        if total.cost is not None and entry.cost is not None:
            total.cost = _EXACT.add(total.cost, entry.cost)
    items: list[dict[str, Any]] = []
    for (meter, unit, status, currency, _), total in totals.items():
        quantity = _wire(total.quantity)
        cost = _wire(total.cost) if total.cost is not None else None
        if quantity is None or (total.cost is not None and cost is None):
            logger.warning("usage_entry_dropped", extra={"meter": meter, "reason": "too_long"})
            continue
        item: dict[str, Any] = {
            "meter": meter,
            "quantity": quantity,
            "unit": unit,
            "status": status,
        }
        if cost is not None:
            item["cost"] = {"amount": cost, "unit": currency}
        items.append(item)
    if len(items) > _MAX_ITEMS:
        logger.warning("usage_items_dropped", extra={"dropped": len(items) - _MAX_ITEMS})
        items = items[:_MAX_ITEMS]
    return {"items": items} if items else None


def _asked(context: MiddlewareContext[Any]) -> bool:
    """Whether the request in progress asked for a usage report."""
    fastmcp_context = context.fastmcp_context
    request_context = fastmcp_context.request_context if fastmcp_context else None
    meta = request_context.meta if request_context is not None else None
    return isinstance(meta, Mapping) and isinstance(meta.get(USAGE_META_KEY), Mapping)


class UsageMiddleware(Middleware):
    """Collects a tool call's recorded usage and puts the report on its result, when asked."""

    async def on_call_tool(
        self,
        context: MiddlewareContext[mt.CallToolRequestParams],
        call_next: CallNext[mt.CallToolRequestParams, ToolResult],
    ) -> ToolResult:
        if not _asked(context):
            return await call_next(context)
        entries: list[_Entry] = []
        token = _current.set(entries)
        try:
            result = await call_next(context)
        finally:
            _current.reset(token)
        # A task handle or a request for input is not the call's result: what it used is
        # reported on the result it completes with.
        if isinstance(result, InputRequiredToolResult) or not isinstance(result, ToolResult):
            return result
        report = _report(entries)
        if report is None:
            return result
        return ToolResult(
            content=result.content,
            structured_content=result.structured_content,
            meta={**(result.meta or {}), USAGE_META_KEY: report},
            is_error=result.is_error,
        )


def add_usage(mcp: FastMCP) -> None:
    """Make ``mcp`` report what each tool call used, to a host that asks.

    Call it once, when the server is built, in any order with the other ``add_*`` helpers. After it, :func:`record_usage` inside a tool (or
    in provider code the tool calls) adds to the call's report, and the report rides the
    result's ``_meta["ai.nimblebrain/usage"]`` when the request carried that key. A request
    that did not ask gets no report: a client that did not ask may show ``_meta`` to a model.
    A call that records nothing gets no report, which a host reads as unknown, not zero.

    Inline calls are covered. A task-augmented call reports on the result it completes with,
    which this middleware does not see; record that report where the task's result is built.
    """
    # Outermost, so it sees the result every other middleware settles on, an error the error
    # contract turned into a tool error included.
    mcp.middleware.insert(0, UsageMiddleware())

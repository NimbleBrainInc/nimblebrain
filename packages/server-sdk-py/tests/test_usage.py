"""Usage reports, held to the published schema.

The fixtures are the TypeScript SDK's (``test/unit/plugins/server-sdk-usage.test.ts``): each
carries the schema's verdict, the schema in the repository confirms it, and every report either
SDK writes is one the schema accepts.
"""

from __future__ import annotations

import json
import logging
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from fastmcp import Client, FastMCP
from jsonschema import Draft202012Validator

from nimblebrain_server_sdk import (
    USAGE_META_KEY,
    USAGE_UNITS,
    add_error_contract,
    add_usage,
    record_usage,
)
from nimblebrain_server_sdk.errors import ErrorCode, ServiceError
from nimblebrain_server_sdk.testing import Mode

SCHEMA_PATH = Path(__file__).resolve().parents[3] / "schemas/usage/v1/usage.schema.json"
SCHEMA = json.loads(SCHEMA_PATH.read_text())
VALIDATOR = Draft202012Validator(SCHEMA)

ITEM = {"meter": "search.request", "quantity": "1", "unit": "request", "status": "final"}

#: (value at ``result._meta["ai.nimblebrain/usage"]``, whether the schema accepts it)
FIXTURES: list[tuple[Any, bool]] = [
    ({"items": [ITEM]}, True),
    (
        {
            "items": [
                {**ITEM, "cost": {"amount": "0.005", "unit": "USD"}},
                {"meter": "page.render", "quantity": "3", "unit": "page", "status": "estimated"},
                {"meter": "model.input", "quantity": "4210", "unit": "token", "status": "final"},
            ]
        },
        True,
    ),
    ({"items": [{**ITEM, "quantity": "0"}]}, True),
    ({"items": [{**ITEM, "quantity": "12.50"}]}, True),
    ({"items": [ITEM], "unknownField": True}, True),
    ({"items": [{**ITEM, "note": "ignored"}]}, True),
    ({"items": []}, False),
    ({"items": [ITEM] * 17}, False),
    ({}, False),
    ({"items": [{**ITEM, "quantity": "-1"}]}, False),
    ({"items": [{**ITEM, "quantity": "1e3"}]}, False),
    ({"items": [{**ITEM, "quantity": ".5"}]}, False),
    ({"items": [{**ITEM, "quantity": "01"}]}, False),
    ({"items": [{**ITEM, "quantity": 1}]}, False),
    ({"items": [{**ITEM, "unit": "credit"}]}, False),
    ({"items": [{**ITEM, "status": "pending"}]}, False),
    ({"items": [{**ITEM, "meter": "Search.Request"}]}, False),
    ({"items": [{**ITEM, "meter": "search..request"}]}, False),
    ({"items": [{**ITEM, "meter": "1search"}]}, False),
    ({"items": [{**ITEM, "cost": {"amount": "0.01"}}]}, False),
    ({"items": [{**ITEM, "cost": {"amount": "0.01", "unit": "usd"}}]}, False),
    ({"items": [{**ITEM, "cost": {"amount": "-0.01", "unit": "USD"}}]}, False),
    ({"items": [{**ITEM, "cost": {"amount": 0.01, "unit": "USD"}}]}, False),
    ({"items": [{k: v for k, v in ITEM.items() if k != "status"}]}, False),
    (None, False),
    ([ITEM], False),
]

ASK = {USAGE_META_KEY: {}}


@pytest.mark.parametrize(("value", "accepted"), FIXTURES)
def test_the_schema_gives_each_fixture_its_verdict(value: Any, accepted: bool) -> None:
    assert VALIDATOR.is_valid(value) is accepted


def test_the_schema_is_published_under_usage_v1() -> None:
    assert SCHEMA["$id"] == "https://schemas.nimblebrain.ai/usage/v1/usage.schema.json"


def test_the_units_are_the_schema_s() -> None:
    units = SCHEMA["$defs"]["item"]["properties"]["unit"]["enum"]
    assert set(units) == USAGE_UNITS


def build() -> FastMCP:
    mcp = FastMCP("usage")
    add_error_contract(mcp)
    add_usage(mcp)

    @mcp.tool()
    async def search(pages: int = 0) -> str:
        record_usage("search.request", 1, "request", cost="0.005", currency="USD")
        record_usage("search.request", 1, "request", cost=Decimal("0.0025"), currency="USD")
        for _ in range(pages):
            record_usage("page.render", 1, "page", status="estimated")
        return "ok"

    @mcp.tool()
    async def nothing() -> str:
        return "ok"

    @mcp.tool()
    async def failing() -> str:
        record_usage("email.validation", 1, "check")
        raise ServiceError(ErrorCode.UPSTREAM_UNAVAILABLE, "The provider failed.")

    @mcp.tool()
    async def bad_figure() -> str:
        record_usage("search.request", 1, "request")
        record_usage("search.result", float("nan"), "result")
        record_usage("search.result", -2, "result")
        return "ok"

    return mcp


def report_of(result: Any) -> Any:
    return (result.meta or {}).get(USAGE_META_KEY)


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_a_call_that_asks_gets_its_report(mode: Mode) -> None:
    async with Client(build(), mode=mode) as client:
        result = await client.call_tool("search", {"pages": 3}, meta=ASK)
    report = report_of(result)
    assert VALIDATOR.is_valid(report)
    assert report == {
        "items": [
            {
                "meter": "search.request",
                "quantity": "2",
                "unit": "request",
                "status": "final",
                "cost": {"amount": "0.0075", "unit": "USD"},
            },
            {"meter": "page.render", "quantity": "3", "unit": "page", "status": "estimated"},
        ]
    }


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_a_call_that_does_not_ask_gets_none(mode: Mode) -> None:
    async with Client(build(), mode=mode) as client:
        result = await client.call_tool("search", {"pages": 1})
    assert report_of(result) is None


async def test_a_call_that_records_nothing_gets_no_report() -> None:
    async with Client(build()) as client:
        result = await client.call_tool("nothing", {}, meta=ASK)
    assert report_of(result) is None


async def test_an_error_result_carries_what_the_call_used() -> None:
    async with Client(build()) as client:
        result = await client.call_tool("failing", {}, meta=ASK, raise_on_error=False)
    assert result.is_error
    assert report_of(result) == {
        "items": [
            {"meter": "email.validation", "quantity": "1", "unit": "check", "status": "final"}
        ]
    }


async def test_a_bad_provider_figure_is_dropped_not_raised(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with caplog.at_level(logging.WARNING, logger="nimblebrain_server_sdk.usage"):
        async with Client(build()) as client:
            result = await client.call_tool("bad_figure", {}, meta=ASK)
    assert not result.is_error
    assert report_of(result) == {"items": [ITEM]}
    assert [r.message for r in caplog.records].count("usage_entry_dropped") == 2


def test_recording_outside_a_call_does_nothing() -> None:
    record_usage("search.request", 1, "request")


@pytest.mark.parametrize(
    "kwargs",
    [
        {"meter": "Search", "quantity": 1, "unit": "request"},
        {"meter": "exa", "quantity": 1, "unit": "credit"},
        {"meter": "search.request", "quantity": 1, "unit": "request", "status": "pending"},
        {"meter": "search.request", "quantity": 1, "unit": "request", "cost": "0.01"},
        {"meter": "search.request", "quantity": 1, "unit": "request", "currency": "USD"},
        {
            "meter": "search.request",
            "quantity": 1,
            "unit": "request",
            "cost": "0.01",
            "currency": "usd",
        },
    ],
)
def test_a_programming_error_raises(kwargs: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match=r"^record_usage: "):
        record_usage(**kwargs)


async def test_more_than_sixteen_meters_keeps_sixteen() -> None:
    mcp = FastMCP("many")
    add_usage(mcp)

    @mcp.tool()
    async def many() -> str:
        for i in range(20):
            record_usage(f"meter.m{i}", 1, "request")
        return "ok"

    async with Client(mcp) as client:
        result = await client.call_tool("many", {}, meta=ASK)
    report = report_of(result)
    assert VALIDATOR.is_valid(report)
    assert len(report["items"]) == 16


# Figures at the numeric boundaries, each with what the report writes, or None when the entry
# is dropped. The TypeScript SDK's suite holds the same list.
BOUNDARIES: list[tuple[int | float | str, str | None]] = [
    ("12345678901234567890123456789", "12345678901234567890123456789"),
    (1e-21, "0.000000000000000000001"),
    (1e21, "1000000000000000000000"),
    (1.2345678901234566e-7, "0.00000012345678901234566"),
    ("0.000000000000000000000000000001", "0.000000000000000000000000000001"),
    ("0.0000000000000000000000000000001", None),
    ("123456789012345678901234567890123", None),
    (1e40, None),
    ("1e999999999", None),
]


def boundary_server() -> FastMCP:
    mcp = FastMCP("boundaries")
    add_error_contract(mcp)
    add_usage(mcp)

    @mcp.tool()
    async def figures(quantities: list[int | float | str]) -> str:
        record_usage("search.request", 1, "request")
        for quantity in quantities:
            record_usage("search.result", quantity, "result", cost=quantity, currency="USD")
        return "ok"

    return mcp


@pytest.mark.parametrize(("figure", "written"), BOUNDARIES)
async def test_a_boundary_figure_is_written_exactly_or_dropped(
    figure: int | float | str, written: str | None
) -> None:
    async with Client(boundary_server()) as client:
        result = await client.call_tool("figures", {"quantities": [figure]}, meta=ASK)
    assert not result.is_error
    report = report_of(result)
    assert VALIDATOR.is_valid(report)
    expected: list[dict[str, Any]] = [ITEM]
    if written is not None:
        expected.append(
            {
                "meter": "search.result",
                "quantity": written,
                "unit": "result",
                "status": "final",
                "cost": {"amount": written, "unit": "USD"},
            }
        )
    assert report == {"items": expected}


async def test_sums_are_exact_past_the_default_decimal_precision() -> None:
    async with Client(boundary_server()) as client:
        result = await client.call_tool(
            "figures", {"quantities": ["12345678901234567890123456789", "2"]}, meta=ASK
        )
    assert report_of(result)["items"][1]["quantity"] == "12345678901234567890123456791"

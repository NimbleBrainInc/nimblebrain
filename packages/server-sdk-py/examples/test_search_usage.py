"""The search tool's usage report, as a host that asks for one receives it."""

import pytest
from fastmcp import Client
from search_usage import mcp

from nimblebrain_server_sdk import USAGE_META_KEY
from nimblebrain_server_sdk.testing import Mode

ASK = {USAGE_META_KEY: {}}  # what a host sends on a tools/call to ask for a report


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_a_host_that_asks_gets_the_report(mode: Mode) -> None:
    async with Client(mcp, mode=mode) as client:
        result = await client.call_tool("search", {"query": "mcp", "limit": 3}, meta=ASK)
    assert result.meta[USAGE_META_KEY] == {
        "items": [
            {
                "meter": "search.request",
                "quantity": "1",
                "unit": "request",
                "status": "final",
                "cost": {"amount": "0.005", "unit": "USD"},
            },
            {"meter": "search.result", "quantity": "3", "unit": "result", "status": "final"},
        ]
    }


async def test_a_client_that_does_not_ask_gets_no_report() -> None:
    async with Client(mcp) as client:
        result = await client.call_tool("search", {"query": "mcp", "limit": 3})
    assert USAGE_META_KEY not in (result.meta or {})

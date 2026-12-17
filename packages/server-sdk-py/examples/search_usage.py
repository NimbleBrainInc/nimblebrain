"""A search tool that reports what each call used, to a host that asks."""

from fastmcp import FastMCP

from nimblebrain_server_sdk import READS, add_error_contract, add_usage, record_usage

mcp = FastMCP("search")
add_error_contract(mcp)
add_usage(mcp)  # once, when the server is built


async def provider_search(query: str, limit: int) -> dict:
    """Stands in for a search provider's API, which returns its own price for the request."""
    results = [{"title": f"{query} {i}"} for i in range(limit)]
    return {"results": results, "costDollars": {"total": 0.005}}


@mcp.tool(annotations=READS)
async def search(query: str, limit: int = 10) -> list[dict]:
    """Search the web and return up to `limit` results."""
    response = await provider_search(query, limit)
    price = response.get("costDollars", {}).get("total")  # None when the provider gives none
    # Recorded where the spend happens. The meter names the work, never the provider.
    record_usage(
        "search.request",
        1,
        "request",
        cost=None if price is None else str(price),
        currency=None if price is None else "USD",
    )
    record_usage("search.result", len(response["results"]), "result")
    return response["results"]

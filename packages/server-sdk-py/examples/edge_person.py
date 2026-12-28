"""A server that acts only for the person calling it, named by the verified token."""

from fastmcp import FastMCP
from fastmcp.server.dependencies import get_http_headers

from nimblebrain_server_sdk import READS, add_error_contract
from nimblebrain_server_sdk.db import require_verified_user, security_context_from_edge_headers

mcp = FastMCP("reminders")
add_error_contract(mcp)  # no verified person is `auth_required`


@mcp.tool(annotations=READS)
def my_address() -> dict[str, str]:
    """The address a reminder to the caller would go to."""
    ctx = security_context_from_edge_headers(get_http_headers())  # AuthError when absent
    person = require_verified_user(ctx)  # UserRequiredError when the token names no one
    # The recipient is the verified person, never a tool argument.
    return {"user_id": person.id, "to": person.email}

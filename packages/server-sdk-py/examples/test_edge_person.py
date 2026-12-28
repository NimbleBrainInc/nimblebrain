"""The person a call acts for comes from the edge's user headers, and a call naming no one is refused."""

import pytest
from edge_person import mcp

from nimblebrain_server_sdk.db.testing import edge_client

PERSON = {"x-user-id": "usr_a", "x-user-email": "person@example.test"}


async def test_the_verified_person_is_the_recipient() -> None:
    async with edge_client(mcp, tenant_id="t1", workspace_id="ws_a", headers=PERSON) as client:
        result = await client.call_tool("my_address", {})
    assert result.data == {"user_id": "usr_a", "to": "person@example.test"}


@pytest.mark.parametrize("headers", [{}, {"x-user-id": "usr_a"}])
async def test_a_call_naming_no_person_is_auth_required(headers: dict[str, str]) -> None:
    async with edge_client(mcp, tenant_id="t1", workspace_id="ws_a", headers=headers) as client:
        result = await client.call_tool("my_address", {}, raise_on_error=False)
    assert result.is_error
    assert result.structured_content is not None
    assert result.structured_content["error"]["code"] == "auth_required"

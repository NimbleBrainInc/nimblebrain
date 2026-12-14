"""Edge-header identity: tenant and workspace from the edge's headers only, fail-closed."""

from __future__ import annotations

import pytest

from nimblebrain_server_sdk.db import (
    TENANT_HEADER,
    WORKSPACE_HEADER,
    AuthError,
    SecurityContext,
    UserRequiredError,
    VerifiedUser,
    require_verified_user,
    security_context_from_edge_headers,
)
from nimblebrain_server_sdk.errors import ErrorCode, ServiceError


def test_headers_are_the_edge_names() -> None:
    assert TENANT_HEADER == "x-tenant-id"
    assert WORKSPACE_HEADER == "x-workspace-id"


def test_context_is_active_workspace_only() -> None:
    ctx = security_context_from_edge_headers(
        {"x-tenant-id": " t1 ", "x-workspace-id": " ws_a ", "x-allowed-workspaces": "ws_b"}
    )
    assert ctx == SecurityContext(
        tenant_id="t1", workspace_id="ws_a", allowed_workspaces=frozenset({"ws_a"})
    )


@pytest.mark.parametrize(
    ("headers", "message"),
    [
        ({}, "missing verified tenant identity (x-tenant-id)"),
        ({"x-workspace-id": "ws_a"}, "missing verified tenant identity (x-tenant-id)"),
        ({"x-tenant-id": "  ", "x-workspace-id": "ws_a"}, "missing verified tenant identity"),
        ({"x-tenant-id": "t1"}, "missing verified workspace identity (x-workspace-id)"),
        ({"x-tenant-id": "t1", "x-workspace-id": ""}, "missing verified workspace identity"),
    ],
)
def test_missing_identity_fails_closed(headers: dict[str, str], message: str) -> None:
    with pytest.raises(AuthError) as err:
        security_context_from_edge_headers(headers)
    # The operator's log names the header; what a caller is shown names nothing of the deployment.
    assert err.value.detail is not None
    assert err.value.detail.startswith(message)
    assert err.value.code is ErrorCode.AUTH_REQUIRED
    assert not err.value.retryable
    assert str(err.value) == err.value.message == AuthError.MESSAGE
    for internal in ("x-tenant-id", "x-workspace-id", "edge", "sidecar", "header"):
        assert internal not in err.value.message
    assert err.value.to_envelope() == {
        "code": "auth_required",
        "retryable": False,
        "message": AuthError.MESSAGE,
    }


def test_user_header_is_deprecated_and_still_reads_its_header() -> None:
    headers = {"x-tenant-id": "t1", "x-workspace-id": "ws_a", "x-user-id": " u1 "}
    with pytest.warns(DeprecationWarning, match="ctx.user"):
        assert security_context_from_edge_headers(headers, user_header="x-user-id").user_id == "u1"
    del headers["x-user-id"]
    with pytest.warns(DeprecationWarning, match="ctx.user"):
        assert security_context_from_edge_headers(headers, user_header="x-user-id").user_id is None


def test_identity_columns_are_the_active_workspace() -> None:
    ctx = SecurityContext(
        tenant_id="t1", workspace_id="ws_a", allowed_workspaces=frozenset({"ws_a", "ws_b"})
    )
    assert ctx.identity_columns() == {"tenant_id": "t1", "workspace_id": "ws_a"}


def test_auth_error_is_a_service_error() -> None:
    assert issubclass(AuthError, ServiceError)


EDGE = {"x-tenant-id": "t1", "x-workspace-id": "ws_a"}
PERSON = {"x-user-id": " usr_a ", "x-user-email": " person@example.test "}


def test_verified_user_is_read_from_both_user_headers() -> None:
    ctx = security_context_from_edge_headers({**EDGE, **PERSON})
    assert ctx.user == VerifiedUser(id="usr_a", email="person@example.test")
    assert require_verified_user(ctx) is ctx.user
    # user_id is the verified person's id: one user identity, never a second header.
    assert ctx.user_id == "usr_a"


@pytest.mark.parametrize(
    "extra",
    [
        {},
        {"x-user-id": "usr_a"},
        {"x-user-email": "person@example.test"},
        {"x-user-id": " ", "x-user-email": "person@example.test"},
        {"x-user-id": "usr_a", "x-user-email": ""},
    ],
)
def test_no_verified_user_without_both_headers(extra: dict[str, str]) -> None:
    ctx = security_context_from_edge_headers({**EDGE, **extra})
    assert ctx.user is None
    assert ctx.user_id is None
    with pytest.raises(UserRequiredError) as err:
        require_verified_user(ctx)
    assert isinstance(err.value, AuthError)
    assert err.value.code is ErrorCode.AUTH_REQUIRED
    assert str(err.value) == err.value.message == UserRequiredError.MESSAGE
    assert err.value.detail is not None
    assert err.value.detail.startswith("no verified user (x-user-id / x-user-email)")
    for internal in ("x-user", "edge", "header", "example.test"):
        assert internal not in err.value.message


def test_a_context_never_prints_the_email() -> None:
    ctx = security_context_from_edge_headers({**EDGE, **PERSON})
    assert "person@example.test" not in repr(ctx)
    assert "person@example.test" not in str(ctx)
    assert "usr_a" in repr(ctx)

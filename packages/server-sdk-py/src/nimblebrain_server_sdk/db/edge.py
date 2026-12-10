"""The request identity a fleet server reads from the headers its edge injects.

A server deployed behind NimbleBrain's edge sidecar holds no token of its own. The edge
verifies the caller's platform token, strips the client ``Authorization`` bearer and every
client-supplied identity header, and injects the verified ``x-tenant-id`` /
``x-workspace-id``. The deployment must admit only the edge to the server, so a caller cannot
forge either one. The server verifies no bearer itself and reads tenant and workspace from
those two headers and nothing else: never a tool argument, never a request body.

Identity fails closed per request. A request without either header did not come through the
edge (or the edge is misconfigured), and :func:`security_context_from_edge_headers` raises
:class:`AuthError` rather than defaulting to a permissive scope. ``AuthError`` is a
:class:`~nimblebrain_server_sdk.errors.ServiceError` with the code ``auth_required``: its
message is safe to show a caller, and the header and deployment it points at are in ``detail``,
which is logged and never sent.

For a token that names a person (an audience the authorizer allows to carry one), the edge
also injects the verified ``x-user-id`` and ``x-user-email``, read into
``SecurityContext.user``, the one user identity a context carries; ``user_id`` is its id. A
request whose token names no one has neither, and both are ``None``. A server that acts only
for a person calls :func:`require_verified_user`, which raises :class:`UserRequiredError`
rather than act for no one.

A test has no edge in front of it. ``nimblebrain_server_sdk.db.testing.edge_client`` connects a
client that sends the two headers, the way the edge delivers a request.

Reads are active-workspace-only: ``allowed_workspaces`` is exactly ``{workspace_id}``. The
edge forwards no read grants, so a server never widens the read set on its own.

The function takes the header mapping, so this library stays independent of the MCP
framework. A server passes its framework's request headers::

    from fastmcp.server.dependencies import get_http_headers

    def security_context_from_headers() -> SecurityContext:
        return security_context_from_edge_headers(get_http_headers())
"""

from __future__ import annotations

import warnings
from collections.abc import Mapping

from nimblebrain_server_sdk.errors import ErrorCode, ServiceError

from .context import SecurityContext, VerifiedUser

__all__ = [
    "TENANT_HEADER",
    "USER_EMAIL_HEADER",
    "USER_ID_HEADER",
    "WORKSPACE_HEADER",
    "AuthError",
    "UserRequiredError",
    "require_verified_user",
    "security_context_from_edge_headers",
]

TENANT_HEADER = "x-tenant-id"
WORKSPACE_HEADER = "x-workspace-id"
USER_ID_HEADER = "x-user-id"
USER_EMAIL_HEADER = "x-user-email"


class AuthError(ServiceError):
    """Identity could not be established from the edge headers — fail closed.

    Raised when ``x-tenant-id`` or ``x-workspace-id`` is missing or empty; it is never defaulted
    to a permissive scope. It is the ``auth_required`` :class:`ServiceError`: ``message`` is all
    a caller sees, and ``detail`` names the missing header for the operator's logs. A tool
    returns it with ``to_tool_error(exc)``, or the server calls ``add_error_contract(mcp)``
    once and lets it propagate.
    """

    MESSAGE = "This request carries no verified identity, so the server did not run it."

    def __init__(self, detail: str) -> None:
        super().__init__(ErrorCode.AUTH_REQUIRED, self.MESSAGE, detail=detail)


class UserRequiredError(AuthError):
    """The request names no verified person, and the server acts only for one.

    Raised by :func:`require_verified_user`. An :class:`AuthError` (``auth_required``):
    ``message`` is all a caller sees, and ``detail`` says what was missing for the operator's
    logs, never an address.
    """

    MESSAGE = "This request names no verified person, so the server did not run it."


def require_verified_user(ctx: SecurityContext) -> VerifiedUser:
    """The person ``ctx`` acts for, or :class:`UserRequiredError` when it names none.

    For a tool that must act for the person calling it, such as one that sends to that
    person's own address: the person comes from the verified token, never from an argument.
    """
    if ctx.user is None:
        raise UserRequiredError(
            f"no verified user ({USER_ID_HEADER} / {USER_EMAIL_HEADER}); "
            "the token for this request names no person"
        )
    return ctx.user


def _verified_user(headers: Mapping[str, str]) -> VerifiedUser | None:
    """Both user headers, or ``None``: one without the other is not a verified person."""
    user_id = (headers.get(USER_ID_HEADER) or "").strip()
    email = (headers.get(USER_EMAIL_HEADER) or "").strip()
    if not user_id or not email:
        return None
    return VerifiedUser(id=user_id, email=email)


def security_context_from_edge_headers(
    headers: Mapping[str, str], *, user_header: str | None = None
) -> SecurityContext:
    """The per-request :class:`SecurityContext` from the edge's identity headers.

    Tenant and workspace are stripped of surrounding whitespace; either one missing or empty
    raises :class:`AuthError`, tenant checked first. ``user`` is the verified person from
    ``x-user-id`` and ``x-user-email``, ``None`` unless both are present and non-empty, and
    ``user_id`` is ``user.id``.

    ``user_header`` is deprecated and removed in 0.11: it read ``user_id`` from a header the
    edge does not verify. Read ``ctx.user`` instead. Passing it still reads that header into
    ``user_id``, with a :class:`DeprecationWarning`.
    """
    tenant_id = (headers.get(TENANT_HEADER) or "").strip()
    workspace_id = (headers.get(WORKSPACE_HEADER) or "").strip()
    user = _verified_user(headers)
    user_id = user.id if user else None
    if user_header is not None:
        warnings.warn(
            "security_context_from_edge_headers(user_header=...) is deprecated and removed in "
            "0.11: read the verified person from ctx.user",
            DeprecationWarning,
            stacklevel=2,
        )
        user_id = (headers.get(user_header) or "").strip() or None

    if not tenant_id:
        raise AuthError(
            f"missing verified tenant identity ({TENANT_HEADER}); "
            "the request did not arrive through the edge"
        )
    if not workspace_id:
        raise AuthError(
            f"missing verified workspace identity ({WORKSPACE_HEADER}); "
            "the request did not arrive through the edge"
        )

    return SecurityContext(
        tenant_id=tenant_id,
        workspace_id=workspace_id,
        # Exactly the active workspace, never a client-controlled value.
        allowed_workspaces=frozenset({workspace_id}),
        user_id=user_id,
        user=user,
    )

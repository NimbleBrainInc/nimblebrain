"""The verified person's email never reaches a log line.

The edge stamps ``x-user-id`` and ``x-user-email`` on a request whose token names a person.
The middleware binds only tenant and workspace from the edge's headers, so neither user
header is a log field, and no line a request writes carries the address.
"""

from __future__ import annotations

import json
import logging

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

# The library under test: only these lines name it.
from nimblebrain_server_sdk.observability import (
    ServiceError,
    get_logger,
    instrument_app,
    to_tool_error,
)

EMAIL = "person@example.test"
HEADERS = {
    "x-tenant-id": "tenant-a",
    "x-workspace-id": "ws-a",
    "x-user-id": "usr_a",
    "x-user-email": EMAIL,
}


def _app() -> FastAPI:
    app = FastAPI()

    @app.get("/log")
    def logs() -> dict:
        get_logger("user.handler").info("user_structured", item_id="item-1")
        logging.getLogger("user.stdlib").warning("user_stdlib", extra={"item_id": "item-1"})
        try:
            raise ValueError("failure")
        except ValueError:
            get_logger("user.handler").exception("user_exception")
        to_tool_error(ServiceError.from_upstream(500, detail="operator-only text"))
        return {}

    instrument_app(app, service="user-svc")
    return app


def test_email_never_reaches_a_log_line(capsys: pytest.CaptureFixture[str]) -> None:
    capsys.readouterr()
    TestClient(_app()).get("/log", headers=HEADERS)
    captured = capsys.readouterr()
    lines = [json.loads(raw) for raw in captured.out.splitlines() if raw.startswith("{")]
    events = {line["event"] for line in lines}
    # Every line the request wrote is here, bound to the tenant and workspace only.
    assert {"user_structured", "user_stdlib", "user_exception", "service_error"} <= events
    for line in lines:
        assert line["tenant_id"] == "tenant-a"
        assert line["workspace_id"] == "ws-a"
        assert not {"user_id", "email", "user_email", "user"} & line.keys()
    assert EMAIL not in captured.out + captured.err

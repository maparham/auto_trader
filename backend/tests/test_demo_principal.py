"""Anonymous demo principal: hosted-mode allowlisted GETs run as user "demo"
without a bearer token, rate-limited, and pinned to the dukascopy broker."""
from __future__ import annotations

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from auto_trader.api.auth import install_auth


@pytest.fixture()
def hosted_app(monkeypatch):
    monkeypatch.setenv("CLERK_JWKS_URL", "https://x.example/jwks.json")
    monkeypatch.setenv("CLERK_AUTHORIZED_PARTIES", "https://app.example")
    app = FastAPI()
    install_auth(app)

    @app.get("/api/candles")
    async def candles(request: Request) -> dict:
        return {
            "user": request.state.user_id,
            "demo": request.state.is_demo,
            "admin": request.state.is_admin,
        }

    @app.get("/api/alerts")
    async def alerts(request: Request) -> dict:
        return {"user": request.state.user_id}

    @app.post("/api/candles")
    async def candles_post() -> dict:
        return {}

    return TestClient(app)


def test_anonymous_allowlisted_get_runs_as_demo(hosted_app):
    r = hosted_app.get("/api/candles")
    assert r.status_code == 200
    assert r.json() == {"user": "demo", "demo": True, "admin": False}


def test_anonymous_off_allowlist_still_401(hosted_app):
    assert hosted_app.get("/api/alerts").status_code == 401


def test_anonymous_post_still_401(hosted_app):
    assert hosted_app.post("/api/candles").status_code == 401


def test_demo_rate_limited(hosted_app, monkeypatch):
    from auto_trader.api import demo_limit

    demo_limit._buckets.clear()
    monkeypatch.setenv("DEMO_RATE_BURST", "2")
    assert hosted_app.get("/api/candles").status_code == 200
    assert hosted_app.get("/api/candles").status_code == 200
    assert hosted_app.get("/api/candles").status_code == 429
    demo_limit._buckets.clear()


def test_dev_mode_unchanged(monkeypatch):
    monkeypatch.delenv("CLERK_JWKS_URL", raising=False)
    app = FastAPI()
    install_auth(app)

    @app.get("/x")
    async def x(request: Request) -> dict:
        return {"user": request.state.user_id, "demo": request.state.is_demo}

    r = TestClient(app).get("/x")
    assert r.json() == {"user": "dev", "demo": False}


# --- resolve_broker: demo pinned to the credential-free allowlist ------------


class _FakeData:
    broker_id = ""
    display_name = None


def _demo_request() -> Request:
    scope = {"type": "http", "method": "GET", "path": "/api/candles", "headers": []}
    req = Request(scope)
    req.state.is_demo = True
    req.state.is_admin = False
    return req


def test_resolve_broker_demo_allowlist(monkeypatch):
    # Demo may use both credential-free data brokers (dukascopy stays the
    # default when nothing is published). Anything else, including registered
    # live brokers, is a 403 unless the live publish names it.
    from auto_trader.api import deps
    from auto_trader.brokers.registry import BrokerRegistry

    reg = BrokerRegistry()
    for bid in ("dukascopy", "yfinance", "capital"):
        reg.add_data(bid, _FakeData())
    monkeypatch.setattr(deps, "_registry", reg, raising=True)
    monkeypatch.setenv("CLERK_JWKS_URL", "https://x.example/jwks.json")
    monkeypatch.setattr(deps, "_demo_live_broker", "")
    assert deps.resolve_broker(_demo_request(), "") == "dukascopy"
    assert deps.resolve_broker(_demo_request(), "dukascopy") == "dukascopy"
    assert deps.resolve_broker(_demo_request(), "yfinance") == "yfinance"
    with pytest.raises(Exception) as ei:
        deps.resolve_broker(_demo_request(), "capital")
    assert getattr(ei.value, "status_code", None) == 403


def test_resolve_broker_demo_serves_published_broker(monkeypatch):
    # A publish from a Capital workspace is served on Capital: the demo
    # principal may read it (and it is the default), but no other restricted
    # broker.
    from auto_trader.api import deps
    from auto_trader.brokers.registry import BrokerRegistry

    reg = BrokerRegistry()
    for bid in ("dukascopy", "yfinance", "capital", "ig-demo"):
        reg.add_data(bid, _FakeData())
    monkeypatch.setattr(deps, "_registry", reg, raising=True)
    monkeypatch.setenv("CLERK_JWKS_URL", "https://x.example/jwks.json")
    monkeypatch.setattr(deps, "_demo_live_broker", "capital")
    assert deps.resolve_broker(_demo_request(), "") == "capital"
    assert deps.resolve_broker(_demo_request(), "capital") == "capital"
    with pytest.raises(Exception) as ei:
        deps.resolve_broker(_demo_request(), "ig-demo")
    assert getattr(ei.value, "status_code", None) == 403
    desc = reg.describe(include_restricted=False, also_data=deps.demo_brokers())
    assert "capital" in desc["data"] and "ig-demo" not in desc["data"]
    assert {"key": "capital:data", "broker": "capital", "env": "data",
            "isRealMoney": False, "dataOnly": True} in desc["exec"]


def test_demo_login_broker_has_shared_budget_and_no_scans(monkeypatch):
    # On a login broker all visitors share one budget, and POSTs (pattern
    # scans fan out into many history calls) are refused.
    from auto_trader.api import demo_limit, deps
    from auto_trader.brokers.registry import BrokerRegistry

    reg = BrokerRegistry()
    for bid in ("dukascopy", "capital"):
        reg.add_data(bid, _FakeData())
    monkeypatch.setattr(deps, "_registry", reg, raising=True)
    monkeypatch.setattr(deps, "_demo_live_broker", "capital")
    monkeypatch.setattr(demo_limit, "_upstream", {})
    monkeypatch.setenv("DEMO_UPSTREAM_BURST", "2")
    monkeypatch.setenv("DEMO_UPSTREAM_PER_MIN", "1")

    post = _demo_request()
    post.scope["method"] = "POST"
    with pytest.raises(Exception) as ei:
        deps.resolve_broker(post, "capital")
    assert ei.value.status_code == 403
    assert deps.resolve_broker(_demo_request(), "capital") == "capital"
    assert deps.resolve_broker(_demo_request(), "capital") == "capital"
    with pytest.raises(Exception) as ei:
        deps.resolve_broker(_demo_request(), "capital")
    assert ei.value.status_code == 429
    # Free sources keep only the per-IP limit.
    for _ in range(5):
        assert deps.resolve_broker(_demo_request(), "dukascopy") == "dukascopy"

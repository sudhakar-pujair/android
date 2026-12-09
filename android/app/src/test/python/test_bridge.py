"""Sheet facade tests against a loopback sheet (SRIVANI_MOCK_ORIGIN swaps docs.google.com)."""
from __future__ import annotations

import json

from srivani_android import bridge
from mini_http import MiniHttp

USERNAMES_CSV = "a@x.com,pw1\nnot-an-email,zzz\nb@x.com,\n"
TAB_CSV = (
    "UPI ID,pilgrim@upi\n"
    "Name,Age,Gender,ID Proof Type,ID Proof Number\n"
    "Asha,34,Female,Aadhaar,123456789012\n"
    "Ravi,40,M,Passport,P1234567\n"
)
CONFIG = {"sheet": {"doc": "DOC1", "tabs": {"A1": 7}}}


def serve(monkeypatch, body):
    seen = []

    def handler(req):
        seen.append(req.path)
        return 200, [("Content-Type", "text/csv")], body.encode()

    server = MiniHttp(handler).start()
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
    return server, seen


def test_load_usernames_returns_accounts_with_at_sign(monkeypatch):
    server, seen = serve(monkeypatch, USERNAMES_CSV)
    try:
        data = json.loads(bridge.load_usernames("DOC1"))
    finally:
        server.stop()
    assert data == {"accounts": [{"username": "a@x.com", "password": "pw1"}, {"username": "b@x.com", "password": ""}]}
    assert "sheet=Usernames" in seen[0] and "/d/DOC1/" in seen[0]


def test_load_pilgrims_and_upi(monkeypatch):
    server, seen = serve(monkeypatch, TAB_CSV)
    try:
        pilgrims = json.loads(bridge.load_pilgrims(json.dumps(CONFIG), "A1"))["pilgrims"]
        upi = json.loads(bridge.load_upi(json.dumps(CONFIG), "A1"))
    finally:
        server.stop()
    assert [p["name"] for p in pilgrims] == ["Asha", "Ravi"]
    assert pilgrims[0] == {"name": "Asha", "age": 34, "gender": "F", "id_proof_type": "Aadhaar", "id_proof_number": "123456789012"}
    assert pilgrims[1]["id_proof_type"] == "Passport"
    assert upi == {"upi_vpa": "pilgrim@upi"}
    assert "gid=7" in seen[0]


def test_errors_are_reported_without_secrets(monkeypatch):
    server = MiniHttp(lambda req: (404, [], b"nope")).start()
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
    try:
        assert "HTTP 404" in json.loads(bridge.load_usernames("DOC1"))["error"]
        assert "error" in json.loads(bridge.load_pilgrims(json.dumps(CONFIG), "ZZ"))
    finally:
        server.stop()


def test_tab_preview_reads_pilgrims_and_upi_with_one_fetch(monkeypatch):
    server, seen = serve(monkeypatch, TAB_CSV)
    try:
        data = json.loads(bridge.load_tab_preview(json.dumps(CONFIG), "A1"))
    finally:
        server.stop()
    assert [p["name"] for p in data["pilgrims"]] == ["Asha", "Ravi"]
    assert data["upi_vpa"] == "pilgrim@upi"
    assert len(seen) == 1


def test_upi_row_without_pilgrims_is_an_error(monkeypatch):
    server, _ = serve(monkeypatch, "UPI,only@upi\n")
    try:
        assert "error" in json.loads(bridge.load_pilgrims(json.dumps(CONFIG), "A1"))
        assert "error" in json.loads(bridge.load_tab_preview(json.dumps(CONFIG), "A1"))
        assert json.loads(bridge.load_upi(json.dumps(CONFIG), "A1")) == {"upi_vpa": "only@upi"}
    finally:
        server.stop()


def test_mock_origin_argument_is_applied_then_restored(monkeypatch):
    server, seen = serve(monkeypatch, TAB_CSV)
    monkeypatch.delenv("SRIVANI_MOCK_ORIGIN")
    try:
        for fn in (bridge.load_pilgrims, bridge.load_upi, bridge.load_tab_preview):
            assert "error" not in json.loads(fn(json.dumps(CONFIG), "A1", 15, server.origin))
            assert "SRIVANI_MOCK_ORIGIN" not in __import__("os").environ
    finally:
        server.stop()
    assert len(seen) == 3


def test_merged_config_json_overlays_settings_on_defaults():
    from srivani_android import runner

    defaults = {"sheet": {"doc": "D", "tabs": {"A1": 1}}, "continue_race_count": 3}
    settings = {"sheet": {"doc": "X"}, "continue_race_count": None}
    merged = json.loads(runner.merged_config_json(json.dumps(defaults), json.dumps(settings)))
    assert merged["sheet"] == {"doc": "X", "tabs": {"A1": 1}}
    assert merged["continue_race_count"] == 3

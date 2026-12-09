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

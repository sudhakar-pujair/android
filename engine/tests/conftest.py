"""Shared test helpers: a tiny loopback HTTP/1.1 server (no real network)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from srivani_booking import http as http_mod


class MiniServer:
    """Loopback keep-alive HTTP/1.1 server driven by `handler(req)`.

    handler returns (status, [(header, value), ...], body_bytes) or None to drop
    the connection without answering.
    """

    def __init__(self, handler):
        self.handler = handler
        self.requests: list[SimpleNamespace] = []
        self.connections = 0
        self.server: asyncio.Server | None = None
        self.port = 0

    async def start(self) -> "MiniServer":
        self.server = await asyncio.start_server(self._serve, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def close(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.connections += 1
        try:
            while True:
                head = await reader.readuntil(b"\r\n\r\n")
                lines = head.decode("latin-1").split("\r\n")
                method, path, _ = lines[0].split(" ", 2)
                headers = {}
                for line in lines[1:]:
                    if ": " in line:
                        k, v = line.split(": ", 1)
                        headers[k.lower()] = v
                length = int(headers.get("content-length", "0") or 0)
                body = await reader.readexactly(length) if length else b""
                req = SimpleNamespace(method=method, path=path, headers=headers, body=body)
                self.requests.append(req)
                resp = self.handler(req)
                if resp is None:
                    return
                status, resp_headers, resp_body = resp
                out = f"HTTP/1.1 {status} X\r\n"
                for k, v in resp_headers:
                    out += f"{k}: {v}\r\n"
                out += f"Content-Length: {len(resp_body)}\r\n\r\n"
                writer.write(out.encode("latin-1") + resp_body)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError, asyncio.LimitOverrunError):
            pass
        finally:
            writer.close()


@pytest.fixture
async def mini_server(monkeypatch):
    """Factory: start a MiniServer and point the engine's TTD base URL at it."""
    started: list[MiniServer] = []

    async def make(handler, patch_base: bool = True) -> MiniServer:
        server = await MiniServer(handler).start()
        started.append(server)
        if patch_base:
            monkeypatch.setattr(http_mod, "BASE", server.origin)
            monkeypatch.setattr(http_mod, "MOCK_HOST", "127.0.0.1")
        return server

    yield make
    for server in started:
        await server.close()

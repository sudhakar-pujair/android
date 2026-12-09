"""Chrome DevTools Protocol helpers shared by the payment and login code (Playwright async API)."""

from __future__ import annotations

from typing import Any

import httpx


async def debugger_alive(endpoint: str, timeout_ms: float = 2000) -> bool:
    """Probe a local Chrome CDP endpoint (GET /json/version) for HTTP 200 liveness."""
    try:
        async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
            resp = await client.get(f"{endpoint}/json/version", timeout=timeout_ms / 1000)
            return resp.status_code == 200
    except Exception:  # noqa: BLE001
        return False


async def connect_over_cdp(endpoint: str) -> Any:
    """Attach to the user's running Chrome. Returns the Playwright Browser; release it with close_browser()."""
    from playwright.async_api import async_playwright

    pw = await async_playwright().start()
    try:
        browser = await pw.chromium.connect_over_cdp(endpoint)
    except BaseException:
        await pw.stop()
        raise
    try:
        browser._srivani_pw = pw  # noqa: SLF001 - released in close_browser()
    except Exception:  # noqa: BLE001
        pass
    return browser


async def close_browser(browser: Any) -> None:
    """Disconnect from the (user-owned) browser and stop the Playwright driver. Never raises."""
    if browser is None:
        return
    try:
        await browser.close()
    except Exception:  # noqa: BLE001 - user owns Chrome; ignore CDP disconnect errors
        pass
    pw = getattr(browser, "_srivani_pw", None)
    if pw is not None:
        try:
            await pw.stop()
        except Exception:  # noqa: BLE001
            pass

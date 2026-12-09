"""Environment verification tool for the SRIVANI booking engine.

Usage: python -m srivani_booking.setup_status [project-dir]
"""
from __future__ import annotations

import asyncio
import importlib.metadata
import os
import sys
from pathlib import Path

from .log import ENGINE_DIR

REQUIRED_PACKAGES = ("httpx", "brotli", "playwright", "filelock", "tzdata")
MIN_PYTHON = (3, 14)


class _Report:
    def __init__(self) -> None:
        self.failed = False

    def line(self, status: str, message: str) -> None:
        sys.stdout.write(f"[{status}] {message}\n")
        if status == "FAIL":
            self.failed = True

    def detail(self, message: str) -> None:
        text = str(message or "").strip()
        if text:
            sys.stdout.write("\n".join(f"       {line}" for line in text.split("\n")) + "\n")


async def _chromium_check(report: _Report) -> None:
    from playwright.async_api import async_playwright

    async with async_playwright() as pw:
        exec_path = None
        try:
            exec_path = pw.chromium.executable_path
        except Exception:  # noqa: BLE001
            exec_path = None
        if not exec_path or not os.path.exists(exec_path):
            report.line("FAIL", "Playwright Chromium browser not installed. Run: python -m playwright install chromium")
            report.line("SKIP", "Chromium runtime check requires the installed browser.")
            return
        report.line("PASS", f"Playwright Chromium executable: {exec_path}")
        browser = None
        try:
            browser = await pw.chromium.launch(headless=True, timeout=15000)
            page = await browser.new_page()
            if await page.evaluate("1 + 1") != 2:
                raise RuntimeError("Chromium did not respond to the blank-page check.")
            report.line("PASS", "Chromium runtime and system dependencies (headless blank-page check)")
        except Exception as err:  # noqa: BLE001
            report.line("FAIL", "Playwright/Chromium runtime check")
            report.detail("\n".join(l for l in str(err).split("\n") if "<launching>" not in l))
        finally:
            if browser is not None:
                try:
                    await browser.close()
                except Exception:  # noqa: BLE001
                    pass


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    project_dir = Path(args[0]).resolve() if args else ENGINE_DIR
    report = _Report()

    version = ".".join(map(str, sys.version_info[:3]))
    if sys.version_info[:2] < MIN_PYTHON:
        report.line("FAIL", f"Python {MIN_PYTHON[0]}.{MIN_PYTHON[1]}+ is required (found {version}).")
        report.line("SKIP", "Package and browser checks require Python 3.14+.")
        return 1
    report.line("PASS", f"Python runtime: {version}")

    missing = []
    for pkg in REQUIRED_PACKAGES:
        try:
            importlib.metadata.version(pkg)
        except importlib.metadata.PackageNotFoundError:
            missing.append(pkg)
    for pkg in missing:
        report.line("FAIL", f"Required package missing: {pkg}. Run: pip install -r requirements.txt")
    if not missing:
        report.line("PASS", f"Dependencies installed: {', '.join(REQUIRED_PACKAGES)}")
        try:
            asyncio.run(_chromium_check(report))
        except Exception as err:  # noqa: BLE001
            report.line("FAIL", f"Cannot run playwright: {err}. Run: pip install -r requirements.txt")
    else:
        report.line("SKIP", "Browser check requires all packages to be installed.")

    if (project_dir / "srivani-config.json").exists():
        report.line("PASS", "srivani-config.json found (contents not checked)")
    else:
        report.line("WARN", "srivani-config.json not found. Create it before running the booking engine.")

    if sys.platform.startswith("linux") and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
        report.line("WARN", "No graphical display configured; visible capture and checkout need a display session.")

    return 1 if report.failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

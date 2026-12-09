"""Session file persistence, advisory sidecar locking, atomic private JSON state
files, and booking/payment marker archival for the SRIVANI booking engine.
"""
from __future__ import annotations

import errno
import json
import os
import re
import secrets
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from filelock import FileLock, Timeout

from .errors import LOCK_HELD, BookingError
from .log import log_root, now_ist, ok, step

DEFAULT_ATTEMPT_FILE = "srivani-attempt.json"
DEFAULT_PAYMENT_FILE = "srivani-payment.json"
LEGACY_ATTEMPT_FILE = os.path.join("log", "srivani-attempt.json")

_held_locks: dict[str, Callable[[], None]] = {}


def _dumps(data: Any) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _write_private(path: str | os.PathLike, text: str, flags: int) -> None:
    fd = os.open(path, flags | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    try:
        os.write(fd, text.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)


# ---------------------------------------------------------------------------
# Saved TTD session file (<LOG_ROOT>/ttd-session.json or TTD_SESSION_FILE)
# ---------------------------------------------------------------------------


def resolve_session_file(session_file: str | None = None) -> str:
    if isinstance(session_file, str) and session_file.strip():
        return session_file.strip()
    env = os.environ.get("TTD_SESSION_FILE", "").strip()
    if env:
        return env
    return str(log_root() / "ttd-session.json")


_BAD_COOKIE_NAME = re.compile(r"[\r\n;=]")
_NEWLINE = re.compile(r"[\r\n]")


def _sanitize_cookies(raw: Any) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    out: dict[str, str] = {}
    for k, v in raw.items():
        if (
            isinstance(k, str)
            and k.strip()
            and not _BAD_COOKIE_NAME.search(k)
            and isinstance(v, str)
            and not _NEWLINE.search(v)
        ):
            out[k.strip()] = v
    return out or None


def read_session_file(file: str | os.PathLike) -> dict[str, Any] | None:
    """Read a saved TTD session file ({username, userId, token, cookies, createdAt, lastActiveAt})."""
    try:
        with open(file, encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return None
        username = data["username"].strip() if isinstance(data.get("username"), str) else ""
        user_id_raw = data.get("userId")
        user_id = str(user_id_raw).strip() if user_id_raw is not None else ""
        token = data["token"].strip() if isinstance(data.get("token"), str) else ""
        if not username or not user_id or not token or _NEWLINE.search(token):
            return None
        return {
            "username": username,
            "userId": user_id,
            "token": token,
            "cookies": _sanitize_cookies(data.get("cookies")),
            "createdAt": data.get("createdAt") or None,
            "lastActiveAt": data.get("lastActiveAt") or data.get("createdAt") or None,
        }
    except (OSError, ValueError):
        return None


def write_session_file(
    file: str | os.PathLike,
    username: str,
    user_id: Any,
    token: str,
    cookies: Any = None,
    created_at: str | None = None,
    last_active_at: str | None = None,
) -> None:
    """Atomically write a private (0600) TTD session file."""
    path = Path(file)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    clean = _sanitize_cookies(cookies)
    now = _iso_now()
    record: dict[str, Any] = {"username": username, "userId": user_id, "token": token}
    if clean:
        record["cookies"] = clean
    record["createdAt"] = created_at if isinstance(created_at, str) and created_at else now
    record["lastActiveAt"] = last_active_at if isinstance(last_active_at, str) and last_active_at else now
    _write_private(tmp, _dumps(record), os.O_CREAT | os.O_TRUNC)
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass  # best-effort on non-POSIX filesystems


def clear_session_file(file: str | os.PathLike) -> bool:
    try:
        os.unlink(file)
        return True
    except FileNotFoundError:
        return True
    except OSError:
        return False


# ---------------------------------------------------------------------------
# Re-entrant advisory sidecar locking (`.<name>.lock` via filelock)
# ---------------------------------------------------------------------------


def submission_file_lock(attempt_file: str, payment_file: str | None = None) -> Callable[[], None]:
    """Take sidecar locks for the marker files; returns a release callable.

    Raises BookingError(LOCK_HELD) when another process holds a lock. Locks
    already held by this process are re-entrant (the returned release is a no-op
    for those).
    """
    resolved_attempt = str(Path(attempt_file).resolve())
    if payment_file:
        paths = sorted({resolved_attempt, str(Path(payment_file).resolve())})
    else:
        paths = [resolved_attempt]
    for candidate in (attempt_file, payment_file):
        if candidate and os.path.islink(candidate):
            raise BookingError("Booking state files must not be symbolic links.")

    taken: list[tuple[str, FileLock]] = []
    for resolved in paths:
        if resolved in _held_locks:
            continue
        p = Path(resolved)
        lock_target = p.parent / f".{p.name}.lock"
        lock = FileLock(str(lock_target), timeout=0, mode=0o600)
        try:
            lock.acquire()
        except Timeout:
            _release(taken)
            raise BookingError(LOCK_HELD) from None
        except OSError:
            _release(taken)
            raise
        taken.append((resolved, lock))
        _held_locks[resolved] = lock.release

    def release_all() -> None:
        _release(taken)
        taken.clear()

    return release_all


def _release(taken: list[tuple[str, FileLock]]) -> None:
    for resolved, lock in reversed(taken):
        try:
            lock.release()
        except Exception:
            pass
        _held_locks.pop(resolved, None)


# ---------------------------------------------------------------------------
# Atomic private JSON markers
# ---------------------------------------------------------------------------


def replace_private_json(file_path: str | os.PathLike, data: Any) -> None:
    path = Path(file_path)
    tmp = path.parent / f".srivani-state-{int(time.time() * 1000)}-{secrets.token_hex(4)}.json"
    try:
        _write_private(tmp, _dumps(data), os.O_CREAT | os.O_TRUNC)
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def create_private_json(file_path: str | os.PathLike, data: Any) -> None:
    """Create a new private JSON file exclusively; an existing empty file is reused."""
    try:
        _write_private(file_path, _dumps(data), os.O_CREAT | os.O_EXCL)
        return
    except FileExistsError:
        try:
            st = os.lstat(file_path)
            size = st.st_size if os.path.isfile(file_path) and not os.path.islink(file_path) else -1
        except OSError:
            size = -1
        if size != 0:
            raise
    _write_private(file_path, _dumps(data), os.O_TRUNC)


def reset_unsent_attempt_marker(file_path: str | os.PathLike, fingerprint: str) -> None:
    """Truncate an attempt marker that was written but whose booking POST never went out."""
    try:
        if os.path.islink(file_path) or not os.path.isfile(file_path):
            return
        with open(file_path, encoding="utf-8") as fh:
            data = json.load(fh)
        if (
            not isinstance(data, dict)
            or data.get("payload_sha256") != fingerprint
            or data.get("state") != "submission_may_have_been_sent_check_response_and_TTD_history"
        ):
            return
        fd = os.open(file_path, os.O_WRONLY | os.O_TRUNC | getattr(os, "O_BINARY", 0))
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except (OSError, ValueError):
        pass  # retain safe-side marker if uncertain


def read_marker_record(file_path: str | os.PathLike) -> dict[str, Any] | None:
    try:
        if os.path.islink(file_path) or not os.path.isfile(file_path):
            return None
        with open(file_path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Marker archival (<LOG_ROOT>/attempt and <LOG_ROOT>/payment)
# ---------------------------------------------------------------------------


def marker_archive_dir(kind: str) -> Path:
    return log_root() / kind


def _marker_stamp() -> str:
    n = now_ist()
    return f"{n.year}{n.month:02d}{n.day:02d}-{n.hour:02d}{n.minute:02d}{n.second:02d}-{secrets.token_hex(4)}"


def _copy_exclusive(src: str | os.PathLike, dest: str | os.PathLike) -> None:
    with open(src, "rb") as fin, open(dest, "xb") as fout:
        shutil.copyfileobj(fin, fout)


def _archive_name(src: str | os.PathLike, stamp: str) -> str:
    p = Path(src)
    return f"{p.stem}-{stamp}{p.suffix}"


def _move_marker_to_archive(src: str, kind: str, stamp: str) -> Path:
    directory = marker_archive_dir(kind)
    directory.mkdir(parents=True, exist_ok=True)
    dest = directory / _archive_name(src, stamp)
    try:
        os.rename(src, dest)
    except OSError as err:
        if err.errno != errno.EXDEV:
            raise
        _copy_exclusive(src, dest)
        os.unlink(src)
    return dest


def archive_completed_attempt(attempt_file: str, payment_file: str | None = None) -> str:
    release = submission_file_lock(attempt_file, payment_file)
    try:
        record = read_marker_record(attempt_file)
        if os.path.islink(attempt_file) or not record or record.get("state") not in ("failed", "success"):
            raise BookingError(
                "Only a confirmed failed or successful attempt can be archived for a new booking."
            )
        sources = [attempt_file]
        if payment_file is not None:
            if Path(attempt_file).resolve() == Path(payment_file).resolve():
                raise BookingError("Booking and payment markers must use different file paths.")
            if record.get("state") != "success":
                raise BookingError(
                    "An existing payment record requires a successful booking before archival."
                )
            payment = read_marker_record(payment_file)
            if os.path.islink(payment_file) or not payment:
                raise BookingError(
                    "Existing payment record is unreadable or invalid. Review the existing order."
                )
            if record.get("orderId") and payment.get("orderId") != record.get("orderId"):
                raise BookingError(
                    "Existing payment record does not match the previous booking order ID."
                )
            sources.append(payment_file)
        stamp = _marker_stamp()
        archives: list[Path] = []
        for src in sources:
            directory = marker_archive_dir("attempt" if src == attempt_file else "payment")
            directory.mkdir(parents=True, exist_ok=True)
            archive_path = directory / _archive_name(src, stamp)
            try:
                os.link(src, archive_path)
            except OSError as err:
                if err.errno != errno.EXDEV:
                    raise
                _copy_exclusive(src, archive_path)
            archives.append(archive_path)
        removed: list[tuple[str, Path]] = []
        try:
            for i in range(len(sources) - 1, -1, -1):
                os.unlink(sources[i])
                removed.append((sources[i], archives[i]))
        except OSError:
            for src, arch in removed:
                try:
                    os.link(arch, src)
                except OSError:
                    pass
            raise
        for arch in archives:
            step(f"Archived previous {record['state']} booking record to {arch}.")
        return str(archives[0])
    finally:
        release()


def _prepare_default_attempt_file(attempt_file: str) -> None:
    if Path(attempt_file).resolve() != Path(DEFAULT_ATTEMPT_FILE).resolve():
        return
    if not os.path.isfile(LEGACY_ATTEMPT_FILE) or os.path.islink(LEGACY_ATTEMPT_FILE):
        return
    release = submission_file_lock(attempt_file, LEGACY_ATTEMPT_FILE)
    try:
        if not os.path.lexists(LEGACY_ATTEMPT_FILE):
            return
        if os.path.isfile(attempt_file):
            raise BookingError(
                f"Attempt markers exist at both {LEGACY_ATTEMPT_FILE} and {attempt_file}. "
                "Review both and TTD history before another booking."
            )
        os.link(LEGACY_ATTEMPT_FILE, attempt_file)
        os.unlink(LEGACY_ATTEMPT_FILE)
        step(f"Restored active attempt marker to {attempt_file}.")
    finally:
        release()


def prepare_submission_files(attempt_file: str, payment_file: str, force: bool = False) -> None:
    """Move any previous attempt/payment markers into the logs archive before a new run."""
    if Path(attempt_file).resolve() == Path(payment_file).resolve():
        raise BookingError("Booking and payment markers must use different file paths.")
    release = submission_file_lock(attempt_file, payment_file)
    try:
        _prepare_default_attempt_file(attempt_file)
        stamp = _marker_stamp()
        step(
            f"Checking for previous markers ({os.path.basename(attempt_file)}, "
            f"{os.path.basename(payment_file)})..."
        )
        moved_any = False
        for file, kind in ((attempt_file, "attempt"), (payment_file, "payment")):
            if not os.path.lexists(file):
                ok(f"{os.path.basename(file)}: not present.")
                continue
            try:
                dest = _move_marker_to_archive(file, kind, stamp)
                moved_any = True
                ok(f"{os.path.basename(file)}: found, moved to {dest}.")
                if force:
                    sys.stderr.write(f"WARNING: --force moved {file} out of the way before this run.\n")
            except FileNotFoundError:
                ok(f"{os.path.basename(file)}: not present.")
            except OSError as err:
                raise BookingError(
                    f"Could not move the previous {os.path.basename(file)} to "
                    f"{marker_archive_dir(kind)} ({err}). Fix the folder permissions and start again."
                ) from err
        if not moved_any:
            ok("No previous markers; starting clean.")
    finally:
        release()


def archive_terminal_outcome(attempt_file: str, payment_file: str) -> None:
    try:
        record = read_marker_record(attempt_file)
        if not record or record.get("state") not in ("failed", "success"):
            return
        has_payment = os.path.isfile(payment_file) or os.path.islink(payment_file)
        if record.get("state") == "success" and has_payment:
            archive_completed_attempt(attempt_file, payment_file)
        else:
            archive_completed_attempt(attempt_file)
        step(
            f"Terminal outcome reached; markers archived to {marker_archive_dir('attempt')} "
            f"and {marker_archive_dir('payment')}."
        )
    except Exception as err:  # noqa: BLE001 - mirrors the JS best-effort archive
        ok(f"Could not archive the booking markers ({err}); guards retained for review.")

"""Redacted, bounded audit trail for LinkedIn transport activity.

This module deliberately accepts a cookie string only to derive a short
one-way hash. It never writes cookie values, request headers, or bodies.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlsplit

_AUDIT_PATH = Path(__file__).resolve().parent.parent / "linkedin-audit.log"
_MAX_LINES = 2000


def short_li_at_hash(raw_cookies: Optional[str]) -> Optional[str]:
    """Return the first eight hex characters of a SHA-256 li_at hash."""
    if not raw_cookies:
        return None
    match = re.search(r"(?:^|;\s*)li_at=([^;]+)", raw_cookies)
    if not match:
        return None
    return hashlib.sha256(match.group(1).encode("utf-8")).hexdigest()[:8]


def _safe_path(url: str) -> str:
    try:
        return urlsplit(url).path or "/"
    except Exception:
        return (url or "/").split("?", 1)[0]


def _trim() -> None:
    try:
        lines = _AUDIT_PATH.read_text(encoding="utf-8").splitlines()
        if len(lines) <= _MAX_LINES:
            return
        temporary = _AUDIT_PATH.with_suffix(".log.next")
        temporary.write_text("\n".join(lines[-_MAX_LINES:]) + "\n", encoding="utf-8")
        os.replace(temporary, _AUDIT_PATH)
    except Exception:
        pass


def audit_linkedin_request(
    client: str,
    caller: str,
    method: str,
    url: str,
    status: Optional[int],
    *,
    raw_cookies: Optional[str] = None,
    li_at_hash: Optional[str] = None,
    li_at_deleted: bool = False,
    auth_redirect: bool = False,
) -> None:
    """Write one JSON line; failures never affect the caller's request path."""
    record: dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "client": client if client in {"python-cron", "python-scrape"} else "python-cron",
        "caller": str(caller)[:64],
        "method": str(method or "GET").upper()[:12],
        "path": _safe_path(str(url))[:512],
        "status": int(status) if isinstance(status, int) else None,
        "liAtDeleted": bool(li_at_deleted),
        "authRedirect": bool(auth_redirect),
        "liAtHash": li_at_hash if isinstance(li_at_hash, str) and re.fullmatch(r"[a-fA-F0-9]{8}", li_at_hash) else short_li_at_hash(raw_cookies),
    }
    line = json.dumps(record, separators=(",", ":"), ensure_ascii=True)
    print(f"[linkedin-audit] {line}", file=sys.stderr, flush=True)
    try:
        _AUDIT_PATH.parent.mkdir(parents=True, exist_ok=True)
        with _AUDIT_PATH.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")
        if _AUDIT_PATH.stat().st_size > 512 * 1024:
            _trim()
    except Exception:
        pass

"""Stable, non-secret browser fingerprint helpers shared by Cindy and scraping."""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any


FALLBACK_CLIENT_VERSION = "1.13.43299"
FALLBACK_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
)


def _record(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _text(value: Any, fallback: str, maximum: int = 512) -> str:
    if not isinstance(value, str):
        return fallback
    value = value.strip()[:maximum]
    return value or fallback


def _fallback(session_secret: str) -> dict:
    digest = hashlib.sha256(session_secret.encode("utf-8")).digest()
    profiles = (
        {"width": 1366, "height": 768, "deviceScaleFactor": 1.0},
        {"width": 1440, "height": 900, "deviceScaleFactor": 1.0},
        {"width": 1536, "height": 864, "deviceScaleFactor": 1.25},
    )
    major = 134 + (digest[1] % 3)
    return {
        "userAgent": FALLBACK_UA.replace("Chrome/136.0.0.0", f"Chrome/{major}.0.0.0"),
        "userAgentData": {
            "brands": [
                {"brand": "Chromium", "version": str(major)},
                {"brand": "Google Chrome", "version": str(major)},
                {"brand": "Not.A/Brand", "version": "99"},
            ],
            "platform": "Windows",
            "mobile": False,
        },
        "timezone": "UTC",
        "timezoneOffset": 0,
        "locale": "en-US",
        "viewport": profiles[digest[0] % len(profiles)],
        "clientVersion": FALLBACK_CLIENT_VERSION,
    }


def normalise_fingerprint(value: Any, session_secret: str) -> dict:
    """Validate extension data and produce a stable fallback for legacy rows."""
    fallback = _fallback(session_secret)
    source = _record(value)
    ua_data = _record(source.get("userAgentData"))
    viewport = _record(source.get("viewport"))
    ua = _text(source.get("userAgent"), fallback["userAgent"])
    platform = _text(ua_data.get("platform"), fallback["userAgentData"]["platform"], 64)
    timezone = _text(source.get("timezone"), fallback["timezone"], 128)
    locale = _text(source.get("locale"), fallback["locale"], 32).replace("_", "-")
    if not re.fullmatch(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?", locale):
        locale = fallback["locale"]
    if not re.fullmatch(r"[A-Za-z_+\-/]+", timezone):
        timezone = fallback["timezone"]
    if not re.fullmatch(r"[A-Za-z0-9 ._-]+", platform):
        platform = fallback["userAgentData"]["platform"]

    raw_brands = ua_data.get("brands")
    brands = []
    if isinstance(raw_brands, list):
        for entry in raw_brands[:8]:
            item = _record(entry)
            brand = _text(item.get("brand"), "", 64)
            version = _text(item.get("version"), "", 32)
            if re.fullmatch(r"[A-Za-z0-9 .\-/]+", brand) and re.fullmatch(r"[A-Za-z0-9._-]+", version):
                brands.append({"brand": brand, "version": version})
    if not brands:
        brands = fallback["userAgentData"]["brands"]

    def bounded_number(raw: Any, fallback_value: float, minimum: float, maximum: float) -> float:
        try:
            number = float(raw)
        except (TypeError, ValueError):
            return fallback_value
        return number if math.isfinite(number) and minimum <= number <= maximum else fallback_value

    return {
        "userAgent": ua,
        "userAgentData": {"brands": brands, "platform": platform, "mobile": ua_data.get("mobile") is True},
        "timezone": timezone,
        "timezoneOffset": bounded_number(source.get("timezoneOffset"), fallback["timezoneOffset"], -14, 14),
        "locale": locale,
        "viewport": {
            "width": round(bounded_number(viewport.get("width"), fallback["viewport"]["width"], 320, 7680)),
            "height": round(bounded_number(viewport.get("height"), fallback["viewport"]["height"], 320, 4320)),
            "deviceScaleFactor": bounded_number(viewport.get("deviceScaleFactor"), fallback["viewport"]["deviceScaleFactor"], 0.5, 4),
        },
        "clientVersion": _text(source.get("clientVersion"), FALLBACK_CLIENT_VERSION, 64),
    }


def browser_options(fingerprint: dict) -> dict:
    viewport = fingerprint["viewport"]
    return {
        "user_agent": fingerprint["userAgent"],
        "locale": fingerprint["locale"],
        "timezone_id": fingerprint["timezone"],
        "viewport": {"width": viewport["width"], "height": viewport["height"]},
        "device_scale_factor": viewport["deviceScaleFactor"],
        "platform": fingerprint["userAgentData"]["platform"],
    }


def li_track(fingerprint: dict) -> str:
    viewport = fingerprint["viewport"]
    return json.dumps({
        "clientVersion": fingerprint["clientVersion"],
        "mpVersion": fingerprint["clientVersion"],
        "osName": "web",
        "timezoneOffset": fingerprint["timezoneOffset"],
        "timezone": fingerprint["timezone"],
        "deviceFormFactor": "MOBILE" if fingerprint["userAgentData"]["mobile"] else "DESKTOP",
        "mpName": "voyager-web",
        "displayDensity": viewport["deviceScaleFactor"],
        "displayWidth": viewport["width"],
        "displayHeight": viewport["height"],
    }, separators=(",", ":"))

from session_fingerprint import browser_options, li_track, normalise_fingerprint


def test_legacy_session_fallback_is_deterministic():
    first = normalise_fingerprint(None, "test-session-secret")
    second = normalise_fingerprint(None, "test-session-secret")
    assert first == second
    assert browser_options(first)["user_agent"] == first["userAgent"]
    assert li_track(first) == li_track(second)


def test_extension_fingerprint_is_preserved_for_browser_options():
    fingerprint = normalise_fingerprint({
        "userAgent": "Mozilla/5.0 Test Chrome/136.0.0.0",
        "userAgentData": {"brands": [{"brand": "Chromium", "version": "136"}], "platform": "Windows", "mobile": False},
        "timezone": "Asia/Karachi",
        "timezoneOffset": 5,
        "locale": "en-US",
        "viewport": {"width": 1920, "height": 1080, "deviceScaleFactor": 1},
    }, "test-session-secret")
    options = browser_options(fingerprint)
    assert options["timezone_id"] == "Asia/Karachi"
    assert options["viewport"] == {"width": 1920, "height": 1080}
    assert '"timezone":"Asia/Karachi"' in li_track(fingerprint)

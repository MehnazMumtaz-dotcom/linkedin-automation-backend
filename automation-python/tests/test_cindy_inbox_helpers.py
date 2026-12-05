"""Unit tests for the Cindy inbox helpers that do not need LinkedIn or Supabase."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import cindy_inbox as ci  # noqa: E402

VIEWER = "urn:li:fsd_profile:VIEWER123"


def test_viewer_urn_from_mini_profile():
    payload = {"miniProfile": {"entityUrn": "urn:li:fs_miniProfile:VIEWER123", "firstName": "A"}}
    assert ci._profile_urn_from_viewer_payload(payload) == VIEWER


def test_viewer_urn_from_nested_data_and_plain_id():
    assert ci._profile_urn_from_viewer_payload({"data": {"plainId": "VIEWER123"}}) == VIEWER
    assert ci._profile_urn_from_viewer_payload({"data": {"data": {"profileUrn": VIEWER}}}) == VIEWER


def test_viewer_urn_from_included():
    payload = {"data": {}, "included": [{"entityUrn": "urn:li:fs_miniProfile:VIEWER123"}]}
    assert ci._profile_urn_from_viewer_payload(payload) == VIEWER


def test_viewer_urn_missing():
    assert ci._profile_urn_from_viewer_payload({"foo": 1}) is None
    assert ci._profile_urn_from_viewer_payload(None) is None


def test_inbox_url_uses_viewer_not_hardcoded_account():
    url = ci._build_inbox_url(VIEWER)
    assert "VIEWER123" in url
    assert "urn%3Ali%3Afsd_profile%3AVIEWER123" in url
    assert "ACoAAGUt7KsB" not in url


def test_own_message_detection():
    own = {"sender": {"hostIdentityUrn": VIEWER}}
    own_legacy = {"actor": {"hostIdentityUrn": "urn:li:fs_miniProfile:VIEWER123"}}
    other = {"sender": {"hostIdentityUrn": "urn:li:fsd_profile:SOMEONE"}}
    assert ci._is_own_message(own, VIEWER)
    assert ci._is_own_message(own_legacy, VIEWER)
    assert not ci._is_own_message(other, VIEWER)
    assert not ci._is_own_message({}, VIEWER)


def test_system_and_sponsored_threads_are_excluded():
    linkedin_message = {
        "actor": {"participantType": {"member": {"firstName": {"text": "Melissa"}, "lastName": {"text": "from LinkedIn"}}}},
        "body": {"text": "Job alert"},
    }
    sponsored_message = {
        "actor": {"participantType": {"organization": {"name": "Example Corp"}}},
        "body": {"text": "Offer"},
    }
    assert ci._is_system_or_promo({}, linkedin_message, "Melissa from LinkedIn")
    assert ci._is_system_or_promo({"category": "INMAIL_SPONSORED"}, sponsored_message, "Example Corp")


def test_extract_li_at():
    assert ci._extract_li_at('bcookie="v=2"; li_at=AQEDAT123; JSESSIONID="ajax:1"') == "AQEDAT123"
    assert ci._extract_li_at("li_at=abc") == "abc"
    assert ci._extract_li_at("JSESSIONID=x") == ""
    assert ci._extract_li_at("") == ""


def test_suspend_remembers_failed_session():
    ci._state["session_suspended"] = False
    ci._suspend_session("li_at=DEAD; JSESSIONID=x")
    assert ci._state["session_suspended"] is True
    assert ci._state["suspended_li_at"] == "DEAD"
    ci._state["session_suspended"] = False
    ci._state["suspended_li_at"] = None


def test_single_wrapper_handles_empty_and_none():
    class R:
        def __init__(self, data):
            self.data = data

    assert ci._single(R([])).data is None
    assert ci._single(None).data is None
    assert ci._single(R([{"id": 1}, {"id": 2}])).data == {"id": 1}

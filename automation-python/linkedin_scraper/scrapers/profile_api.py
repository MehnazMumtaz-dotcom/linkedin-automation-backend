"""
Fast profile fetch through LinkedIn's own Voyager API, called from inside an
already-logged-in LinkedIn page (same cookies, same origin, csrf-token taken
from the JSESSIONID cookie — exactly what LinkedIn's web app sends).

One request returns name, headline, about, location, experience, education,
skills, certifications, honors, projects and languages. This replaces the
DOM-based PersonScraper, which visits ~15 detail pages and broke when LinkedIn
moved to obfuscated class names.
"""
import sys
from datetime import date
from typing import Any, Dict, List, Optional
from urllib.parse import quote

ACCEPT = "application/vnd.linkedin.normalized+json+2.1"
DECORATIONS = [
    "com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93",
    "com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-35",
]

FETCH_JS = """async ([url, accept]) => {
  const raw = (document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith('JSESSIONID=')) || '').slice(11);
  const csrf = raw.replace(/^"|"$/g, '');
  try {
    const r = await fetch(url, {
      credentials: 'include',
      headers: { 'csrf-token': csrf, 'accept': accept, 'x-restli-protocol-version': '2.0.0', 'x-li-lang': 'en_US' },
    });
    return { status: r.status, text: r.ok ? await r.text() : '' };
  } catch (e) {
    return { status: 0, text: '', error: String(e) };
  }
}"""

MONTHS = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


class ProfileNotFoundError(Exception):
    """The username in the link does not belong to any LinkedIn member."""

    def __init__(self, vanity: str):
        super().__init__(
            f'Profile not found — no LinkedIn member has the username "{vanity}". '
            "Check the link and try again."
        )
        self.vanity = vanity


def _log(msg: str) -> None:
    print(f"[profile-api] {msg}", file=sys.stderr)


async def _fetch(page, url: str):
    """Return (status, parsed JSON or None)."""
    import json
    res = await page.evaluate(FETCH_JS, [url, ACCEPT])
    status = res.get("status")
    if status != 200 or not res.get("text"):
        _log(f"GET {url.split('?')[0].split('/voyager/api/')[-1]} -> {status} {res.get('error', '')}")
        return status, None
    try:
        return status, json.loads(res["text"])
    except ValueError:
        return status, None


async def _get_json(page, url: str) -> Optional[dict]:
    return (await _fetch(page, url))[1]


def _fmt_date(d: Optional[dict]) -> Optional[str]:
    if not d or not d.get("year"):
        return None
    m = d.get("month") or 0
    return f"{MONTHS[m]} {d['year']}" if 0 < m < 13 else str(d["year"])


def _duration(start: Optional[dict], end: Optional[dict]) -> Optional[str]:
    if not start or not start.get("year"):
        return None
    today = date.today()
    ey, em = (end.get("year"), end.get("month") or 12) if end and end.get("year") else (today.year, today.month)
    months = (ey - start["year"]) * 12 + (em - (start.get("month") or 1)) + 1
    if months <= 0:
        return None
    y, m = divmod(months, 12)
    parts = []
    if y:
        parts.append(f"{y} yr{'s' if y > 1 else ''}")
    if m:
        parts.append(f"{m} mo{'s' if m > 1 else ''}")
    return " ".join(parts) or None


def _sort_key(entity: dict):
    dr = entity.get("dateRange") or {}
    s = dr.get("start") or {}
    e = dr.get("end")
    current = 1 if not e else 0
    return (current, s.get("year") or 0, s.get("month") or 0)


def parse_full_profile(doc: dict, vanity: str) -> Optional[Dict[str, Any]]:
    """Turn a normalized FullProfileWithEntities response into the scraper's profile dict."""
    included: List[dict] = doc.get("included") or []
    by_urn = {x.get("entityUrn"): x for x in included if x.get("entityUrn")}

    def of_type(suffix: str) -> List[dict]:
        return [x for x in included if str(x.get("$type", "")).endswith("." + suffix)]

    def collection(urn: Optional[str]) -> List[dict]:
        coll = by_urn.get(urn) if urn else None
        return [by_urn[u] for u in (coll or {}).get("elements", []) if u in by_urn]

    profiles = of_type("Profile")
    profile = next((p for p in profiles if str(p.get("publicIdentifier", "")).lower() == vanity.lower()), None)
    if profile is None:
        # Vanity names can change; the query's own result is the first *element.
        top = ((doc.get("data") or {}).get("*elements") or [None])[0]
        profile = by_urn.get(top) if top else None
    if profile is None:
        return None

    name = " ".join(x for x in [profile.get("firstName"), profile.get("lastName")] if x).strip()

    # Location: geo entity has the readable name.
    location = profile.get("locationName") or ""
    geo_urn = ((profile.get("geoLocation") or {}).get("*geo")) or ((profile.get("geoLocation") or {}).get("geoUrn"))
    if geo_urn and geo_urn in by_urn:
        location = by_urn[geo_urn].get("defaultLocalizedName") or location

    # Experience — ordered via position groups when available, else by date.
    positions: List[dict] = []
    for group in collection(profile.get("*profilePositionGroups")):
        positions.extend(collection(group.get("*profilePositionInPositionGroup")))
    if not positions:
        positions = sorted(of_type("Position"), key=_sort_key, reverse=True)
    experiences = []
    for p in positions:
        dr = p.get("dateRange") or {}
        start, end = dr.get("start"), dr.get("end")
        experiences.append({
            "position_title": p.get("title"),
            "institution_name": p.get("companyName"),
            "linkedin_url": None,
            "from_date": _fmt_date(start),
            "to_date": _fmt_date(end) if end else "Present",
            "duration": _duration(start, end),
            "location": p.get("locationName") or p.get("geoLocationName"),
            "description": p.get("description"),
        })

    educations = []
    edu_entities = collection(profile.get("*profileEducations")) or sorted(of_type("Education"), key=_sort_key, reverse=True)
    for e in edu_entities:
        dr = e.get("dateRange") or {}
        degree = ", ".join(x for x in [e.get("degreeName"), e.get("fieldOfStudy")] if x) or None
        educations.append({
            "institution_name": e.get("schoolName"),
            "degree": degree,
            "linkedin_url": None,
            "from_date": _fmt_date(dr.get("start")),
            "to_date": _fmt_date(dr.get("end")),
            "description": e.get("description") or e.get("activities"),
        })

    skill_entities = collection(profile.get("*profileSkills")) or of_type("Skill")
    skills = [s["name"] for s in skill_entities if s.get("name")]

    accomplishments = []
    for c in of_type("Certification"):
        dr = c.get("dateRange") or {}
        accomplishments.append({
            "category": "certification", "title": c.get("name") or "", "issuer": c.get("authority"),
            "issued_date": _fmt_date(dr.get("start")), "credential_id": c.get("licenseNumber"),
            "credential_url": c.get("url"), "description": None,
        })
    for h in of_type("Honor"):
        accomplishments.append({
            "category": "honor", "title": h.get("title") or "", "issuer": h.get("issuer"),
            "issued_date": _fmt_date(h.get("issuedOn")), "credential_id": None, "credential_url": None,
            "description": h.get("description"),
        })
    for pr in of_type("Project"):
        accomplishments.append({
            "category": "project", "title": pr.get("title") or "", "issuer": None, "issued_date": None,
            "credential_id": None, "credential_url": pr.get("url"), "description": pr.get("description"),
        })
    for lang in of_type("Language"):
        accomplishments.append({
            "category": "language", "title": lang.get("name") or "", "issuer": None, "issued_date": None,
            "credential_id": None, "credential_url": None, "description": lang.get("proficiency"),
        })
    accomplishments = [a for a in accomplishments if a["title"]]

    picture = ""
    vi = ((profile.get("profilePicture") or {}).get("displayImageReference") or {}).get("vectorImage") or {}
    artifacts = sorted(vi.get("artifacts") or [], key=lambda a: a.get("width") or 0)
    if vi.get("rootUrl") and artifacts:
        picture = vi["rootUrl"] + (artifacts[-1].get("fileIdentifyingUrlPathSegment") or "")

    current = next((e for e in experiences if e["to_date"] == "Present"), None)
    return {
        "name": name,
        "headline": profile.get("headline") or "",
        "location": location or "",
        "about": profile.get("summary") or "",
        "current_company": current["institution_name"] if current else None,
        "job_title": current["position_title"] if current else None,
        "company": current["institution_name"] if current else None,
        "open_to_work": False,
        "profile_picture_url": picture,
        "skills": skills,
        "experiences": experiences,
        "educations": educations,
        "accomplishments": accomplishments,
        "interests": [],
        "contacts": [],
        "_profile_urn": profile.get("entityUrn"),
    }


async def _api_is_healthy(page) -> bool:
    status, _ = await _fetch(page, "https://www.linkedin.com/voyager/api/me")
    return status == 200


async def fetch_profile_via_api(page, vanity: str) -> Optional[Dict[str, Any]]:
    """Fetch a full profile using the logged-in page.

    Returns None if the API is unavailable (caller falls back to the page
    scraper). Raises ProfileNotFoundError when LinkedIn says the member does
    not exist, so the caller never builds a result from an error page.
    """
    if not vanity:
        return None
    missing = 0
    for deco in DECORATIONS:
        url = (
            "https://www.linkedin.com/voyager/api/identity/dash/profiles"
            f"?q=memberIdentity&memberIdentity={quote(vanity)}&decorationId={deco}"
        )
        status, doc = await _fetch(page, url)
        if status in (403, 404):
            missing += 1
            continue
        if not doc:
            continue
        parsed = parse_full_profile(doc, vanity)
        if not parsed:
            # 200 but no member in the answer — same as "not found".
            if not (doc.get("data") or {}).get("*elements"):
                missing += 1
            continue
        # Full decoration caps skills at ~20; fetch the full list when it looks capped.
        if len(parsed["skills"]) >= 20 and parsed.get("_profile_urn"):
            sdoc = await _get_json(
                page,
                "https://www.linkedin.com/voyager/api/identity/dash/profileSkills"
                f"?q=viewee&profileUrn={quote(parsed['_profile_urn'])}&count=50",
            )
            if sdoc:
                names = [x.get("name") for x in (sdoc.get("included") or []) if str(x.get("$type", "")).endswith(".Skill") and x.get("name")]
                if len(names) > len(parsed["skills"]):
                    parsed["skills"] = list(dict.fromkeys(names))
        parsed.pop("_profile_urn", None)
        _log(
            f"{vanity}: {parsed['name']!r}, {len(parsed['experiences'])} exp, "
            f"{len(parsed['educations'])} edu, {len(parsed['skills'])} skills"
        )
        return parsed
    # LinkedIn answers 403/404 for unknown usernames. Make sure the API itself
    # works (it would also 403 on a broken session) before calling it "not found".
    if missing and await _api_is_healthy(page):
        _log(f"{vanity}: no such member")
        raise ProfileNotFoundError(vanity)
    return None

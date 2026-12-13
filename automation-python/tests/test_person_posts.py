"""Offline tests for post collection, using the card structure of LinkedIn's 2026 activity feed."""
import pytest
import pytest_asyncio
from playwright.async_api import async_playwright

from api import describe_posts
from linkedin_scraper.scrapers.person_posts import PersonPostsScraper, build_post_url

pytestmark = pytest.mark.unit

# Builds feed cards like LinkedIn does: no permalink in the markup, the post's URN only
# in React's props (as a byte buffer), and further cards mounted after scrolling.
FEED_JS = """
window.makeCard = ({ key, urn, text, reactions = '', comments = '', link = '', owner = 'jane-doe', by = '' }) => {
  const el = document.createElement('div');
  el.setAttribute('role', 'listitem');
  el.setAttribute('componentkey', 'update-card-focus' + key + 'FeedType_CREATOR_PROFILE_ALL_CONTENT_VIEW');
  el.style.minHeight = '400px';
  el.innerHTML = `<a href="https://www.linkedin.com/in/${owner}/">Jane</a><p>2w • </p>
    <button aria-label="Open control menu for post by Jane"></button>
    ${by ? `<a href="https://www.linkedin.com/company/${by}/">${by}</a>` : ''}
    ${text ? `<span data-testid="expandable-text-box">${text}</span>` : '<a href="https://credly.com/x">Design Certificate</a>'}
    ${link ? `<a href="${link}">post</a>` : ''}
    <button aria-label="Reaction button state: no reaction"><span>${reactions}</span></button>
    <button aria-label="Comment"><span>${comments}</span></button>`;
  if (urn) {
    const data = [...JSON.stringify({ updateUrn: urn })].map(c => c.charCodeAt(0));
    el['__reactFiber$test'] = { child: { memoizedProps: {}, child: {
      memoizedProps: { trackingScope: [{ breadcrumb: { content: { type: 'Buffer', data } } }] } } } };
  }
  return el;
};
window.addCards = (cards) => cards.forEach(c => document.querySelector('#feed').append(makeCard(c)));
"""
PAGE = '<html><body><main id="workspace"><section><div id="feed"></div></section></main></body></html>'


def card(n, **extra):
    return {"key": f"key{n}", "urn": f"urn:li:activity:75000000000000{n:05d}", "text": f"Post number {n}",
            "reactions": str(n), "comments": str(n + 100), **extra}


@pytest_asyncio.fixture
async def page():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        tab = await browser.new_page()
        await tab.set_content(PAGE)
        await tab.add_script_tag(content=FEED_JS)
        yield tab
        await browser.close()


def fast(scraper, on_scroll):
    """Replace real scrolling with a callback."""
    scraper._scroll_for_more_posts = on_scroll
    return scraper


async def no_more():
    return None


def test_post_url_keeps_urn_type():
    assert build_post_url("urn:li:ugcPost:7516391842918207488").endswith("/urn:li:ugcPost:7516391842918207488/")
    assert build_post_url("urn:li:share:7468654802508345346").endswith("/urn:li:share:7468654802508345346/")
    assert build_post_url("urn:li:activity:scraped") == ""
    assert build_post_url(None) == ""


async def test_cards_without_permalinks_are_collected(page):
    await page.evaluate("c => addCards(c)", [card(n) for n in range(1, 7)])
    scraper = fast(PersonPostsScraper(page), no_more)
    posts = await scraper._scrape_posts(10, profile_vanity="jane-doe")
    assert [p.text for p in posts] == [f"Post number {n}" for n in range(1, 7)]
    for n, p in enumerate(posts, 1):
        assert p.linkedin_url == f"https://www.linkedin.com/feed/update/urn:li:activity:75000000000000{n:05d}/"
        assert (p.reactions_count, p.comments_count) == (n, n + 100)
    assert scraper.stop_reason == "end"


async def test_scrolls_until_limit(page):
    await page.evaluate("c => addCards(c)", [card(n) for n in range(1, 4)])
    loaded = [3]

    async def load_more():
        start = loaded[0] + 1
        loaded[0] += 3
        await page.evaluate("c => addCards(c)", [card(n) for n in range(start, start + 3)])

    scraper = fast(PersonPostsScraper(page), load_more)
    posts = await scraper._scrape_posts(10, profile_vanity="jane-doe")
    assert [p.text for p in posts] == [f"Post number {n}" for n in range(1, 11)]
    assert scraper.stop_reason == "limit"


async def test_single_permalink_does_not_swallow_the_page(page):
    # One linked post among many used to turn the whole page into that post's card.
    cards = [card(1), card(2), card(3, urn="", link="https://www.linkedin.com/feed/update/urn:li:ugcPost:7452094014465490944/")]
    await page.evaluate("c => addCards(c)", cards)
    posts = await fast(PersonPostsScraper(page), no_more)._scrape_posts(10, profile_vanity="jane-doe")
    assert [(p.text, p.reactions_count) for p in posts] == [("Post number 1", 1), ("Post number 2", 2), ("Post number 3", 3)]
    assert posts[2].linkedin_url == "https://www.linkedin.com/feed/update/urn:li:ugcPost:7452094014465490944/"


async def test_missing_link_stays_missing_and_is_filled_in_later(page):
    await page.evaluate("c => addCards(c)", [card(1), card(2, urn="")])
    scraper = PersonPostsScraper(page)
    posts = await fast(scraper, no_more)._scrape_posts(10, profile_vanity="jane-doe")
    assert [p.linkedin_url != "" for p in posts] == [True, False]

    async def link_appears():
        await page.evaluate("c => document.querySelectorAll('[role=listitem]')[1].replaceWith(makeCard(c))", card(2))

    posts = await fast(scraper, link_appears)._scrape_posts(10, profile_vanity="jane-doe")
    assert len(posts) == 2 and posts[1].urn == card(2)["urn"]


async def test_post_without_caption_uses_attachment_title(page):
    await page.evaluate("c => addCards(c)", [card(1, text="")])
    posts = await fast(PersonPostsScraper(page), no_more)._scrape_posts(1, profile_vanity="jane-doe")
    assert posts[0].text == "Design Certificate"


async def test_other_peoples_cards_are_not_mixed_in(page):
    await page.evaluate("c => addCards(c)", [card(1), card(2, owner="jane-doe-2")])
    posts = await fast(PersonPostsScraper(page), no_more)._scrape_posts(10, profile_vanity="jane-doe")
    assert [p.text for p in posts] == ["Post number 1"]


async def test_reposts_are_skipped_and_scrolling_continues_past_them(page):
    mention = 'Thanks <a href="https://www.linkedin.com/in/someone-else/">Someone</a>'
    await page.evaluate("c => addCards(c)", [card(1, by="acme"), card(2, text=mention), card(3, by="acme")])
    batches = [[card(n, by="acme") for n in range(start, start + 3)] for start in (4, 7, 10)] + [[card(13)]]

    async def load_more():
        if batches:
            await page.evaluate("c => addCards(c)", batches.pop(0))

    scraper = fast(PersonPostsScraper(page, own_posts_only=True), load_more)
    posts = await scraper._scrape_posts(2, profile_vanity="jane-doe")
    assert [p.urn for p in posts] == [card(2)["urn"], card(13)["urn"]]
    assert len(scraper.skipped_reposts) == 11

    everything = await fast(PersonPostsScraper(page), no_more)._scrape_posts(20, profile_vanity="jane-doe")
    assert len(everything) == 13  # the filter is opt-in


def test_status_separates_failure_from_no_posts():
    assert describe_posts(10, 10, "limit")["state"] == "complete"
    assert describe_posts(10, 8, "end")["state"] == "fewer"
    assert "8 posts in total" in describe_posts(10, 8, "end")["message"]
    assert describe_posts(10, 0, "end")["state"] == "fewer"
    assert describe_posts(10, 4, "cap")["state"] == "partial"
    assert describe_posts(10, 0, error="timeout")["state"] == "failed"

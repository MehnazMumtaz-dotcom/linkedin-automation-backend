"""Person Posts scraper for LinkedIn - scrapes posts from a personal profile's activity feed."""

import asyncio
import logging
import re
import random
import sys
from typing import List, Optional
from playwright.async_api import Page

from ..models.post import Post
from ..callbacks import ProgressCallback, SilentCallback
from .base import BaseScraper

logger = logging.getLogger(__name__)

# One post in the 2026 activity feed. Most cards carry no permalink at all, so the
# card itself (not a link inside it) is what identifies "a post is here".
POST_CARD_SELECTOR = '[role="listitem"][componentkey^="update-card-focus"]'

# Everything that counts as "one loaded item" on an activity page.
FEED_ITEM_SELECTOR = (
    POST_CARD_SELECTOR
    + ', a[href*="/feed/update/urn"]'
    + ', [componentkey^="CommentComponentReference_urn:li:comment"]'
)

_POST_URN_RE = re.compile(r'urn:li:(activity|ugcPost|share):(\d{5,})')


def build_post_url(urn: Optional[str]) -> str:
    """Permalink for a post URN, or "" when there is no usable URN.

    The URN type must be kept: activity, ugcPost and share ids are separate number
    spaces, so relabelling a ugcPost id as an activity gives "Post not found".
    """
    m = _POST_URN_RE.search(urn or "")
    return f"https://www.linkedin.com/feed/update/{m.group(0)}/" if m else ""


class PersonPostsScraper(BaseScraper):
    """
    Async scraper for LinkedIn person profile posts/activity feed.
    
    Navigates to a person's recent activity page and extracts their posts
    including text, images, engagement metrics, and dates.
    
    Usage:
        async with BrowserManager(headless=False) as browser:
            await browser.load_session("session.json")
            scraper = PersonPostsScraper(browser.page)
            posts = await scraper.scrape("https://linkedin.com/in/username/", limit=10)
    """
    
    def __init__(self, page: Page, callback: Optional[ProgressCallback] = None, own_posts_only: bool = False):
        """own_posts_only: skip other people's posts that this person merely reposted."""
        super().__init__(page, callback or SilentCallback())
        self.own_posts_only = own_posts_only
        self.skipped_reposts = set()
        # Why the last scrape stopped: "limit", "end" (no more posts) or "cap".
        self.stop_reason = ""
        self._pages_pending = 0
        self._pages_finished = 0

    @staticmethod
    def _is_pagination(request) -> bool:
        return request.url.split('?')[0].endswith('/actions/pagination')

    def _on_request(self, request) -> None:
        if self._is_pagination(request):
            self._pages_pending += 1

    def _on_request_done(self, request) -> None:
        if self._is_pagination(request):
            self._pages_pending = max(0, self._pages_pending - 1)
            self._pages_finished += 1
    
    async def scrape(self, profile_url: str, limit: int = 10, activity_type: str = "all", on_progress=None) -> List[Post]:
        """
        Scrape posts from a LinkedIn person's activity feed.
        
        Args:
            profile_url: LinkedIn profile URL (e.g. https://linkedin.com/in/username/)
            limit: Maximum number of posts to scrape (default: 10)
            activity_type: Type of activity to scrape ("all", "posts", "comments", "shares")
            on_progress: Optional async callback(stage, detail, pct) for real-time progress
            
        Returns:
            List of Post objects with text, images, engagement data
        """
        logger.info(f"Starting person activity scraping: {profile_url} (type: {activity_type})")
        await self.callback.on_start("person_posts", profile_url)
        if on_progress:
            await on_progress("posts_nav", f"Navigating to {activity_type} activity feed", 5)
        
        # Extract the vanity name for author-filtering during extraction
        vanity_match = re.search(r'linkedin\.com/in/([^/?#]+)', profile_url)
        profile_vanity = vanity_match.group(1).strip('/').lower() if vanity_match else ""
        logger.info(f"Profile vanity for filtering: '{profile_vanity}'")
        
        # Follow LinkedIn's "next page" requests: each can be several MB, so a slow one
        # must not be mistaken for the end of the feed.
        self.stop_reason = ""
        self.skipped_reposts = set()
        self._pages_pending = self._pages_finished = 0
        listeners = (("request", self._on_request), ("requestfinished", self._on_request_done),
                     ("requestfailed", self._on_request_done))
        for event, handler in listeners:
            self.page.on(event, handler)
        try:
            # Build the activity/posts URL
            activity_url = self._build_activity_url(profile_url, activity_type)
            await self.navigate_and_wait(activity_url)
            await self.callback.on_progress("Navigated to activity page", 10)
            if on_progress:
                await on_progress("posts_nav", "Activity page loaded", 15)
        
            await self.check_rate_limit()
        
            # Wait for posts to load
            await self._wait_for_posts_to_load(on_progress=on_progress)
            await self.callback.on_progress("Posts loaded", 20)
        
            # Scrape posts with scrolling
            # For comments, the post author is someone else — disable author filtering
            filter_vanity = profile_vanity if activity_type != "comments" else ""
            posts = await self._scrape_posts(limit, profile_vanity=filter_vanity, on_progress=on_progress)
        finally:
            for event, handler in listeners:
                self.page.remove_listener(event, handler)
        await self.callback.on_progress(f"Scraped {len(posts)} items", 100)
        await self.callback.on_complete("person_posts", posts)
        
        logger.info(f"Successfully scraped {len(posts)} items from {profile_url}")
        return posts
    
    def _build_activity_url(self, profile_url: str, activity_type: str = "all") -> str:
        """Build the activity feed URL from a profile URL."""
        profile_url = profile_url.rstrip('/')
        
        # If already pointing to activity page, return as-is
        if '/recent-activity/' in profile_url:
            return profile_url
        
        # Remove trailing sections like /details/experience etc.
        # Keep only the base profile URL
        match = re.match(r'(https?://[^/]+/in/[^/]+)', profile_url)
        if match:
            base_url = match.group(1)
        else:
            base_url = profile_url
        
        return f"{base_url}/recent-activity/{activity_type}/"
    
    async def _wait_for_posts_to_load(self, timeout: int = 30000, on_progress=None) -> None:
        """Wait for the activity feed posts to load on the page."""
        try:
            await self.page.wait_for_load_state('domcontentloaded', timeout=timeout)
        except Exception as e:
            logger.debug(f"DOM load timeout: {e}")

        # Log current URL for debugging
        current_url = self.page.url
        print(f"[posts-debug] Current URL after nav: {current_url}", file=sys.stderr)

        # Fast path: poll cheap selectors (never serialise the whole DOM — activity
        # pages are 10-35 MB and innerHTML alone took tens of seconds).
        quick_js = """() => !!document.querySelector(
            '[componentkey^="update-card-focus"], ' +
            'a[href*="/feed/update/urn"], [componentkey^="CommentComponentReference_urn:li:comment"], ' +
            '[data-urn*="urn:li:activity"], .feed-shared-update-v2, .occludable-update')"""
        for _ in range(16):
            try:
                if await self.page.evaluate(quick_js):
                    print("[posts-debug] Posts present (fast check)", file=sys.stderr)
                    if on_progress:
                        await on_progress("posts_found", "Posts detected", 35)
                    await self.page.wait_for_timeout(random.randint(300, 700))
                    return
            except Exception:
                pass
            await self.page.wait_for_timeout(500)

        # Shortened initial wait for dynamic content (1.5 - 3s)
        await self.page.wait_for_timeout(random.randint(1500, 3000))

        # Reduced from 5 attempts to 3 — posts usually load in 1-2 attempts
        for attempt in range(3):
            if on_progress:
                await on_progress("posts_loading", f"Waiting for posts (attempt {attempt+1}/3)", 20 + attempt * 5)
            await self._trigger_lazy_load()

            # Check multiple indicators for posts
            page_info = await self.page.evaluate('''() => {
                const html = document.body.innerHTML;
                return {
                    hasUrnActivity: html.includes('urn:li:activity:'),
                    hasUrnUgcPost: html.includes('urn:li:ugcPost:'),
                    hasUrnShare: html.includes('urn:li:share:'),
                    hasFeedUpdate: !!document.querySelector('.feed-shared-update-v2'),
                    hasOccludable: !!document.querySelector('.occludable-update'),
                    hasScaffold: !!document.querySelector('[data-id]'),
                    hasDataUrn: !!document.querySelector('[data-urn]'),
                    feedContainerCount: document.querySelectorAll('.feed-shared-update-v2, .occludable-update, [data-urn], [data-id]').length,
                    title: document.title,
                    bodyLen: html.length,
                };
            }''')

            print(f"[posts-debug] Attempt {attempt+1}: {page_info}", file=sys.stderr)

            if (page_info.get('hasUrnActivity') or page_info.get('hasUrnUgcPost') or
                page_info.get('hasUrnShare') or page_info.get('hasFeedUpdate') or
                page_info.get('hasOccludable') or page_info.get('feedContainerCount', 0) > 0):
                logger.debug(f"Posts found after attempt {attempt + 1}")
                if on_progress:
                    await on_progress("posts_found", f"Posts detected on attempt {attempt+1}", 35)
                return

            # Tighter wait between attempts (1.0 - 2.0s instead of 1.8 - 3.5s)
            await self.page.wait_for_timeout(random.randint(1000, 2000))

        logger.warning("Posts may not have loaded fully")
    
    async def _trigger_lazy_load(self) -> None:
        """Scroll the page with human-like variable speed to trigger lazy loading.
        Optimized: fewer steps (4-7 instead of 6-12) with tighter delays."""
        scroll_height = await self.page.evaluate('document.documentElement.scrollHeight')
        steps = random.randint(4, 7)
        current = 0
        for i in range(steps):
            # Variable step size - larger steps to cover ground faster
            step = random.randint(350, 700)
            current = min(current + step, scroll_height)
            await self.page.evaluate(f'window.scrollTo(0, {current})')
            await self.page.wait_for_timeout(random.randint(100, 250))

        # Shorter pause at the bottom (400-900ms instead of 800-1800ms)
        await self.page.wait_for_timeout(random.randint(400, 900))

        # Scroll back up slightly to trigger any "see more" type loading
        await self.page.evaluate(f'window.scrollTo(0, {random.randint(200, 600)})')
        await self.page.wait_for_timeout(random.randint(300, 700))
    
    async def _scrape_posts(self, limit: int, profile_vanity: str = "", on_progress=None) -> List[Post]:
        """Scrape posts with scrolling to load more."""
        posts: List[Post] = []
        index_by_key = {}  # card key / URN -> position in posts
        # Safety net only; the normal exits are "limit reached" and "feed ended".
        max_rounds = limit + 10
        stall_count = 0
        pages_seen = 0  # next-page answers received before the last time the list grew
        self.stop_reason = "cap"

        for round_no in range(1, max_rounds + 1):
            # Click all "...more" buttons to expand full post text. The 2026 layout
            # already carries the full text in [data-testid="expandable-text-box"].
            if not await self.page.locator('[data-testid="expandable-text-box"]').count():
                await self._click_all_see_more_buttons()

            # Skipped reposts count as progress too: the feed is still growing.
            before = len(posts) + len(self.skipped_reposts)
            pages_now = self._pages_finished
            for post in await self._extract_posts_from_page(profile_vanity=profile_vanity):
                keys = [k for k in (post.card_key, post.urn) if k]
                known = next((index_by_key[k] for k in keys if k in index_by_key), None)
                if known is None:
                    if not keys or len(posts) >= limit:
                        continue
                    known = len(posts)
                    posts.append(post)
                elif post.urn and not posts[known].urn:
                    posts[known] = post  # the card's link became available after a later render
                for k in keys:
                    index_by_key[k] = known

            if on_progress:
                pct = min(90, 35 + int((len(posts) / max(limit, 1)) * 55))
                await on_progress("posts_scraping", f"Extracted {len(posts)}/{limit} posts", pct)
            print(f"[posts-progress] {len(posts)}/{limit} posts scraped (round {round_no}/{max_rounds})", file=sys.stderr)

            if len(posts) >= limit:
                self.stop_reason = "limit"
                break

            if len(posts) + len(self.skipped_reposts) > before:
                stall_count = 0
                pages_seen = pages_now
            elif round_no > 1:
                stall_count += 1
                # LinkedIn answering a next-page request with nothing new means the feed
                # ended; without such an answer, be more patient before giving up.
                answered = self._pages_finished > pages_seen
                if stall_count >= (2 if answered else 4):
                    print(f"[posts-progress] No new posts after {stall_count} scrolls — end of feed", file=sys.stderr)
                    self.stop_reason = "end"
                    break

            await self._scroll_for_more_posts()

        return posts

    async def _click_all_see_more_buttons(self) -> None:
        """Click all '...more' / 'see more' buttons on the page to expand truncated posts.
        Optimized: reduced cap from 30 to 15, tighter delays."""
        try:
            # LinkedIn uses multiple selectors for the "see more" button
            see_more_selectors = [
                'button.feed-shared-inline-show-more-text__see-more-less-toggle',
                'button[class*="see-more"]',
                'button:has-text("...more")',
                'button:has-text("see more")',
                'button:has-text("See more")',
            ]
            
            clicked_any = False
            for selector in see_more_selectors:
                try:
                    buttons = self.page.locator(selector)
                    count = await buttons.count()
                    
                    if count > 0:
                        logger.debug(f"Found {count} 'see more' buttons with selector: {selector}")
                        for i in range(min(count, 15)):  # Reduced cap from 30 to 15
                            try:
                                btn = buttons.nth(i)
                                if await btn.is_visible():
                                    await btn.click(timeout=1500)
                                    clicked_any = True
                                    # Tighter pause between clicks (0.1 - 0.4s)
                                    await asyncio.sleep(random.uniform(0.1, 0.4))
                            except Exception:
                                continue
                except Exception:
                    continue
            
            # Only wait if we actually clicked something (0.4 - 0.8s)
            if clicked_any:
                await self.page.wait_for_timeout(random.randint(400, 800))
            logger.debug("Finished clicking 'see more' buttons")
            
        except Exception as e:
            logger.debug(f"Error clicking see more buttons: {e}")
    
    async def _extract_posts_from_page(self, profile_vanity: str = "", target_urn: str = "") -> List[Post]:
        """Extract all visible posts from the current page state using JS.
        
        Uses a multi-strategy approach to handle LinkedIn's evolving DOM:
        1. Try data-urn elements scoped to the main feed
        2. Try feed-shared-update-v2 containers
        3. Try occludable-update containers
        4. Try data-id containers
        5. Fallback: find any containers with activity URNs in innerHTML
        
        Posts are filtered to ensure they belong to the target profile and
        are not navigation elements, sidebars, or recommendations.
        """

        # The JS extraction code — detailed debug version
        posts_data = await self.page.evaluate('''(args) => {
            let [profileVanity, targetUrn] = args;
            const posts = [];
            const seenUrns = new Set();
            const debug = {
                profileVanity: profileVanity,
                targetUrn: targetUrn,
                feedScopeFound: false,
                feedScopeClass: '',
                s1_candidates: 0, s1_added: 0,
                s2_candidates: 0, s2_added: 0,
                s3_candidates: 0, s3_added: 0,
                s4_candidates: 0, s4_added: 0,
                s5_urns_found: 0, s5_candidates: 0, s5_added: 0,
                s6_links: 0, s6_added: 0,
                rejected_nav: 0, rejected_author: 0,
                rejected_no_text: 0, rejected_invalid_urn: 0,
                sample_classes: [],
                total_found: 0
            };

            if (!targetUrn) {
                const currentUrl = decodeURIComponent(window.location.href);
                const typed = currentUrl.match(/(activity|ugcPost|share)[:-](\\d{5,})/);
                if (typed) targetUrn = 'urn:li:' + typed[1] + ':' + typed[2];
                const urlMatch = typed ? null : currentUrl.match(/activity:(\\d{5,})/) ||
                                 currentUrl.match(/posts\\/[^-]*-(\\d{5,})/) ||
                                 currentUrl.match(/(\\d{18,})/);
                if (urlMatch) targetUrn = 'urn:li:activity:' + urlMatch[1];
            }

            // ── Helpers ──────────────────────────────────────────────────────

            function isNavOrSidebar(el) {
                const cls = (el.className || '').toLowerCase();
                const tag = el.tagName ? el.tagName.toLowerCase() : '';
                const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
                if (cls.includes('artdeco-tab') || cls.includes('filter') ||
                    cls.includes('pill') || role === 'tab' || role === 'navigation' ||
                    cls.includes('sidebar') || cls.includes('aside') ||
                    tag === 'nav' || tag === 'aside' || tag === 'header' || tag === 'footer') {
                    return true;
                }
                const txt = (el.innerText || '').trim();
                const NAV_LABELS = ['Posts', 'Comments', 'Videos', 'Images', 'Documents', 'More', 'All activity', 'Articles', 'Show all', 'Home'];
                if (NAV_LABELS.includes(txt)) return true;
                if (txt.length > 0 && txt.length < 50 && (txt.includes('Recent') || txt.includes('Top'))) {
                    if (el.querySelector('select, button')) return true;
                }
                return false;
            }

            function isValidActivityUrn(urn) {
                if (!urn) return false;
                return /urn:li:(?:activity|ugcPost|share):\\d{5,}/.test(urn);
            }

            function getPostAuthorVanity(el) {
                const actorSelectors = [
                    'a[data-tracking-control-name*="actor"]',
                    'a[class*="actor__image"]',
                    'a[class*="update-components-actor__meta-link"]',
                    'a[class*="feed-shared-actor__meta-link"]',
                    '.update-components-actor__container a',
                    '.feed-shared-actor__container a',
                    'a[class*="app-aware-link"][href*="/in/"]'
                ];
                for (const sel of actorSelectors) {
                    try {
                        const actorLink = el.querySelector(sel);
                        if (actorLink) {
                            const href = actorLink.getAttribute('href') || '';
                            const m = href.match(/\\/in\\/([^/?#]+)/);
                            if (m) return m[1].toLowerCase().replace(/\\/$/, '');
                        }
                    } catch(e) {}
                }
                return null;
            }

            function findUrn(el) {
                let node = el;
                for (let i = 0; i < 6 && node; i++) {
                    const urn = node.getAttribute && node.getAttribute('data-urn');
                    if (urn && isValidActivityUrn(urn)) return urn;
                    const dataId = node.getAttribute && node.getAttribute('data-id');
                    if (dataId && isValidActivityUrn(dataId)) return dataId;
                    node = node.parentElement;
                }
                const inner = el.innerHTML || '';
                const m = inner.match(/urn:li:(?:activity|ugcPost|share):(\\d{5,})/);
                if (m) return m[0];
                const links = el.querySelectorAll('a[href*="feed/update"]');
                for (const link of links) {
                    const href = link.getAttribute('href') || '';
                    const hm = href.match(/urn:li:activity:(\\d{5,})/);
                    if (hm) return hm[0];
                }
                return null;
            }

            // Walk UP the DOM from a node to find a "post-like" container
            function walkUpToPostContainer(startEl, maxDepth) {
                let node = startEl;
                for (let i = 0; i < maxDepth && node && node !== document.body; i++) {
                    const cls = (node.className || '').toLowerCase();
                    // A post container usually has these signals
                    if (cls.includes('update') || cls.includes('occludable') ||
                        cls.includes('feed-shared') || cls.includes('scaffold-layout__main') ||
                        node.tagName === 'ARTICLE' ||
                        (node.getAttribute && node.getAttribute('data-urn')) ||
                        (node.getAttribute && node.getAttribute('data-id'))) {
                        return node;
                    }
                    node = node.parentElement;
                }
                // Return 4 levels up from start as best guess
                let up = startEl;
                for (let i = 0; i < 4 && up && up.parentElement; i++) up = up.parentElement;
                return up;
            }

            function extractPostData(el, urn) {
                if (!urn || !isValidActivityUrn(urn)) {
                    debug.rejected_invalid_urn++;
                    return null;
                }
                if (isNavOrSidebar(el)) {
                    debug.rejected_nav++;
                    return null;
                }

                // Author filtering — only skip if we CAN identify the author and it differs
                if (profileVanity) {
                    const author = getPostAuthorVanity(el);
                    if (author && author !== profileVanity.toLowerCase()) {
                        debug.rejected_author++;
                        return null;
                    }
                }

                // ── Text extraction ──────────────────────────────────────────
                let textSegments = [];
                const textSelectors = [
                    '.feed-shared-update-v2__description',
                    '.update-components-text',
                    '.feed-shared-text',
                    '[data-test-id="main-feed-activity-card__commentary"]',
                    '.break-words',
                    '.feed-shared-inline-show-more-text',
                    '.update-components-text__text-view',
                    '.feed-shared-text__text-view',
                    '.update-components-update-v2__commentary',
                    '[class*="update-v2__commentary"]',
                    '[class*="text-view"]',
                    'span[dir="ltr"]',
                    'p'
                ];

                for (const sel of textSelectors) {
                    try {
                        const containers = el.querySelectorAll(sel);
                        containers.forEach(c => {
                            const t = (c.innerText || '').trim();
                            if (t.length > 5 && !textSegments.some(prev => prev.includes(t) || t.includes(prev))) {
                                textSegments.push(t);
                            }
                        });
                    } catch(e) {}
                    if (textSegments.length > 0) break;
                }
                
                let text = textSegments.join('\\n\\n').trim();

                // Fallback: largest text block
                if (!text || text.length < 15) {
                    let maxLen = 0;
                    el.querySelectorAll('div, span, p').forEach(div => {
                        if (isNavOrSidebar(div)) return;
                        const t = (div.innerText || '').trim();
                        if (t.length > maxLen && t.length > 15 &&
                            !t.match(/^(Like|Comment|Repost|Send|Follow|Connect)/i) &&
                            !t.match(/^\\d+\\s*(reaction|comment|repost)/i) &&
                            !t.match(/^\\d+[hdwmy]\\s/) &&
                            !t.includes('followers') &&
                            !t.includes('connections')) {
                            const cls = (div.className || '') + (div.parentElement?.className || '');
                            if (!cls.includes('actor') && !cls.includes('header') &&
                                !cls.includes('cta') && !cls.includes('follow') &&
                                !cls.includes('action')) {
                                text = t;
                                maxLen = t.length;
                            }
                        }
                    });
                }

                if (!text || text.length < 15) {
                    debug.rejected_no_text++;
                    return null;
                }

                // ── Time ─────────────────────────────────────────────────────
                const timeEl = el.querySelector(
                    'time, [class*="actor__sub-description"], ' +
                    '[class*="update-components-actor__sub-description"], ' +
                    '[class*="feed-shared-actor__sub-description"], ' +
                    'span[class*="visually-hidden"]'
                );
                const timeText = timeEl ? (timeEl.getAttribute('datetime') || timeEl.innerText || '') : '';

                // ── Counts ────────────────────────────────────────────────────
                const reactionsEl = el.querySelector(
                    'button[aria-label*="reaction"], [class*="social-details-social-counts__reactions"], ' +
                    'span[class*="reactions-count"]'
                );
                const commentsEl = el.querySelector(
                    'button[aria-label*="comment"], [class*="social-details-social-counts__comments"]'
                );
                const repostsEl = el.querySelector(
                    'button[aria-label*="repost"], [class*="social-details-social-counts__reposts"]'
                );

                // ── Images ────────────────────────────────────────────────────
                const images = [];
                el.querySelectorAll('img[src*="media"], img[src*="dms.licdn"], img[src*="media-exp"]').forEach(img => {
                    if (img.src && !img.src.includes('profile') && !img.src.includes('logo') &&
                        !img.src.includes('static') && !img.src.includes('sprite') &&
                        !img.src.includes('ghost') && img.naturalWidth > 50) {
                        images.push(img.src);
                    }
                });

                // ── Video ─────────────────────────────────────────────────────
                const videoEl = el.querySelector('video source, video[src], [data-sources]');
                const videoUrl = videoEl ? (videoEl.getAttribute('src') || videoEl.getAttribute('data-src') || null) : null;

                // ── Article link ──────────────────────────────────────────────
                let articleUrl = null;
                const articleEl = el.querySelector(
                    'a[class*="feed-shared-article"], a[class*="update-components-article"], ' +
                    'a[data-tracking-control-name*="article"], a[class*="app-aware-link"][href*="http"]'
                );
                if (articleEl) {
                    const href = articleEl.getAttribute('href') || '';
                    if (href && !href.includes('linkedin.com/in/') && !href.includes('/feed/') &&
                        !href.includes('/in/')) {
                        articleUrl = href;
                    }
                }

                return {
                    urn, text: text.substring(0, 10000), timeText,
                    reactions: reactionsEl ? reactionsEl.innerText : '',
                    comments: commentsEl ? commentsEl.innerText : '',
                    reposts: repostsEl ? repostsEl.innerText : '',
                    images, videoUrl, articleUrl
                };
            }

            // ── Scope: prefer main feed area to avoid sidebars ───────────────
            // Order matters — pick the most specific first
            const FEED_SCOPE_SELECTORS = [
                '.scaffold-finite-scroll__content',
                'main .core-rail',
                '.profile-creator-shared-feed-update__container',
                '[class*="profile-creator-shared-feed"]',
                'main section',
                'main',
            ];
            let feedScope = null;
            for (const sel of FEED_SCOPE_SELECTORS) {
                feedScope = document.querySelector(sel);
                if (feedScope) {
                    debug.feedScopeFound = true;
                    debug.feedScopeClass = sel + ' → ' + (feedScope.className || '').substring(0, 60);
                    break;
                }
            }
            if (!feedScope) feedScope = document.body;

            // Collect sample classes for diagnostics
            const sampleEls = document.querySelectorAll('[class]');
            for (let i = 0; i < Math.min(sampleEls.length, 300); i++) {
                const cls = (sampleEls[i].className || '').toString().trim();
                if (cls.includes('update') || cls.includes('feed') || cls.includes('occludable') ||
                    cls.includes('scaffold') || cls.includes('activity')) {
                    if (!debug.sample_classes.includes(cls.substring(0, 80))) {
                        debug.sample_classes.push(cls.substring(0, 80));
                        if (debug.sample_classes.length >= 10) break;
                    }
                }
            }

            // == Strategy 0: LinkedIn's 2026 server-driven layout ==
            // Class names are obfuscated and data-urn is gone. Each post card holds
            // exactly one "/feed/update/urn:li:activity:N" link and its body lives in
            // [data-testid="expandable-text-box"] (full text is already in the DOM).
            debug.s0_links = 0; debug.s0_added = 0; debug.sc_found = 0; debug.sc_added = 0;
            const commentsPage = window.location.href.match(/\\/in\\/([^/?#]+)\\/recent-activity\\/comments/);
            if (commentsPage) {
                // == Strategy C: the person's own comments (2026 layout) ==
                // Each comment is [componentkey^="CommentComponentReference_urn:li:comment:..."];
                // the first /in/ link inside it is the comment author.
                const me = decodeURIComponent(commentsPage[1]).toLowerCase();
                const comps = [...document.querySelectorAll('[componentkey^="CommentComponentReference_urn:li:comment"]')];
                debug.sc_found = comps.length;
                for (const comp of comps) {
                    const urn = (comp.getAttribute('componentkey') || '').replace('CommentComponentReference_', '');
                    if (!urn || seenUrns.has(urn)) continue;
                    const author = comp.querySelector('a[href*="/in/"]');
                    const ah = author ? (author.getAttribute('href') || '').toLowerCase() : '';
                    if (!ah.includes('/in/' + me)) { debug.rejected_author++; continue; }
                    // The comment's own text box (not one from a nested reply component).
                    const box = [...comp.querySelectorAll('[data-testid="expandable-text-box"]')]
                        .find(b => b.closest('[componentkey^="CommentComponentReference_urn:li:comment"]') === comp);
                    const text = box ? (box.innerText || box.textContent || '').trim() : '';
                    if (!text) { debug.rejected_no_text++; continue; }
                    seenUrns.add(urn);
                    let timeText = '';
                    const w = document.createTreeWalker(comp, NodeFilter.SHOW_TEXT);
                    let n;
                    while ((n = w.nextNode())) {
                        const t = (n.textContent || '').trim();
                        if (/^\\d+\\s*(?:mo|yr|[smhdwy])\\b/i.test(t)) { timeText = t; break; }
                    }
                    posts.push({ urn, text: text.substring(0, 5000), timeText, reactions: '', comments: '', reposts: '', images: [], videoUrl: null, articleUrl: null });
                    debug.sc_added++;
                }
            }
            if (!commentsPage) {
                const POST_LINK = 'a[href*="/feed/update/urn"], a[href*="/feed/update/urn%3A"]';
                const idOf = (a) => {
                    let h = a.getAttribute('href') || '';
                    try { h = decodeURIComponent(h); } catch (e) {}
                    const m = h.match(/urn:li:(activity|ugcPost|share):(\\d{5,})/);
                    return m ? m : null;
                };
                const distinctIds = (root) => {
                    const s = new Set();
                    root.querySelectorAll(POST_LINK).forEach(a => { const m = idOf(a); if (m) s.add(m[2]); });
                    return s.size;
                };
                const leafTexts = (root) => {
                    const out = [];
                    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                    let n;
                    while ((n = w.nextNode())) {
                        const t = (n.textContent || '').replace(/\\s+/g, ' ').trim();
                        if (t && t.length < 80) out.push(t);
                    }
                    return out;
                };
                const num = (s) => {
                    if (!s) return '';
                    const m = s.replace(/,/g, '').match(/(\\d+(?:\\.\\d+)?)\\s*([KkMm])?/);
                    if (!m) return '';
                    let n = parseFloat(m[1]);
                    if (m[2]) n *= (m[2].toLowerCase() === 'k' ? 1000 : 1000000);
                    return String(Math.round(n));
                };
                // LinkedIn's own id for a card, from the data React rendered it with: the
                // "update served" tracking record. The outermost record is the card itself.
                const bytesToText = (c) => {
                    if (!c) return '';
                    if (typeof c === 'string') return c;
                    const d = c.data || c;
                    return Array.from(Array.isArray(d) ? d : Object.values(d), x => String.fromCharCode(x)).join('');
                };
                const urnFromReact = (card) => {
                    const fk = Object.keys(card).find(k => k.startsWith('__reactFiber$'));
                    if (!fk || !card[fk]) return '';
                    let level = [card[fk].child], visited = 0;
                    while (level.length && visited < 20000) {
                        const next = [];
                        for (let f of level) {
                            for (; f; f = f.sibling) {
                                visited++;
                                const p = f.memoizedProps;
                                if (p && typeof p === 'object') {
                                    const scope = p.trackingScope || (p.viewTrackingSpecs && p.viewTrackingSpecs.trackingScope);
                                    for (const t of (Array.isArray(scope) ? scope : [])) {
                                        let txt = '';
                                        try { txt = bytesToText(t && t.breadcrumb && t.breadcrumb.content); } catch (e) {}
                                        const m = txt.match(/"updateUrn":"(urn:li:(?:activity|ugcPost|share):\\d{5,})"/);
                                        if (m) return m[1];
                                    }
                                }
                                if (f.child) next.push(f.child);
                            }
                        }
                        level = next;
                    }
                    return '';
                };
                // Permalink fallback. Two different posts linked in one card is ambiguous: no link.
                const urnFromLinks = (card) => {
                    const ids = new Set([...card.querySelectorAll(POST_LINK)].map(idOf).filter(Boolean).map(m => m[0]));
                    return ids.size === 1 ? [...ids][0] : '';
                };

                const CARD_KEY = 'update-card-focus';
                let cards = [...document.querySelectorAll('[role="listitem"][componentkey^="' + CARD_KEY + '"]')];
                debug.cards = cards.length;
                debug.no_urn = 0;
                const links = [...document.querySelectorAll(POST_LINK)];
                debug.s0_links = links.length;
                if (!cards.length) {
                    // Layout without card markers: grow each permalink to its own card, never
                    // past the point where a second post (or the page shell) is included.
                    const MENU = '[aria-label^="Open control menu for post"]';
                    cards = [...new Set(links.filter(idOf).map(link => {
                        let card = link;
                        while (card.parentElement && !['BODY', 'MAIN'].includes(card.parentElement.tagName) &&
                               distinctIds(card.parentElement) <= 1 &&
                               card.parentElement.querySelectorAll(MENU).length <= 1) {
                            card = card.parentElement;
                        }
                        return card;
                    }))];
                }
                const dec = (v) => { try { return decodeURIComponent(v).toLowerCase(); } catch (e) { return v.toLowerCase(); } };
                const landed = window.location.pathname.match(/\\/in\\/([^/]+)/);
                // The page's own name too: LinkedIn redirects old profile names to the new one.
                const owners = [profileVanity, landed && landed[1]].filter(Boolean).map(v => '/in/' + dec(v));
                for (const card of cards) {
                    const cardKey = (card.getAttribute('componentkey') || '').startsWith(CARD_KEY)
                        ? card.getAttribute('componentkey').slice(CARD_KEY.length).replace(/FeedType_.*$/, '') : '';
                    const urn = urnFromReact(card) || urnFromLinks(card);
                    if (urn && seenUrns.has(urn)) continue;
                    if (!urn && !cardKey) continue;

                    const box = [...card.querySelectorAll('[data-testid="expandable-text-box"]')]
                        .find(b => !b.closest('[componentkey^="CommentComponentReference_"]'));
                    let text = box ? ((box.innerText || box.textContent || '').trim()) : '';
                    if (!text && cardKey) {
                        // Posts without a caption (certificate, shared link): use the attachment's title.
                        text = [...card.querySelectorAll('a[href]')]
                            .filter(a => !/\\/in\\/|\\/company\\//.test(a.getAttribute('href')) && !a.hasAttribute('aria-label') && !a.hasAttribute('aria-labelledby'))
                            .map(a => (a.innerText || '').trim().split('\\n')[0])
                            .find(t => t.length > 5) || '';
                    }
                    if (!text && !cardKey) { debug.rejected_no_text++; continue; }

                    if (profileVanity) {
                        const inLinks = [...card.querySelectorAll('a[href*="/in/"]')].map(a => dec(a.getAttribute('href') || '') + '/');
                        if (inLinks.length && !inLinks.some(h => owners.some(o => h.includes(o + '/') || h.includes(o + '?')))) {
                            debug.rejected_author++;
                            continue;
                        }
                    }
                    if (urn) seenUrns.add(urn); else debug.no_urn++;

                    // A plain repost names the original author above the text. Someone quoted or
                    // mentioned in the person's own post only appears inside or below the text.
                    let isRepost = false;
                    if (owners.length) {
                        const isOwner = (a) => { const h = dec(a.getAttribute('href') || '') + '/'; return owners.some(o => h.includes(o + '/') || h.includes(o + '?')); };
                        const actors = [...card.querySelectorAll('a[href*="/in/"], a[href*="/company/"], a[href*="/school/"], a[href*="/showcase/"]')];
                        if (box) {
                            isRepost = actors.some(a => !isOwner(a) && !!(a.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING));
                        } else {
                            // No text to compare with: the post menu is labelled with the author's name.
                            const menu = card.querySelector('[aria-label^="Open control menu for post by "]');
                            const name = menu ? menu.getAttribute('aria-label').replace('Open control menu for post by ', '').trim() : '';
                            isRepost = !!name && !actors.some(a => isOwner(a) && (a.innerText || '').trim().startsWith(name));
                        }
                    }

                    const leaves = leafTexts(card);
                    const timeText = leaves.find(t => /^\\d+\\s*(?:mo|yr|[smhdwy])\\b/i.test(t)) || '';
                    const pick = (re) => { const t = leaves.find(x => re.test(x)); return t ? num(t) : ''; };
                    let comments = pick(/^[\\d,.]+[KkMm]?\\s+comments?$/i);
                    let reposts = pick(/^[\\d,.]+[KkMm]?\\s+reposts?$/i);
                    let reactions = pick(/^[\\d,.]+[KkMm]?\\s+reactions?$/i);
                    // Newer variant: bare numbers inside the Reaction / Comment / Repost buttons.
                    {
                        const w2 = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
                        let tn;
                        while ((tn = w2.nextNode())) {
                            const t = (tn.textContent || '').trim();
                            if (!/^[\\d,.]+[KkMm]?$/.test(t)) continue;
                            const lab = ((tn.parentElement && tn.parentElement.closest('[aria-label]')) || { getAttribute: () => '' }).getAttribute('aria-label') || '';
                            if (!reactions && /^reaction button/i.test(lab)) reactions = num(t);
                            else if (!comments && /^comment/i.test(lab)) comments = num(t);
                            else if (!reposts && /^repost/i.test(lab)) reposts = num(t);
                        }
                    }
                    card.querySelectorAll('[aria-label]').forEach(e => {
                        const a = e.getAttribute('aria-label') || '';
                        if (!comments && /^[\\d,.]+[KkMm]?\\s+comments?/i.test(a)) comments = num(a);
                        if (!reposts && /^[\\d,.]+[KkMm]?\\s+reposts?/i.test(a)) reposts = num(a);
                    });

                    const images = [...card.querySelectorAll('img')]
                        .map(i => i.getAttribute('src') || '')
                        .filter(s => s.startsWith('http') && !/profile-displayphoto|profile-framedphoto|company-logo|ghost|static\\.licdn/.test(s));
                    const video = card.querySelector('video');
                    const videoSrc = video ? (video.getAttribute('src') || (video.querySelector('source') || {}).src || '') : '';
                    const article = card.querySelector('a[href*="/pulse/"]');

                    posts.push({
                        urn,
                        cardKey,
                        isRepost,
                        text: text.substring(0, 10000),
                        timeText,
                        reactions,
                        comments,
                        reposts,
                        images: [...new Set(images)].slice(0, 10),
                        videoUrl: videoSrc && !videoSrc.startsWith('blob:') ? videoSrc : null,
                        articleUrl: article ? article.getAttribute('href') : null,
                    });
                    debug.s0_added++;
                }
            }

            // On the comments page only Strategy C applies; the legacy strategies
            // would serialise a 30+ MB DOM and pick up other people's posts.
            // With post cards on the page, Strategy 0 is authoritative: the legacy text scans
            // below could pair one post's text with another post's id.
            if (commentsPage || debug.cards) {
                debug.total_found = posts.length;
                return { posts, debug };
            }

            // == Strategy 1: data-urn with valid activity URN ==
            const s1Els = feedScope.querySelectorAll('[data-urn]');
            debug.s1_candidates = s1Els.length;
            s1Els.forEach(el => {
                const urn = el.getAttribute('data-urn');
                if (!urn || !isValidActivityUrn(urn) || seenUrns.has(urn)) return;
                seenUrns.add(urn);
                const data = extractPostData(el, urn);
                if (data) { posts.push(data); debug.s1_added++; }
            });

            // == Strategy 2: .feed-shared-update-v2 ==
            if (posts.length === 0) {
                const s2Els = feedScope.querySelectorAll('.feed-shared-update-v2');
                debug.s2_candidates = s2Els.length;
                s2Els.forEach(el => {
                    const urn = findUrn(el);
                    if (!urn || seenUrns.has(urn)) return;
                    seenUrns.add(urn);
                    const data = extractPostData(el, urn);
                    if (data) { posts.push(data); debug.s2_added++; }
                });
            }

            // == Strategy 3: .occludable-update ==
            if (posts.length === 0) {
                const s3Els = feedScope.querySelectorAll('.occludable-update');
                debug.s3_candidates = s3Els.length;
                s3Els.forEach(el => {
                    const urn = findUrn(el);
                    if (!urn || seenUrns.has(urn)) return;
                    seenUrns.add(urn);
                    const data = extractPostData(el, urn);
                    if (data) { posts.push(data); debug.s3_added++; }
                });
            }

            // == Strategy 4: [data-id] with valid activity URN ==
            if (posts.length === 0) {
                const s4Els = feedScope.querySelectorAll('[data-id]');
                debug.s4_candidates = s4Els.length;
                s4Els.forEach(el => {
                    const urn = el.getAttribute('data-id');
                    if (!urn || !isValidActivityUrn(urn) || seenUrns.has(urn)) return;
                    seenUrns.add(urn);
                    const data = extractPostData(el, urn);
                    if (data) { posts.push(data); debug.s4_added++; }
                });
            }

            // == Strategy 5: scan innerHTML for activity URNs, find enclosing container ==
            if (posts.length === 0) {
                const urnRegex = /urn:li:(?:activity|ugcPost|share):(\\d{5,})/g;
                const allMatches = [...feedScope.innerHTML.matchAll(urnRegex)];
                let uniqueUrns = [...new Set(allMatches.map(m => m[0]))];
                
                if (targetUrn && !uniqueUrns.includes(targetUrn)) {
                    uniqueUrns.unshift(targetUrn);
                }
                
                debug.s5_urns_found = uniqueUrns.length;
                const CAND_SEL =
                    'article, div[class*="update"], div[class*="occludable"], div[class*="feed-shared"], ' +
                    'div[class*="activity"], li, div[class*="entity"], div[class*="main-content"]';
                const s5Cands = [...feedScope.querySelectorAll(CAND_SEL)];
                
                if (s5Cands.length === 0 && feedScope.tagName === 'MAIN') {
                    s5Cands.push(feedScope);
                }

                debug.s5_candidates = s5Cands.length;
                for (const urn of uniqueUrns) {
                    if (seenUrns.has(urn)) continue;
                    seenUrns.add(urn);
                    for (const cand of s5Cands) {
                        const html = (cand.innerHTML || '');
                        const hasUrnAttr = cand.getAttribute && (cand.getAttribute('data-urn') === urn || cand.getAttribute('data-activity-urn') === urn);
                        if (html.includes(urn) || hasUrnAttr) {
                            const data = extractPostData(cand, urn);
                            if (data) { posts.push(data); debug.s5_added++; break; }
                        }
                    }
                }
            }

            // == Strategy 6: find <a href="...feed/update/..."> links, walk UP to container ==
            if (posts.length === 0) {
                const feedLinks = document.querySelectorAll('a[href*="feed/update/"]');
                debug.s6_links = feedLinks.length;
                for (const link of feedLinks) {
                    const href = link.getAttribute('href') || '';
                    const m = href.match(/urn:li:activity:(\\d{5,})/);
                    if (!m) continue;
                    const urn = 'urn:li:activity:' + m[1];
                    if (seenUrns.has(urn)) continue;
                    seenUrns.add(urn);
                    const container = walkUpToPostContainer(link, 10);
                    if (container) {
                        const data = extractPostData(container, urn);
                        if (data) { posts.push(data); debug.s6_added++; }
                    }
                }
            }

            // == Strategy 7: Fallback for direct post pages (take largest content from main) ==
            if (posts.length === 0 && window.location.href.includes('/posts/')) {
                debug.s7_direct_post = true;
                const mainEl = document.querySelector('main');
                if (mainEl) {
                    const data = extractPostData(mainEl, targetUrn);
                    if (data) {
                        posts.push(data);
                        debug.s7_added = 1;
                    }
                }
            }

            debug.total_found = posts.length;
            return { posts, debug };
        }''', [profile_vanity, target_urn])

        debug_info = posts_data.get('debug', {})
        raw_posts = posts_data.get('posts', [])
        print(
            f"[posts-debug] Extraction result: "
            f"scope='{debug_info.get('feedScopeClass', 'N/A')}' | "
            f"SC={debug_info.get('sc_found', 0)}f/{debug_info.get('sc_added', 0)}a | "
            f"S0={debug_info.get('cards', 0)}cards/{debug_info.get('s0_links', 0)}l/{debug_info.get('s0_added', 0)}a/"
            f"{debug_info.get('no_urn', 0)}nolink | "
            f"S1={debug_info.get('s1_candidates', 0)}cands/{debug_info.get('s1_added', 0)}added | "
            f"S2={debug_info.get('s2_candidates', 0)}cands/{debug_info.get('s2_added', 0)}added | "
            f"S3={debug_info.get('s3_candidates', 0)}cands/{debug_info.get('s3_added', 0)}added | "
            f"S4={debug_info.get('s4_candidates', 0)}cands/{debug_info.get('s4_added', 0)}added | "
            f"S5={debug_info.get('s5_urns_found', 0)}u/{debug_info.get('s5_candidates', 0)}c/{debug_info.get('s5_added', 0)}a | "
            f"S6={debug_info.get('s6_links', 0)}l/{debug_info.get('s6_added', 0)}a | "
            f"S7={debug_info.get('s7_added', 0)}a | "
            f"rejected: nav={debug_info.get('rejected_nav', 0)} author={debug_info.get('rejected_author', 0)} "
            f"no_text={debug_info.get('rejected_no_text', 0)} invalid_urn={debug_info.get('rejected_invalid_urn', 0)} | "
            f"total={len(raw_posts)}",
            file=sys.stderr
        )
        if debug_info.get('sample_classes'):
            print(f"[posts-debug] sample classes: {debug_info['sample_classes']}", file=sys.stderr)

        result: List[Post] = []
        for data in raw_posts:
            urn = data.get('urn', '')
            # Truncating in JS can cut an emoji in half, which is not valid UTF-8.
            text = data['text'].encode('utf-8', 'ignore').decode('utf-8')
            cm = re.match(r'urn:li:comment:\((activity|ugcPost|share):(\d+),', urn)
            if cm:
                # A comment: keep its own URN (unique per comment), link to the parent post.
                result.append(Post(
                    linkedin_url=f"https://www.linkedin.com/feed/update/urn:li:{cm.group(1)}:{cm.group(2)}/",
                    urn=urn,
                    text=text,
                    posted_date=self._extract_time_from_text(data.get('timeText', '')),
                ))
                continue

            if self.own_posts_only and data.get('isRepost'):
                self.skipped_reposts.add(data.get('cardKey') or urn)
                continue

            m = _POST_URN_RE.search(urn)
            post = Post(
                linkedin_url=build_post_url(urn),
                urn=m.group(0) if m else "",
                card_key=data.get('cardKey') or None,
                text=text,
                posted_date=self._extract_time_from_text(data.get('timeText', '')),
                reactions_count=self._parse_count(data.get('reactions', '')),
                comments_count=self._parse_count(data.get('comments', '')),
                reposts_count=self._parse_count(data.get('reposts', '')),
                image_urls=data.get('images', []),
                video_url=data.get('videoUrl'),
                article_url=data.get('articleUrl')
            )
            result.append(post)

        return result
    
    def _extract_time_from_text(self, text: str) -> Optional[str]:
        """Extract relative time from time element text."""
        if not text:
            return None
        # Match patterns like "2d", "1w", "3 hours ago", "1 month ago"
        match = re.search(
            r'(\d+\s*(?:mo|yr)s?\b|\d+[hdwmy]\b|\d+\s*(?:hour|day|week|month|year)s?\s*ago)',
            text, re.IGNORECASE
        )
        if match:
            return match.group(1).strip()
        # Fall back to first part before bullet
        parts = text.split('\u2022')
        if parts:
            return parts[0].strip()
        return None
    
    def _parse_count(self, text: str) -> Optional[int]:
        """Parse engagement count from text like '1,234' or '5 comments'."""
        if not text:
            return None
        try:
            numbers = re.findall(r'[\d,]+', text.replace(',', ''))
            if numbers:
                return int(numbers[0])
        except:
            pass
        return None
    
    async def _scroll_for_more_posts(self) -> None:
        """Load the next batch of posts/comments.

        2026 layout: the list scrolls inside <main id="workspace"> and the next page
        comes from a "Show more" button; new cards only mount once scrolled into view.
        So: click "Show more" if present, then keep nudging the last card into view and
        poll until new items render (instead of fixed multi-second sleeps).
        """
        scroll_js = '''(sel) => {
            const els = document.querySelectorAll(sel);
            if (els.length) els[els.length - 1].scrollIntoView({ block: 'end' });
            for (const sc of [document.querySelector('main#workspace'), document.scrollingElement]) {
                if (sc && sc.scrollHeight > sc.clientHeight) sc.scrollTop = sc.scrollHeight;
            }
        }'''
        count_js = """(sel) => new Set([...document.querySelectorAll(sel)]
            .map(e => e.getAttribute('componentkey') || e.getAttribute('href'))).size"""
        try:
            before = await self.page.evaluate(count_js, FEED_ITEM_SELECTOR)
            # Click the list's "Show more" via JS: Playwright's actionability checks
            # time out on this button (it sits under a sticky footer), which left
            # pagination to slow infinite-scroll.
            try:
                await self.page.evaluate("""() => {
                    // On post feeds only the feed's own button counts: "Show more" also
                    // appears on the unrelated "people you may know" box.
                    const feed = document.querySelector('[componentkey^="container-update-list"]');
                    const bs = [...(feed || document).querySelectorAll(feed ? 'button' : 'main button')]
                        .filter(b => /^show more( results)?$/i.test((b.innerText || '').trim()) && !b.disabled);
                    const b = bs.pop();
                    if (!b) return false;
                    b.scrollIntoView({ block: 'center' });
                    b.click();
                    return true;
                }""")
            except Exception:
                pass

            await self.page.evaluate(scroll_js, FEED_ITEM_SELECTOR)
            if random.random() < 0.5:
                await self.page.keyboard.press('End')

            # Poll up to ~6s for new items, re-nudging the last card into view — longer
            # while LinkedIn is still sending the next page.
            for i in range(90):
                if i >= 12 and not self._pages_pending:
                    break
                await self.page.wait_for_timeout(random.randint(400, 600))
                if await self.page.evaluate(count_js, FEED_ITEM_SELECTOR) > before:
                    await self.page.wait_for_timeout(300)
                    return
                await self.page.evaluate(scroll_js, FEED_ITEM_SELECTOR)
        except Exception as e:
            logger.debug(f"Error scrolling: {e}")

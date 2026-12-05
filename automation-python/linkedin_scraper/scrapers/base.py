"""Base scraper with common scraping functionality."""

import asyncio
import hashlib
import logging
from typing import Optional
from playwright.async_api import Page, TimeoutError as PlaywrightTimeoutError

from ..callbacks import ProgressCallback, SilentCallback
from ..core import (
    is_logged_in,
    detect_rate_limit,
    scroll_to_bottom,
    scroll_to_half,
    click_see_more_buttons,
    handle_modal_close,
    extract_text_safe,
    retry_async,
)
from ..core.exceptions import AuthenticationError, ScrapingError
from linkedin_audit import audit_linkedin_request

logger = logging.getLogger(__name__)


async def _session_hash(page: Page) -> Optional[str]:
    """Return a redacted li_at identifier without logging or retaining its value."""
    try:
        cookies = await page.context.cookies("https://www.linkedin.com/")
        value = next((cookie.get("value") for cookie in cookies if cookie.get("name") == "li_at"), None)
        return hashlib.sha256(value.encode("utf-8")).hexdigest()[:8] if value else None
    except Exception:
        return None


class BaseScraper:
    """Base class with common scraping functionality."""
    
    def __init__(self, page: Page, callback: Optional[ProgressCallback] = None):
        """
        Initialize base scraper.
        
        Args:
            page: Playwright page object
            callback: Progress callback (defaults to SilentCallback)
        """
        self.page = page
        self.callback = callback or SilentCallback()
    
    async def ensure_logged_in(self) -> None:
        """
        Verify user is authenticated.
        
        Raises:
            AuthenticationError: If not logged in
        """
        if not await is_logged_in(self.page):
            raise AuthenticationError(
                "Not logged in. Please authenticate before scraping."
            )
    
    async def check_rate_limit(self) -> None:
        """
        Check for rate limiting.
        
        Raises:
            RateLimitError: If rate limiting is detected
        """
        await detect_rate_limit(self.page)
    
    async def scroll_page_to_bottom(self, pause_time: float = 1.0, max_scrolls: int = 10) -> None:
        """
        Scroll to bottom of page with pauses.
        
        Args:
            pause_time: Time to pause between scrolls
            max_scrolls: Maximum number of scroll attempts
        """
        await scroll_to_bottom(self.page, pause_time, max_scrolls)
    
    async def scroll_page_to_half(self) -> None:
        """Scroll to middle of page."""
        await scroll_to_half(self.page)
    
    async def scroll_element_into_view(self, selector: str) -> None:
        """
        Scroll element into view.
        
        Args:
            selector: CSS selector of element
        """
        try:
            element = self.page.locator(selector).first
            await element.scroll_into_view_if_needed()
        except Exception as e:
            logger.debug(f"Could not scroll element into view: {selector} - {e}")
    
    async def click_all_see_more_buttons(self, max_attempts: int = 10) -> int:
        """
        Click all 'Show more' / 'See more' buttons.
        
        Args:
            max_attempts: Maximum number of buttons to click
            
        Returns:
            Number of buttons clicked
        """
        return await click_see_more_buttons(self.page, max_attempts)
    
    async def close_modals(self) -> bool:
        """
        Close any popup modals.
        
        Returns:
            True if a modal was closed
        """
        return await handle_modal_close(self.page)
    
    async def safe_extract_text(self, selector: str, default: str = "", timeout: float = 2000) -> str:
        """
        Safely extract text from element.
        
        Args:
            selector: CSS selector
            default: Default value if not found
            timeout: Timeout in milliseconds
            
        Returns:
            Extracted text or default
        """
        return await extract_text_safe(self.page, selector, default, timeout)
    
    @retry_async(max_attempts=3, backoff=2.0, exceptions=(PlaywrightTimeoutError,))
    async def safe_click(self, selector: str, timeout: float = 5000) -> bool:
        """
        Safely click an element with retry.
        
        Args:
            selector: CSS selector
            timeout: Timeout in milliseconds
            
        Returns:
            True if clicked, False if not found
        """
        try:
            element = self.page.locator(selector).first
            await element.click(timeout=timeout)
            return True
        except PlaywrightTimeoutError:
            logger.debug(f"Could not click element: {selector}")
            return False
        except Exception as e:
            logger.warning(f"Error clicking element {selector}: {e}")
            return False
    
    async def wait_for_navigation_complete(self, timeout: float = 30000) -> None:
        """
        Wait for page to finish navigating and loading.
        
        Args:
            timeout: Timeout in milliseconds
        """
        try:
            await self.page.wait_for_load_state('networkidle', timeout=timeout)
        except PlaywrightTimeoutError:
            logger.warning("Navigation did not complete within timeout")
    
    async def navigate_and_wait(self, url: str, wait_until: str = 'domcontentloaded', timeout: int = 120000) -> None:
        """
        Navigate to URL and wait for page load.

        Raises:
            AuthenticationError: If LinkedIn redirects to an auth page (expired cookies)
            ScrapingError: On ERR_TOO_MANY_REDIRECTS
        """
        # Use the current page URL as Referer so LinkedIn sees an in-app navigation
        # (e.g. feed → profile) rather than a cold direct hit, which triggers tighter
        # bot-detection checks on /in/ profile pages.
        current = self.page.url
        referer = current if current and current.startswith("https://www.linkedin.com") else "https://www.linkedin.com/feed/"

        logger.info(f"Navigating to: {url} (referer: {referer})")
        try:
            response = await self.page.goto(url, wait_until=wait_until, timeout=timeout, referer=referer)  # type: ignore
            landed = self.page.url
            audit_linkedin_request(
                "python-scrape", "navigate", "GET", url,
                response.status if response else None,
                li_at_hash=await _session_hash(self.page),
                auth_redirect=any(path in landed for path in ["/login", "/authwall", "/checkpoint", "/uas/"]),
            )
        except Exception as nav_err:
            audit_linkedin_request("python-scrape", "navigate", "GET", url, 0, li_at_hash=await _session_hash(self.page))
            err_str = str(nav_err)
            if "ERR_TOO_MANY_REDIRECTS" in err_str:
                raise ScrapingError(
                    f"LinkedIn redirect loop detected for {url}. "
                    "This almost always means the session cookies are expired or invalid. "
                    "Please re-copy fresh cookies from LinkedIn and try again."
                )
            raise

        # After navigation, check if LinkedIn silently redirected us to an auth page
        landed = self.page.url
        auth_pages = ["/login", "/authwall", "/checkpoint", "/uas/"]
        if any(p in landed for p in auth_pages):
            raise AuthenticationError(
                f"LinkedIn redirected to auth page ({landed}) while trying to reach {url}. "
                "Session cookies may be expired. Please refresh your cookies and try again."
            )

        await self.check_rate_limit()
    
    async def extract_list_items(
        self,
        container_selector: str,
        item_selector: str,
        timeout: float = 5000
    ) -> list:
        """
        Extract list items from a container.
        
        Args:
            container_selector: CSS selector for container
            item_selector: CSS selector for items within container
            timeout: Timeout in milliseconds
            
        Returns:
            List of Playwright locator objects
        """
        try:
            container = self.page.locator(container_selector).first
            await container.wait_for(timeout=timeout)
            items = container.locator(item_selector).all()
            return await items
        except PlaywrightTimeoutError:
            logger.warning(f"Container not found: {container_selector}")
            return []
        except Exception as e:
            logger.error(f"Error extracting list items: {e}")
            return []
    
    async def get_attribute_safe(
        self,
        selector: str,
        attribute: str,
        default: str = "",
        timeout: float = 2000
    ) -> str:
        """
        Safely get element attribute.
        
        Args:
            selector: CSS selector
            attribute: Attribute name
            default: Default value if not found
            timeout: Timeout in milliseconds
            
        Returns:
            Attribute value or default
        """
        try:
            element = self.page.locator(selector).first
            value = await element.get_attribute(attribute, timeout=timeout)
            return value if value else default
        except:
            return default
    
    async def wait_and_focus(self, duration: float = 1.0) -> None:
        """
        Wait and focus window (helps with dynamic loading).
        
        Args:
            duration: Time to wait in seconds
        """
        await asyncio.sleep(duration)
        try:
            # Bring page to front
            await self.page.bring_to_front()
        except:
            pass
    
    async def count_elements(self, selector: str) -> int:
        """
        Count elements matching selector.
        
        Args:
            selector: CSS selector
            
        Returns:
            Number of matching elements
        """
        try:
            return await self.page.locator(selector).count()
        except:
            return 0
    
    async def element_exists(self, selector: str, timeout: float = 1000) -> bool:
        """
        Check if element exists.
        
        Args:
            selector: CSS selector
            timeout: Timeout in milliseconds
            
        Returns:
            True if element exists
        """
        try:
            await self.page.wait_for_selector(selector, timeout=timeout, state='attached')
            return True
        except:
            return False

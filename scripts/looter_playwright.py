#!/usr/bin/env python3
"""
Module: looter_playwright.py
Description: Automated Playwright script to scroll through LinkedIn activity posts,
             detect attached PDF documents, and download + auto-rename them.
"""

import os
import re
import time
import requests
from datetime import datetime
from pathlib import Path

# Try importing playwright
try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None

DOWNLOAD_DIR = Path.home() / "Downloads" / "LinkedIn_PDFs"
DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)

USER_DATA_DIR = Path.home() / ".config" / "google-chrome" / "Default"  # Or custom persistent dir

def sanitize_filename(name: str) -> str:
    """Sanitize string for file names."""
    clean = re.sub(r'[\\/*?:"<>|]', "", name)
    clean = re.sub(r'\s+', '_', clean.strip())
    return clean[:100]  # Limit length

def download_pdf(pdf_url: str, author: str, doc_title: str, post_date: str = None) -> Path:
    """
    Downloads raw PDF content from LinkedIn CDN and renames it with structured metadata.
    """
    date_str = post_date or datetime.now().strftime("%Y-%m-%d")
    clean_author = sanitize_filename(author or "Unknown_Author")
    clean_title = sanitize_filename(doc_title or "LinkedIn_Document")
    
    filename = f"{date_str}_{clean_author}_{clean_title}.pdf"
    target_path = DOWNLOAD_DIR / filename
    
    if target_path.exists():
        print(f"⏩ File already exists: {target_path.name}")
        return target_path

    print(f"📥 Downloading PDF: {doc_title} by {author}...")
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    }
    
    res = requests.get(pdf_url, headers=headers, stream=True)
    if res.status_code == 200:
        with open(target_path, "wb") as f:
            for chunk in res.iter_content(chunk_size=8192):
                f.write(chunk)
        print(f"✅ Saved to: {target_path}")
        return target_path
    else:
        print(f"❌ Failed to download PDF (HTTP {res.status_code})")
        return None

def run_looter(profile_activity_url: str, max_scrolls: int = 15):
    """
    Scrolls LinkedIn user activity, locates attached document viewers, and triggers downloads.
    """
    if not sync_playwright:
        print("❌ Playwright is not installed. Install with `pip install playwright`.")
        return

    with sync_playwright() as p:
        print("🌐 Launching persistent browser context...")
        # Note: Launch with persistent context to preserve logged-in cookies
        browser = p.chromium.launch_persistent_context(
            user_data_dir=str(Path.home() / ".linkedin_looter_profile"),
            headless=False,
            args=["--start-maximized"]
        )
        page = browser.new_page()

        print(f"🔗 Navigating to: {profile_activity_url}")
        page.goto(profile_activity_url, wait_until="domcontentloaded")
        time.sleep(3)

        downloaded_urls = set()

        for scroll_idx in range(max_scrolls):
            print(f"📜 Scroll step {scroll_idx + 1}/{max_scrolls}...")
            
            # Find all document containers in feed
            doc_viewers = page.query_selector_all(".feed-shared-document-viewer, [data-test-document-viewer]")
            print(f"   Found {len(doc_viewers)} document attachments on page.")

            for viewer in doc_viewers:
                try:
                    # Extract document title
                    title_elem = viewer.query_selector(".feed-shared-document-viewer__title, h3, span.t-bold")
                    doc_title = title_elem.inner_text() if title_elem else "Document"

                    # Extract author if available in parent post container
                    parent_post = viewer.evaluate_handle("el => el.closest('.feed-shared-update-v2')")
                    author = "Author"
                    if parent_post:
                        author_elem = parent_post.query_selector(".update-components-actor__name, .feed-shared-actor__name")
                        if author_elem:
                            author = author_elem.inner_text().split("\n")[0]

                    # Extract download link directly from DOM
                    download_btn = viewer.query_selector("a[download], a[href*='media.licdn.com/dms/document']")
                    if download_btn:
                        pdf_url = download_btn.get_attribute("href")
                        if pdf_url and pdf_url not in downloaded_urls:
                            downloaded_urls.add(pdf_url)
                            download_pdf(pdf_url, author, doc_title)

                except Exception as e:
                    print(f"   ⚠️ Error parsing document container: {e}")

            # Scroll down to load more items
            page.evaluate("window.scrollBy(0, 1000);")
            time.sleep(3)  # Human delay

        print(f"🎉 Looting complete! Downloaded {len(downloaded_urls)} PDFs to {DOWNLOAD_DIR}")
        browser.close()

if __name__ == "__main__":
    print("--- LinkedIn Looter Prototype ---")
    print("Usage: Call `run_looter('https://www.linkedin.com/in/YOUR_HANDLE/recent-activity/shares/')`")

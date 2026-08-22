#!/usr/bin/env python3
"""
Module: parse_shares_csv.py
Description: Parses official LinkedIn Data Export `Shares.csv` / `Posts.csv` to extract 
             post URLs and commentary for targeted PDF looting.
"""

import csv
import sys
from pathlib import Path

def parse_linkedin_shares(csv_path: str):
    """
    Reads LinkedIn `Shares.csv` exported file and yields formatted post links.
    """
    path = Path(csv_path)
    if not path.exists():
        print(f"❌ File not found: {csv_path}")
        return []

    posts = []
    with open(path, mode="r", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        for row in reader:
            # LinkedIn CSV column names vary slightly by region/export type
            url = row.get("ShareLink") or row.get("PostUrl") or row.get("URL")
            date = row.get("Date") or row.get("Created Date") or ""
            commentary = row.get("ShareCommentary") or row.get("Text") or ""

            if url and ("linkedin.com/posts/" in url or "activity" in url):
                posts.append({
                    "url": url.strip(),
                    "date": date.strip(),
                    "commentary": commentary.strip()[:100]
                })

    print(f"✅ Extracted {len(posts)} total post URLs from {path.name}")
    return posts

if __name__ == "__main__":
    if len(sys.argv) > 1:
        target_csv = sys.argv[1]
    else:
        target_csv = "Shares.csv"
        
    print(f"--- LinkedIn Data Export Parser (Option 3) ---")
    results = parse_linkedin_shares(target_csv)
    for p in results[:5]:
        print(f"  📌 [{p['date']}] {p['url']} - {p['commentary']}...")

# 📋 Wishlist & Feature Roadmap (`linkedin-looter`)

---

## ✅ Production Guardrails Implemented (v5.0)

* [x] **CDP Network Engine Interception (`looter_cdp.js`)**: Captures real binary `.pdf` streams via JSON manifest parsing (`transcribedDocumentUrl`).
* [x] **History Tracking (`downloaded_history.json`)**: Tracks looted asset keys across runs to prevent duplicate downloads.
* [x] **RAM Protection & Memory Cap**: Caps auto-scrolls per session (default 100 scrolls) to prevent Chrome DOM bloat and RAM leaks.
* [x] **Early Exit Skip Rule**: Automatically terminates the script when it detects 4 consecutive posts that were already looted in previous runs.

---

## ⏰ Future Enhancements & Backfill Options

### 1. Historical Backfill via LinkedIn Data Archive (`Shares.csv`)
- **Goal**: Catch up on 3–5 years of historical reshared PDFs without needing to scroll an infinite feed for hours.
- **Mechanism**:
  1. Export your posts archive from LinkedIn Data Privacy (`Shares.csv`).
  2. Parse all post URLs via `scripts/parse_shares_csv.py`.
  3. `looter_cdp.js` visits exact post URLs in batches of 50, extracts PDFs in seconds, and closes each tab to keep RAM at 0%.

### 2. Automated Daily Cron Job (12:00 AM)
- **Goal**: Run a 12:00 AM daily cron job that opens your activity feed, auto-scrolls until it encounters 4 consecutive previously-looted assets, downloads new PDFs, and exits automatically.
- **Crontab Setup**:
  ```bash
  0 0 * * * cd ~/chai/projects/linkedin-looter && npm start
  ```

### 3. Rich Metadata Auto-Naming Pipeline
- **Goal**: Enrich output filenames from `YYYY-MM-DD_LinkedIn_Resource_X.pdf` to `YYYY-MM-DD_[Author]_[Sanitized_Post_Title].pdf`.
- **Method**: Match `transcribedDocumentUrl` keys with GraphQL post objects to extract `author.name` and `commentary.text`.

# 📥 LinkedIn Looter (`linkedin-looter`)

> Automated, Class-Agnostic PDF Document & GitHub Repository Harvester for LinkedIn Feeds

---

## 🎯 Overview

`linkedin-looter` automates the extraction and archiving of:
1. **Multi-Page PDF Documents**: Slide decks, technical architecture guides, and whitepapers attached to feed updates.
2. **Companion OCR Transcripts (`.json`)**: Rich-text transcript sidecars extracted directly from `/feedshare-document-transcript`.
3. **Curated GitHub Repositories (`.url` & `.json`)**: Automatically detects posts highlighting open-source repositories, unshortens `lnkd.in` redirect links, sniffs author comments, and saves clickable desktop internet shortcuts (`.url`) alongside rich commentary sidecars.

Instead of fragile DOM scraping, `linkedin-looter` operates at the **Chrome DevTools Protocol (CDP) Network Layer**. It listens to Chrome's network engine directly as you scroll, intercepts LinkedIn's JSON metadata manifests, extracts binary document URLs, follows redirect links, and streams assets directly to disk.

---

## 🏗️ Technical Architecture & How It Works

```
[ User or Automated Scroll in Chrome ]
       │
       ├─────────────────────────────────────────┐
       ▼                                         ▼
[ PDF Document Stream ]               [ GitHub Repo Stream ]
  │                                     │
  ├─► Intercepts /feedshare-transcript  ├─► Scans Keywords ("repo", "open source", "stars"...)
  ├─► OCR Text -> [file].json           ├─► Unshortens `lnkd.in` & intercepts author comments
  ├─► Endpoint Swap -> pdf-analyzed     ├─► Resolves canonical https://github.com/owner/repo
  └─► Binary Download -> [file].pdf     ├─► Writes Internet Shortcut -> [file].url
                                        └─► Writes Companion Context -> [file].json
       │                                         │
       └──────────────────┬──────────────────────┘
                          ▼
            [ Partitioned History Ledger ]
            history/YYYY-MM.json
            (Tracks assetKey, repoUrl, URN dates, deduplication)
                          │
                          ▼
            [ 25-Item Duplicate Cutoff ]
            Auto Mode: Graceful Exit | Manual Mode: Quiescent Standby
```

---

## 👤 Profile Management & Target Feeds

`linkedin-looter` supports multi-profile targeting via JSON config files in `profiles/`:

### Available Profiles

| Profile Name | Target Feed | Reposts Filter | NPM Command |
| :--- | :--- | :--- | :--- |
| **`gabyfrangieh`** | `https://www.linkedin.com/in/gaby-frangieh-1873aa11/recent-activity/all/` | All Posts | `npm run loot:gaby` |
| **`naveensrivatsav`** | `https://www.linkedin.com/in/naveensrivatsav/recent-activity/all/` | Reposts Only | `npm run loot:naveen` |
| **`default`** | Configured in `profiles/default.json` | Default | `npm start` |

---

## 🌟 GitHub Repository Harvester (`.url` & `.json`)

Many creators share open-source tools on LinkedIn with captions like *"Link to repo in comments"* or shortened `lnkd.in` links. The Harvester automatically captures these:

1. **Smart Keyword Detection**: Triggers on `repo`, `open source`, `github`, `apache`, `mit license`, `stars`, `pip install`, `pypi`, `git clone`.
2. **Automated `lnkd.in` Unshortening**: Fetches the interstitial redirect page and extracts the real target URL (e.g. `https://lnkd.in/eFpqfshw` $\to$ `https://github.com/opengeos/GeoLibre`).
3. **Background Comment Sniffer**: Intercepts `/voyager/api/feed/comments` network packets to grab repository URLs even before expanding comments.
4. **Twin File Outputs**:
   - **`YYYY-MM-DD_[Author]_[RepoName].url`**: Standard desktop internet shortcut file. Double-clicking it in Nautilus, Dolphin, macOS Finder, or Windows Explorer opens the GitHub repository directly in your browser.
   - **`YYYY-MM-DD_[Author]_[RepoName].json`**: Full JSON sidecar capturing the author's summary post, star count, and context for your Second Brain.

---

## 🚀 Quick Start & CLI Usage

### 1. Prerequisites
* **Node.js**: v18.0.0 or higher
* **npm**: v9.0.0 or higher

### 2. Installation
```bash
cd ~/chai/projects/linkedin-looter
npm install
npx playwright install chromium
```

### 3. Running Profiles

#### Scan Gaby Frangieh's Activity Feed:
```bash
# Via NPM script
npm run loot:gaby

# Or via shorthand CLI flag
node scripts/looter_cdp.js --gabyfrangieh

# Or via explicit profile flag
node scripts/looter_cdp.js --profile=gabyfrangieh
```

#### Scan Naveen Srivatsav's Activity Feed:
```bash
npm run loot:naveen
# Or: node scripts/looter_cdp.js --naveensrivatsav
```

#### Running Date-Filtered Historical Backfill:
```bash
# Backfill posts for Gaby Frangieh
npm run historical:gaby

# Filter by year or date range
node scripts/looter_historical.js --gabyfrangieh --year=2026
node scripts/looter_historical.js --gabyfrangieh --after=2026-06-01 --before=2026-08-01
```

---

## 🛑 Duplicate Protection, Skip Limits & Deep Scanning

Both PDF documents and GitHub repositories are deduplicated against monthly partition files (`history/YYYY-MM.json`):

1. **Threshold Counter**: Whenever an asset already exists in history or on disk, the skip counter increments (`consecutiveSkips++`).
2. **Auto-Scroll Mode (`--auto-scroll`)**: If 25 consecutive existing items are encountered, the looter terminates cleanly.
3. **Manual Mode**: If 25 consecutive existing items are encountered, the looter transitions into **Quiescent Standby Mode** (`lootingDormant = true`), suspending background CPU tasks while keeping Chrome open for uninterrupted reading.
4. **Deep Scanning / Override Duplicate Limit (`--no-cutoff` or `--deep-scan`)**:
   - Use `--no-cutoff` (or `--skip-limit=0` or `--deep-scan`) to disable the cutoff threshold completely. This allows the looter to scroll through past blocks of duplicates to reach older historical posts you haven't captured yet.
   - Or set a custom threshold with `--skip-limit=100`.
5. **Force Overwrite Flag (`--force` or `-f`)**: Bypasses duplicate checks and re-downloads all assets.

---

## 📁 File Structure

```
projects/linkedin-looter/
├── package.json                   # NPM scripts & Playwright dependency
├── README.md                      # Complete architecture & operation manual
├── COREHACK.md                    # Low-level reverse-engineering & endpoint substitution hack
├── profiles/                      # Multi-profile configurations
│   ├── config.json                # Local workspace profile
│   ├── default.json               # Default fallback profile
│   ├── gabyfrangieh.json          # Gaby Frangieh profile configuration
│   └── naveensrivatsav.json       # Naveen Srivatsav profile configuration
├── history/                       # Post-date partitioned ledgers
│   ├── 2026-07.json               # July 2026 looted PDFs and GitHub repos
│   └── 2026-08.json               # August 2026 looted PDFs and GitHub repos
└── scripts/
    ├── looter_cdp.js              # Production CDP Network & Repo Harvester (Main Entrypoint)
    ├── looter_historical.js       # Date-filtered single-post historical backfill worker
    └── parse_shares_csv.py        # Helper to parse official LinkedIn Data Export CSVs
```

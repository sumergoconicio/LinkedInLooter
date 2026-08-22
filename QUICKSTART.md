# ⚡ LinkedIn Looter — Quickstart Guide

Quick-reference cheat sheet for running PDF loot operations on your LinkedIn feed and historical export CSVs.

---

## 🕹️ 1. Live Feed Loot Run (Manual Scroll Mode by Default)

Launches Chromium, navigates to your activity feed (`https://www.linkedin.com/in/naveensrivatsav/recent-activity/all/`), and passively listens for PDF attachments as you browse and scroll manually.

```bash
cd ~/chai/projects/linkedin-looter
npm start -- --output-dir="/media/sumergoconicio/inquest1/askclaire/workspace/buffer/LinkedinLoot"
```

### Ultra-Fast / Lean Media Blocking (Active by Default):
By default, all images, custom web fonts, and videos are automatically aborted at the browser network layer to maximize page scrolling speed, lower RAM usage, and save network bandwidth.

If you want to view images in Chrome while scrolling, pass `--load-images`:

```bash
npm start -- --load-images --output-dir="/media/sumergoconicio/inquest1/askclaire/workspace/buffer/LinkedinLoot"
```

### Force Overwrite Mode (`--force`):
If you want to force re-downloading and overwriting existing files in your output directory:

```bash
npm start -- --force --output-dir="/media/sumergoconicio/inquest1/askclaire/workspace/buffer/LinkedinLoot"
```

### Automated Overnight Mode (`--auto-scroll`):
If you want to leave the looter running hands-free (e.g. overnight), pass `--auto-scroll`:

```bash
npm start -- --auto-scroll --output-dir="/media/sumergoconicio/inquest1/askclaire/workspace/buffer/LinkedinLoot"
```

### Additional Command Options:
```bash
# Target a specific profile activity feed
npm start -- --url="https://www.linkedin.com/in/naveensrivatsav/recent-activity/all/"

# Disable repost-only filter (loot all posts including original posts)
npm start -- --all-posts

# Load images, banners, and fonts in Chrome
npm start -- --load-images

# Force re-download and overwrite existing files
npm start -- --force
```

---

## 📜 2. Historical Loot Run (Using LinkedIn Data Export CSVs)

Harvest PDFs directly from your downloaded LinkedIn Data Export archive files (`Shares_42026723.csv` or `InstantReposts_42026723.csv`).

### Loot from Shares with Commentary:
```bash
node scripts/looter_historical.js "/home/sumergoconicio/Downloads/LinkedIn exports/Complete_LinkedInDataExport_07-29-2026.zip/Shares_42026723.csv"
```

### Loot from Instant Reposts (No Commentary):
```bash
node scripts/looter_historical.js "/home/sumergoconicio/Downloads/LinkedIn exports/Complete_LinkedInDataExport_07-29-2026.zip/InstantReposts_42026723.csv"
```

---

## 🛡️ 3. Performance & Duplicate Safeguards

* **Lean Resource Aborting**:
  Images, fonts, and video files are blocked by default to maximize crawl speed and minimize RAM footprint.
* **25-Item Duplicate Buffer**:
  The duplicate limit is set to 25 items so past test runs don't cause premature exits.
* **Manual Scroll Duplicate Alert**:
  When 25 consecutive existing files are encountered in Manual Scroll Mode, Chrome stays open for your manual browsing, but prints:
  `⚠️ [DUPLICATE ZONE ALERT] Reached 25 consecutive previously looted/existing files.`
* **Auto-Scroll Exit**:
  In `--auto-scroll` mode, reaching 25 consecutive duplicates automatically closes Chrome and exits cleanly.
* **Direct File Overwriting (`--force`)**:
  When `--force` (or `-f`) is passed, existing files are directly overwritten on disk without creating `.copy` or numeric duplicate files.
* **Raw Filenames Only**:
  Files are saved strictly under their original raw document IDs/filenames (e.g. `1785338743107.pdf`).

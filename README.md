# 📥 LinkedIn Looter (`linkedin-looter`)

> Automated, Class-Agnostic PDF Attachment Downloader for LinkedIn Activity Feeds

---

## 🎯 Overview

`linkedin-looter` automates the extraction and downloading of multi-page PDF documents (slides, whitepapers, technical guides) reshared on your LinkedIn profile activity feed (`/in/YOUR_HANDLE/recent-activity/all/`).

Instead of fragile DOM scraping or manual clicking, `linkedin-looter` operates at the **Chrome DevTools Protocol (CDP) Network Layer**. It listens to Chrome's network engine directly as you scroll, intercepts LinkedIn's JSON metadata manifests, extracts the raw `transcribedDocumentUrl`, and streams binary `.pdf` files directly to disk.

---

## 🏗️ Technical Architecture & How It Works

```
[ User Scroll in Chrome ]
       │
       ▼
[ LinkedIn API Request ] ──► /feedshare-document-transcript (JSON Manifest)
       │
       ▼
[ CDP Network Listener ] ──► Parses JSON -> Extracts `transcribedDocumentUrl`
       │
       ▼
[ Direct HTTPS Stream ]  ──► Saves valid binary PDF -> ~/Downloads/LinkedIn_PDFs/
       │
       ▼
[ History Tracking ]    ──► Updates downloaded_history.json (Prevents duplicates)
```

### Why Network-Layer Interception Succeeds Where Source & DOM Fail:
1. **Raw Page Source (`view-source:`)**: Delivers only static, empty Single-Page Application (SPA) HTML shells. Feed posts and PDF attachments do not exist in the initial HTML.
2. **Inspect DOM Tree (`Elements` Panel)**: Client-side JavaScript mounts attached documents inside Chrome's isolated PDF extension viewer (`chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/`). Extension sandbox boundaries block page-level scripts (Tampermonkey/DOM querySelectors) from reading internal frame buffers.
3. **DevTools Network Wire (CDP)**: Intercepts raw JSON manifests (`/feedshare-document-transcript`) transmitted across the wire before rendering. The JSON data directly reveals the raw `transcribedDocumentUrl` and binary storage paths invisible in page source and walled off in the DOM.

---

## 🚀 Replication Guide (Run on Any Machine from Scratch)

If you are setting up `linkedin-looter` on a new computer or asking an AI agent to set it up, follow these exact steps:

### 1. Prerequisites
* **Node.js**: v18.0.0 or higher
* **npm**: v9.0.0 or higher

### 2. Quick Setup Commands
```bash
# 1. Navigate to project directory
cd ~/chai/projects/linkedin-looter

# 2. Install dependencies
npm install

# 3. Install Playwright Chromium browser binaries
npx playwright install chromium

# 4. Launch the Looter
npm start
```

### 3. Usage Steps
1. Running `npm start` opens a dedicated Chrome browser window navigating to your activity feed (configured in `profiles/default.json` or `https://www.linkedin.com/`).
2. **First Run Only**: Log into your LinkedIn account in the opened Chrome browser window. Session cookies are saved persistently in `~/.linkedin_looter_chrome_profile` so you stay logged in for future runs.
3. Simply scroll down your activity feed. As posts load, PDFs are captured and saved automatically.
4. Output directory: `~/Downloads/LinkedIn_PDFs/` (or configured override).

---

## 📁 File Structure

```
projects/linkedin-looter/
├── package.json                   # Project scripts and dependencies (playwright)
├── README.md                      # Architecture and setup guide
├── downloaded_history.json        # History index tracking looted asset keys
└── scripts/
    ├── looter_cdp.js              # Production CDP Network Listener (Main Entrypoint)
    ├── looter_playwright.py       # Python Playwright prototype alternative
    └── parse_shares_csv.py        # Helper to parse official LinkedIn Data Export CSVs
```

---

## 🛡️ Anti-Bot Safety & Risk Analysis

* **Anti-Bot Risk**: **Virtual Zero (0)**.
* **Why**: 
  - Uses a real headed Chromium browser.
  - Reuses persistent logged-in cookies (`.linkedin_looter_chrome_profile`).
  - Runs on your local residential IP address.
  - Operates passively: it does not send automated spam requests to LinkedIn. It simply sits as a passive network sniffer while you browse or scroll.

---

## ⏰ Brainstorm: Daily Automated Incremental Sync (Cron Job)

To run this automatically every morning at 12 AM:

1. **Incremental Auto-Scroll**: `looter_cdp.js` automatically scrolls down the activity feed.
2. **Early Stopping Rule**: As soon as it encounters 3 consecutive asset URLs that exist in `downloaded_history.json`, it knows it has reached previously looted posts from yesterday and terminates automatically.
3. **Daily Cron Trigger**:
   ```bash
   0 0 * * * cd ~/chai/projects/linkedin-looter && npm start -- --auto-exit
   ```

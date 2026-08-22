#!/usr/bin/env node
/**
 * Module: looter_cdp.js
 * Description: CDP Network Engine Listener for LinkedIn PDF Downloads.
 *              Saves files with clean original document IDs/filenames (e.g. 1785338743107.pdf).
 *              Supports 25-item duplicate buffer, manual scroll duplicate alerts, --force overwrite,
 *              ultra-lean resource blocking, and exact post publication URN timestamp decoding (history/YYYY-MM.json).
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const https = require('https');

const PROFILES_DIR = path.join(__dirname, '..', 'profiles');
const PROFILE_ARG = process.argv.find(a => a.startsWith('--profile='))?.split('=')[1];
let profileConfig = {};

const candidateProfileFiles = [
    PROFILE_ARG ? path.join(PROFILES_DIR, `${PROFILE_ARG}.json`) : null,
    path.join(PROFILES_DIR, 'config.json'),
    path.join(PROFILES_DIR, 'default.json')
].filter(Boolean);

for (const p of candidateProfileFiles) {
    if (fs.existsSync(p)) {
        try {
            profileConfig = JSON.parse(fs.readFileSync(p, 'utf8'));
            break;
        } catch (e) {}
    }
}

const DEFAULT_TARGET_URL = profileConfig.targetUrl || 'https://www.linkedin.com/';
const TARGET_URL = process.env.LINKEDIN_TARGET_URL || process.argv.find(a => a.startsWith('--url='))?.split('=')[1] || DEFAULT_TARGET_URL;
const CUSTOM_OUTPUT_DIR = process.env.LINKEDIN_LOOT_DIR || process.argv.find(a => a.startsWith('--output-dir='))?.split('=')[1] || profileConfig.downloadDir;
const DOWNLOAD_DIR = CUSTOM_OUTPUT_DIR ? path.resolve(CUSTOM_OUTPUT_DIR.replace(/^~/, process.env.HOME)) : path.join(process.env.HOME, 'Downloads', 'LinkedIn_PDFs');
const HISTORY_DIR = path.join(__dirname, '..', 'history');

// CLI Arguments & Configuration
const AUTO_SCROLL = process.argv.includes('--auto-scroll');
const ONLY_REPOSTS = !process.argv.includes('--all-posts');
const FORCE_OVERWRITE = process.argv.includes('--force') || process.argv.includes('-f');
const BLOCK_MEDIA = !process.argv.includes('--load-images');
const MAX_SCROLLS = parseInt(process.argv.find(a => a.startsWith('--max-scrolls='))?.split('=')[1] || '100', 10);
const CONSECUTIVE_SKIP_LIMIT = 25;

function sanitizeName(str) {
    if (!str) return '';
    return str
        .replace(/[\\/*?:"<>|]/g, '')
        .replace(/[\n\r\t]+/g, ' ')
        .replace(/\s+/g, '_')
        .replace(/^_+|_+$/g, '')
        .substring(0, 80);
}

function generateCleanFilename(docTitle, author, dateStr, rawDocId) {
    const cleanTitle = sanitizeName(docTitle);
    const cleanAuthor = sanitizeName(author);
    const cleanDate = dateStr || new Date().toISOString().substring(0, 10);
    
    // Priority 1: YYYY-MM-DD_[Author]_[Title].pdf
    if (cleanTitle && cleanAuthor) {
        return `${cleanDate}_${cleanAuthor}_${cleanTitle}.pdf`;
    }
    // Priority 2: YYYY-MM-DD_[Title].pdf
    if (cleanTitle) {
        return `${cleanDate}_${cleanTitle}.pdf`;
    }
    // Priority 3: YYYY-MM-DD_[Author]_[RawDocId].pdf
    if (cleanAuthor && rawDocId) {
        return `${cleanDate}_${cleanAuthor}_${rawDocId}.pdf`;
    }
    // Fallback: Original raw document ID
    return rawDocId ? `${rawDocId}.pdf` : `doc_${Date.now()}.pdf`;
}

function extractRawDocId(pdfUrl) {
    const cleanUrl = pdfUrl.split('?')[0];
    let baseName = path.basename(cleanUrl);
    
    if (!baseName || baseName.includes('manifest') || baseName.includes('transcript')) {
        let hash = 0;
        for (let i = 0; i < cleanUrl.length; i++) {
            hash = ((hash << 5) - hash) + cleanUrl.charCodeAt(i);
            hash |= 0;
        }
        return `doc_${Math.abs(hash)}`;
    }
    return baseName.replace(/\.pdf$/i, '');
}

function extractRawFilename(pdfUrl) {
    const rawId = extractRawDocId(pdfUrl);
    return `${rawId}.pdf`;
}

function decodeUrnDate(urnStr) {
    if (!urnStr) return null;
    const match = urnStr.match(/\d{18,20}/);
    if (!match) return null;
    try {
        const id = BigInt(match[0]);
        const ms = Number(id >> 22n);
        const d = new Date(ms);
        if (d.getFullYear() >= 2003 && d.getFullYear() <= 2030) {
            return {
                yearMonth: d.toISOString().substring(0, 7),
                dateStr: d.toISOString().substring(0, 10)
            };
        }
    } catch (e) {}
    return null;
}

function getHistoryPath(yearMonth) {
    if (!fs.existsSync(HISTORY_DIR)) {
        fs.mkdirSync(HISTORY_DIR, { recursive: true });
    }
    return path.join(HISTORY_DIR, `${yearMonth}.json`);
}

function loadHistoryForMonth(yearMonth) {
    const file = getHistoryPath(yearMonth);
    if (fs.existsSync(file)) {
        try {
            return JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            return [];
        }
    }
    return [];
}

function isAssetLooted(cleanKey) {
    if (!fs.existsSync(HISTORY_DIR)) return false;
    const files = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith('.json'));
    for (const f of files) {
        try {
            const items = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, f), 'utf8'));
            if (Array.isArray(items) && items.some(item => item.assetKey === cleanKey)) {
                return true;
            }
        } catch (e) {}
    }
    return false;
}

function recordLootedAsset(yearMonth, record) {
    const items = loadHistoryForMonth(yearMonth);
    const existingIndex = items.findIndex(item => item.assetKey === record.assetKey);
    if (existingIndex >= 0) {
        items[existingIndex] = record;
    } else {
        items.push(record);
    }
    fs.writeFileSync(getHistoryPath(yearMonth), JSON.stringify(items, null, 2), 'utf8');
}

function downloadUrlDirect(url, savePath) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode === 302 || res.statusCode === 301) {
                return downloadUrlDirect(res.headers.location, savePath).then(resolve).catch(reject);
            }

            const file = fs.createWriteStream(savePath);
            res.pipe(file);
            file.on('finish', () => {
                file.close();
                resolve(savePath);
            });
        }).on('error', (err) => {
            fs.unlink(savePath, () => {});
            reject(err);
        });
    });
}

async function runLooter() {
    if (!fs.existsSync(DOWNLOAD_DIR)) {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    }

    let consecutiveSkips = 0;
    let newLootCount = 0;
    let scrollCount = 0;
    let lootingDormant = false;

    console.log('====================================================');
    console.log('📥 LinkedIn PDF Looter — CDP Network Listener v6.4');
    console.log('====================================================');
    console.log(`🔗 Target Activity URL: ${TARGET_URL}`);
    console.log(`📁 Target Directory   : ${DOWNLOAD_DIR}`);
    console.log(`📜 History Location   : ${HISTORY_DIR}/ (Post-Date Partitioned YYYY-MM.json)`);
    console.log(`⚡ Lean Media Filter  : ${BLOCK_MEDIA ? 'ACTIVE (Images/Fonts/Video Aborted)' : 'OFF (All Media Loaded)'}`);
    console.log(`🎯 Repost-Only Filter : ${ONLY_REPOSTS ? 'ACTIVE (Reposts Only)' : 'OFF (All Posts)'}`);
    console.log(`🕹️ Scroll Mode        : ${AUTO_SCROLL ? `AUTO (Max ${MAX_SCROLLS} scrolls)` : 'MANUAL (Interactive Control)'}`);
    console.log(`🔄 Force Overwrite    : ${FORCE_OVERWRITE ? 'ENABLED (Overwriting existing)' : 'DISABLED (Skipping duplicates)'}`);
    console.log(`🛑 Duplicate Threshold: ${CONSECUTIVE_SKIP_LIMIT} consecutive items\n`);

    const userDataDir = path.join(process.env.HOME, '.linkedin_looter_chrome_profile');

    console.log('🌐 Launching Chrome browser with network interception...');
    const context = await chromium.launchPersistentContext(userDataDir, {
        headless: false,
        viewport: null,
        args: ['--start-maximized']
    });

    const page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();

    if (BLOCK_MEDIA) {
        await page.route('**/*', (route) => {
            const type = route.request().resourceType();
            if (type === 'image' || type === 'font' || type === 'media') {
                return route.abort();
            }
            return route.continue();
        });
    }

    async function getPostCardsMetadata() {
        try {
            return await page.evaluate(() => {
                const cards = Array.from(document.querySelectorAll('.feed-shared-update-v2, div[data-urn]'));
                const results = [];
                for (const card of cards) {
                    const hasDoc = card.querySelector('iframe, canvas, .feed-shared-document, .update-components-document__container, button[aria-label*="document"], a[href*="document"]');
                    if (hasDoc) {
                        const header = card.querySelector('.update-components-header, .feed-shared-header, .update-components-text-view');
                        const headerText = (header ? header.innerText : '').toLowerCase();
                        const fullText = (card.innerText || '').toLowerCase();
                        const isRepost = headerText.includes('reposted') || fullText.includes('reposted this') || fullText.includes('reposted');
                        const urn = card.getAttribute('data-urn') || card.getAttribute('data-id') || card.querySelector('a[href*="activity"]')?.href || '';

                        // Extract clean Author
                        const authorElem = card.querySelector('.update-components-actor__title, .feed-shared-actor__title, .update-components-actor__name, .feed-shared-actor__name');
                        let author = '';
                        if (authorElem) {
                            const authorSpan = authorElem.querySelector('span[aria-hidden="true"], span[dir="ltr"]');
                            author = (authorSpan ? authorSpan.innerText : authorElem.innerText).split('\n')[0].trim();
                        }

                        // Extract clean document title from iframe title attribute
                        const iframe = card.querySelector('iframe[title*="Document player for:"]');
                        let docTitle = '';
                        if (iframe) {
                            const rawTitle = iframe.getAttribute('title') || '';
                            docTitle = rawTitle.replace(/^Document player for:\s*/i, '').trim();
                        }

                        results.push({ isRepost, urn, author, docTitle });
                    }
                }
                return results;
            });
        } catch (e) {
            return [];
        }
    }

    async function downloadPdfBinary(pdfUrl, manifestUrn = '', manifestDocTitle = '') {
        const cleanKey = pdfUrl.split('?')[0];
        const rawDocId = extractRawDocId(pdfUrl);
        const rawFilename = `${rawDocId}.pdf`;

        // Check history ledger deduplication first
        const historyExists = isAssetLooted(cleanKey);
        if (historyExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ Previously Downloaded (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${rawFilename}`);

            if (consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
                if (AUTO_SCROLL) {
                    console.log(`\n🛑 Early Exit Triggered! Reached ${CONSECUTIVE_SKIP_LIMIT} consecutive existing files.`);
                    console.log(`🎉 Finished loot session. Total new PDFs downloaded: ${newLootCount}`);
                    await context.close();
                    process.exit(0);
                } else if (!lootingDormant) {
                    lootingDormant = true;
                    console.log(`\n🛑 [LOOTING DORMANT] Reached ${CONSECUTIVE_SKIP_LIMIT} consecutive previously looted/existing files.`);
                    console.log(`   You are now browsing in the domain of duplicates.`);
                    console.log(`   Background network interception and download parsing are now SUSPENDED.`);
                    console.log(`   (Zero compute overhead while Chrome remains open for your manual browsing).\n`);
                }
            }
            return;
        }

        const cards = await getPostCardsMetadata();
        let cardMeta = { isRepost: true, urn: '', author: '', docTitle: '' };
        if (cards.length > 0) {
            if (manifestUrn) {
                cardMeta = cards.find(c => c.urn && manifestUrn.includes(c.urn)) || cards[0];
            } else {
                cardMeta = cards[0];
            }
        }

        if (ONLY_REPOSTS && !cardMeta.isRepost) {
            console.log(`⏭️ Skipping PDF (Not a reposted post): ${rawFilename}`);
            return;
        }

        const decodedDate = decodeUrnDate(manifestUrn) || decodeUrnDate(pdfUrl) || decodeUrnDate(cardMeta.urn);
        const now = new Date();
        const yearMonth = decodedDate ? decodedDate.yearMonth : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const dateStr = decodedDate ? decodedDate.dateStr : now.toISOString().split('T')[0];

        const cleanDocTitle = cardMeta.docTitle || manifestDocTitle || '';
        const cleanFilename = generateCleanFilename(cleanDocTitle, cardMeta.author, dateStr, rawDocId);
        const savePath = path.join(DOWNLOAD_DIR, cleanFilename);
        const fileExists = fs.existsSync(savePath);

        if (fileExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ File Already Exists on Disk (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${cleanFilename}`);
            return;
        }

        consecutiveSkips = 0;
        newLootCount++;

        const logTag = (fileExists || historyExists) && FORCE_OVERWRITE ? '🔄 [FORCE OVERWRITE]' : '📥 [NEW LOOT]';
        console.log(`\n${logTag} #${newLootCount}: ${cleanFilename}`);
        if (cardMeta.author || cleanDocTitle) {
            console.log(`   👤 Author: ${cardMeta.author || 'Unknown'} | 📄 Title: ${cleanDocTitle || 'Untitled'}`);
        }
        console.log(`   📅 Post Date: ${yearMonth} | 🆔 Raw ID: ${rawDocId}`);
        console.log(`🔗 ${pdfUrl}`);

        try {
            const actualPath = await downloadUrlDirect(pdfUrl, savePath);
            recordLootedAsset(yearMonth, {
                assetKey: cleanKey,
                postDate: dateStr,
                author: cardMeta.author || '',
                docTitle: cleanDocTitle,
                savedFilename: cleanFilename,
                downloadedAt: now.toISOString()
            });
            console.log(`✅ Saved -> ${actualPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Download failed: ${err.message}`);
        }
    }

    page.on('response', async (response) => {
        if (lootingDormant) return;
        const url = response.url();

        if (url.includes('feedshare-document-pdf-analyzed')) {
            await downloadPdfBinary(url);
            return;
        }

        if (url.includes('feedshare-document-transcript') || url.includes('feedshare-document-master') || url.includes('manifest')) {
            try {
                const jsonText = await response.text();
                const data = JSON.parse(jsonText);
                const realPdfUrl = data.transcribedDocumentUrl || data.documentUrl || data.pdfUrl;
                const manifestUrn = data.urn || data.entityUrn || data.activityUrn || '';
                const manifestDocTitle = data.title || data.documentTitle || data.name || '';
                if (realPdfUrl) {
                    await downloadPdfBinary(realPdfUrl, manifestUrn, manifestDocTitle);
                }
            } catch (e) {}
        }
    });

    console.log(`🔗 Opening direct activity URL: ${TARGET_URL}`);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });

    if (AUTO_SCROLL) {
        console.log('\n🚀 Automated smooth scrolling active (Max 100 scrolls)...');

        const interval = setInterval(async () => {
            scrollCount++;

            if (scrollCount > MAX_SCROLLS) {
                console.log(`\n🛡️ RAM Protection Limit Reached (${MAX_SCROLLS} scrolls). Closing session.`);
                clearInterval(interval);
                await context.close();
                process.exit(0);
            }

            try {
                await page.evaluate(() => window.scrollBy({ top: 800, behavior: 'smooth' }));
            } catch(e) {}
        }, 2500);
    } else {
        console.log('\n🕹️ Manual Scroll Mode active. Browse/scroll Chrome as desired.');
        console.log('   PDF attachments will download automatically when loaded in feed.');
        console.log('   Press Ctrl+C in this terminal when finished.\n');
    }
}

runLooter().catch(err => {
    console.error('Fatal error running looter:', err);
});

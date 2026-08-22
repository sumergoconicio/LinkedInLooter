#!/usr/bin/env node
/**
 * Module: looter_historical.js
 * Description: Reads LinkedIn Data Export `Shares.csv` or `Posts.csv`, supports date range filtering
 *              (--year=2025, --after=YYYY-MM-DD, --before=YYYY-MM-DD), and harvests PDFs in surgical batches.
 *              Saves files using raw original document IDs/filenames (e.g. 1785338743107.pdf).
 *              Supports ultra-lean media blocking (images/fonts/video aborted by default).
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

const CUSTOM_OUTPUT_DIR = process.env.LINKEDIN_LOOT_DIR || process.argv.find(a => a.startsWith('--output-dir='))?.split('=')[1] || profileConfig.downloadDir;
const DOWNLOAD_DIR = CUSTOM_OUTPUT_DIR ? path.resolve(CUSTOM_OUTPUT_DIR.replace(/^~/, process.env.HOME)) : path.join(process.env.HOME, 'Downloads', 'LinkedIn_PDFs');
const HISTORY_DIR = path.join(__dirname, '..', 'history');

// CLI Date Filters & Flags
const TARGET_YEAR = process.argv.find(a => a.startsWith('--year='))?.split('=')[1];
const AFTER_DATE = process.argv.find(a => a.startsWith('--after='))?.split('=')[1];
const BEFORE_DATE = process.argv.find(a => a.startsWith('--before='))?.split('=')[1];
const FORCE_OVERWRITE = process.argv.includes('--force') || process.argv.includes('-f');
const BLOCK_MEDIA = !process.argv.includes('--load-images');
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

function findSharesCsv() {
    if (process.argv[2] && fs.existsSync(process.argv[2])) {
        return path.resolve(process.argv[2]);
    }

    const possiblePaths = [
        path.join(process.cwd(), 'Shares.csv'),
        path.join(process.cwd(), 'Posts.csv'),
        path.join(process.env.HOME, 'Downloads', 'Shares.csv'),
        path.join(process.env.HOME, 'Downloads', 'Posts.csv')
    ];

    for (const p of possiblePaths) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

function parseUrlsFromCsv(csvPath) {
    const content = fs.readFileSync(csvPath, 'utf8');
    const lines = content.split('\n');
    const records = [];

    lines.forEach(line => {
        const urlMatch = line.match(/https?:\/\/[^\s"',]+\/posts\/[^\s"',]+|https?:\/\/[^\s"',]+\/feed\/update\/urn:li:activity:[^\s"',]+/gi);
        if (!urlMatch) return;

        const url = urlMatch[0].trim();
        const dateMatch = line.match(/\d{4}-\d{2}-\d{2}/);
        const dateStr = dateMatch ? dateMatch[0] : '';

        // Apply Date Filters
        if (TARGET_YEAR && dateStr && !dateStr.startsWith(TARGET_YEAR)) return;
        if (AFTER_DATE && dateStr && dateStr < AFTER_DATE) return;
        if (BEFORE_DATE && dateStr && dateStr > BEFORE_DATE) return;

        records.push({ url, date: dateStr });
    });

    return records;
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

async function runHistoricalLooter() {
    const csvPath = findSharesCsv();
    if (!csvPath) {
        console.error('❌ Could not find Shares.csv or Posts.csv.');
        console.error('   Please provide path to your CSV as command argument:\n');
        console.error('   node scripts/looter_historical.js /path/to/Shares.csv\n');
        process.exit(1);
    }

    console.log('====================================================');
    console.log('🏛️ LinkedIn PDF Looter — Historical Date Filter Mode');
    console.log('====================================================');
    console.log(`📄 CSV Archive : ${csvPath}`);
    console.log(`📁 Target Dir  : ${DOWNLOAD_DIR}`);
    console.log(`📜 History Dir : ${HISTORY_DIR}/ (Partitioned YYYY-MM.json)`);
    console.log(`⚡ Lean Filter : ${BLOCK_MEDIA ? 'ACTIVE (Images/Fonts/Video Aborted)' : 'OFF (All Media Loaded)'}`);
    console.log(`🔄 Force Overwrite: ${FORCE_OVERWRITE ? 'ENABLED (Overwriting existing)' : 'DISABLED (Skipping duplicates)'}`);
    if (TARGET_YEAR) console.log(`📅 Target Year: ${TARGET_YEAR}`);
    if (AFTER_DATE)  console.log(`📅 After Date : ${AFTER_DATE}`);
    if (BEFORE_DATE) console.log(`📅 Before Date: ${BEFORE_DATE}`);

    const records = parseUrlsFromCsv(csvPath);
    console.log(`📌 Filtered   : ${records.length} post URLs matching date criteria\n`);

    if (!fs.existsSync(DOWNLOAD_DIR)) {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    }

    const userDataDir = path.join(process.env.HOME, '.linkedin_looter_chrome_profile');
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

    let newLootCount = 0;
    let consecutiveSkips = 0;
    let currentPostDate = '';

    async function getSinglePostMetadata() {
        try {
            return await page.evaluate(() => {
                const authorElem = document.querySelector('.update-components-actor__title, .feed-shared-actor__title, .update-components-actor__name, .feed-shared-actor__name');
                let author = '';
                if (authorElem) {
                    const authorSpan = authorElem.querySelector('span[aria-hidden="true"], span[dir="ltr"]');
                    author = (authorSpan ? authorSpan.innerText : authorElem.innerText).split('\n')[0].trim();
                }

                const iframe = document.querySelector('iframe[title*="Document player for:"]');
                let docTitle = '';
                if (iframe) {
                    const rawTitle = iframe.getAttribute('title') || '';
                    docTitle = rawTitle.replace(/^Document player for:\s*/i, '').trim();
                }

                return { author, docTitle };
            });
        } catch (e) {
            return { author: '', docTitle: '' };
        }
    }

    async function downloadPdfBinary(pdfUrl, manifestDocTitle = '') {
        const cleanKey = pdfUrl.split('?')[0];
        const rawDocId = extractRawDocId(pdfUrl);
        const rawFilename = `${rawDocId}.pdf`;

        // Check history ledger deduplication first
        const historyExists = isAssetLooted(cleanKey);
        if (historyExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ Previously Downloaded (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${rawFilename}`);

            if (consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
                console.log(`\n🛑 Early Exit Triggered! Encountered ${CONSECUTIVE_SKIP_LIMIT} consecutive files that already exist in destination folder.`);
                console.log(`🎉 Finished loot session. Total new PDFs downloaded: ${newLootCount}`);
                await context.close();
                process.exit(0);
            }
            return;
        }

        const postMeta = await getSinglePostMetadata();
        const postDate = currentPostDate || new Date().toISOString().split('T')[0];
        const yearMonth = postDate.substring(0, 7) || '2026-07';

        const cleanDocTitle = postMeta.docTitle || manifestDocTitle || '';
        const cleanFilename = generateCleanFilename(cleanDocTitle, postMeta.author, postDate, rawDocId);
        const savePath = path.join(DOWNLOAD_DIR, cleanFilename);
        const fileExists = fs.existsSync(savePath);

        if (fileExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ File Already Exists on Disk (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${cleanFilename}`);
            return;
        }

        consecutiveSkips = 0;
        newLootCount++;

        const logTag = (fileExists || historyExists) && FORCE_OVERWRITE ? '🔄 [FORCE OVERWRITE]' : '📥 [HISTORICAL LOOT]';
        console.log(`\n${logTag} #${newLootCount}: ${cleanFilename}`);
        if (postMeta.author || cleanDocTitle) {
            console.log(`   👤 Author: ${postMeta.author || 'Unknown'} | 📄 Title: ${cleanDocTitle || 'Untitled'}`);
        }
        console.log(`   📅 Post Date: ${postDate} | 🆔 Raw ID: ${rawDocId}`);
        console.log(`🔗 ${pdfUrl}`);

        try {
            const actualPath = await downloadUrlDirect(pdfUrl, savePath);
            recordLootedAsset(yearMonth, {
                assetKey: cleanKey,
                postDate: postDate,
                author: postMeta.author || '',
                docTitle: cleanDocTitle,
                savedFilename: cleanFilename,
                downloadedAt: new Date().toISOString()
            });
            console.log(`✅ Saved -> ${actualPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Download failed: ${err.message}`);
        }
    }

    page.on('response', async (response) => {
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
                const manifestDocTitle = data.title || data.documentTitle || data.name || '';
                if (realPdfUrl) await downloadPdfBinary(realPdfUrl, manifestDocTitle);
            } catch (e) {}
        }
    });

    console.log('🚀 Processing filtered post URLs...\n');

    for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        currentPostDate = rec.date;
        console.log(`[${i + 1}/${records.length}] (${rec.date}) Visiting: ${rec.url}`);

        try {
            await page.goto(rec.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
            await page.waitForTimeout(2000);
        } catch (err) {
            console.log(`   ⚠️ Navigation timeout (skipping).`);
        }
    }

    console.log(`\n🎉 Date-Filtered Backfill Complete! Downloaded ${newLootCount} new PDFs.`);
    await context.close();
}

runHistoricalLooter().catch(err => {
    console.error('Fatal error running historical backfill:', err);
});

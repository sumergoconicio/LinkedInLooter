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

// Detect --profile=NAME or shorthand flags like --gabyfrangieh, --gaby-frangieh, --naveensrivatsav
let detectedProfile = process.argv.find(a => a.startsWith('--profile='))?.split('=')[1]?.replace(/[-_]/g, '').toLowerCase();
if (fs.existsSync(PROFILES_DIR)) {
    const profileFiles = fs.readdirSync(PROFILES_DIR).filter(f => f.endsWith('.json'));
    for (const file of profileFiles) {
        const base = file.replace(/\.json$/i, '');
        const normalizedBase = base.replace(/[-_]/g, '').toLowerCase();
        const matched = process.argv.some(arg => {
            const normArg = arg.replace(/^--/, '').replace(/[-_]/g, '').toLowerCase();
            return normArg === normalizedBase || normArg === `profile=${normalizedBase}`;
        });
        if (matched) {
            detectedProfile = base;
            break;
        }
    }
}
const PROFILE_ARG = detectedProfile;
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
const NO_CUTOFF = process.argv.includes('--no-cutoff') || 
                  process.argv.includes('--no-dormant') || 
                  process.argv.includes('--deep-scan') || 
                  process.argv.includes('--infinite-skips') || 
                  process.argv.find(a => a.startsWith('--skip-limit='))?.split('=')[1] === '0';

const rawSkipLimit = parseInt(process.argv.find(a => a.startsWith('--skip-limit='))?.split('=')[1] || String(profileConfig.consecutiveSkipLimit || 25), 10);
const CONSECUTIVE_SKIP_LIMIT = NO_CUTOFF || rawSkipLimit <= 0 ? Infinity : rawSkipLimit;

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

const { execSync } = require('child_process');

function isPostUrnLooted(urlOrUrn) {
    if (!fs.existsSync(HISTORY_DIR) || !urlOrUrn) return false;
    const urnMatch = urlOrUrn.match(/urn:li:[a-zA-Z]+:\d+/i) || urlOrUrn.match(/\d{18,20}/);
    const targetKey = urnMatch ? urnMatch[0] : urlOrUrn;
    const files = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith('.json'));
    for (const f of files) {
        try {
            const items = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, f), 'utf8'));
            if (Array.isArray(items)) {
                for (const item of items) {
                    if (item.postUrn && item.postUrn.includes(targetKey)) return true;
                    if (item.assetKey && item.assetKey.includes(targetKey)) return true;
                    if (item.repoUrl && item.repoUrl.includes(targetKey)) return true;
                }
            }
        } catch (e) {}
    }
    return false;
}

function findExportSource() {
    const cliArg = process.argv.find(a => a.startsWith('--export-zip='))?.split('=')[1] ||
                   process.argv.find(a => a.startsWith('--csv='))?.split('=')[1] ||
                   (process.argv[2] && fs.existsSync(process.argv[2]) ? process.argv[2] : null);

    if (cliArg && fs.existsSync(cliArg)) {
        return path.resolve(cliArg);
    }

    const possiblePaths = [
        path.join(process.env.HOME, 'Downloads', 'LinkedIn exports', 'Complete_LinkedInDataExport_07-29-2026.zip.zip'),
        path.join(process.env.HOME, 'Downloads', 'LinkedIn exports', 'Complete_LinkedInDataExport_07-29-2026.zip'),
        path.join(process.cwd(), 'Shares.csv'),
        path.join(process.cwd(), 'InstantReposts.csv'),
        path.join(process.cwd(), 'Posts.csv'),
        path.join(process.env.HOME, 'Downloads', 'Shares.csv'),
        path.join(process.env.HOME, 'Downloads', 'InstantReposts.csv'),
        path.join(process.env.HOME, 'Downloads', 'Posts.csv')
    ];

    for (const p of possiblePaths) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

function loadPostsFromSource(sourcePath) {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
        return [];
    }

    const records = [];
    const isZip = sourcePath.endsWith('.zip') || sourcePath.includes('.zip');

    if (isZip) {
        try {
            const listOut = execSync(`unzip -l "${sourcePath}"`, { encoding: 'utf8' });
            const files = listOut.split('\n').map(l => l.trim().split(/\s+/).pop()).filter(Boolean);
            const targetFiles = files.filter(f => f.startsWith('InstantReposts') || f.startsWith('Shares'));

            for (const tf of targetFiles) {
                const content = execSync(`unzip -p "${sourcePath}" "${tf}"`, { maxBuffer: 50 * 1024 * 1024, encoding: 'utf8' });
                const lines = content.split('\n');
                for (let i = 1; i < lines.length; i++) {
                    const line = lines[i];
                    const dateMatch = line.match(/^(\d{4}-\d{2}-\d{2})/);
                    if (!dateMatch) continue;
                    const dateStr = dateMatch[1];
                    const urlMatch = line.match(/https?:\/\/[^\s",]+/);
                    if (!urlMatch) continue;
                    let rawUrl = urlMatch[0].trim();
                    try { rawUrl = decodeURIComponent(rawUrl); } catch (e) {}

                    // Apply Date Filters
                    if (TARGET_YEAR && dateStr && !dateStr.startsWith(TARGET_YEAR)) continue;
                    if (AFTER_DATE && dateStr && dateStr < AFTER_DATE) continue;
                    if (BEFORE_DATE && dateStr && dateStr > BEFORE_DATE) continue;

                    records.push({ url: rawUrl, date: dateStr, sourceFile: tf });
                }
            }
        } catch (e) {
            console.error(`⚠️ Error reading zip export: ${e.message}`);
        }
    } else {
        const content = fs.readFileSync(sourcePath, 'utf8');
        const lines = content.split('\n');
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            const dateMatch = line.match(/\d{4}-\d{2}-\d{2}/);
            const dateStr = dateMatch ? dateMatch[0] : '';
            const urlMatch = line.match(/https?:\/\/[^\s"',]+/gi);
            if (!urlMatch) continue;
            let rawUrl = urlMatch[0].trim();
            try { rawUrl = decodeURIComponent(rawUrl); } catch (e) {}

            // Apply Date Filters
            if (TARGET_YEAR && dateStr && !dateStr.startsWith(TARGET_YEAR)) continue;
            if (AFTER_DATE && dateStr && dateStr < AFTER_DATE) continue;
            if (BEFORE_DATE && dateStr && dateStr > BEFORE_DATE) continue;

            records.push({ url: rawUrl, date: dateStr, sourceFile: path.basename(sourcePath) });
        }
    }

    // Sort descending by date
    records.sort((a, b) => b.date.localeCompare(a.date));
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
            if (Array.isArray(items) && items.some(item => item.assetKey === cleanKey || item.repoUrl === cleanKey)) {
                return true;
            }
        } catch (e) {}
    }
    return false;
}

function recordLootedAsset(yearMonth, record) {
    const items = loadHistoryForMonth(yearMonth);
    const keyToMatch = record.assetKey || record.repoUrl;
    const existingIndex = items.findIndex(item => (item.assetKey && item.assetKey === keyToMatch) || (item.repoUrl && item.repoUrl === keyToMatch));
    if (existingIndex >= 0) {
        items[existingIndex] = record;
    } else {
        items.push(record);
    }
    fs.writeFileSync(getHistoryPath(yearMonth), JSON.stringify(items, null, 2), 'utf8');
}

const REPO_KEYWORDS = ['github', 'repo', 'open source', 'open-source', 'apache', 'mit license', 'stars', 'source code', 'pip install', 'pypi', 'git clone'];

function resolveLnkdIn(url) {
    return new Promise((resolve) => {
        if (!url || !url.includes('lnkd.in')) return resolve(url);
        https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                const match = body.match(/<a[^>]*href=[\"\']([^\"\']+)[\"\'][^>]*data-tracking-control-name=[\"\']external_url_click[\"\']/i) ||
                              body.match(/<a[^>]*data-tracking-control-name=[\"\']external_url_click[\"\'][^>]*href=[\"\']([^\"\']+)[\"\']/i);
                if (match) {
                    resolve(match[1]);
                } else {
                    const ghMatch = body.match(/https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9_\-\.\/]+/);
                    resolve(ghMatch ? ghMatch[0] : url);
                }
            });
        }).on('error', () => resolve(url));
    });
}

function extractGitHubRepo(rawUrlOrText) {
    if (!rawUrlOrText) return null;
    const match = rawUrlOrText.match(/https?:\/\/(?:www\.)?github\.com\/([a-zA-Z0-9_\-\.]+)\/([a-zA-Z0-9_\-\.]+)/i);
    if (!match) return null;
    const owner = match[1];
    let repo = match[2].replace(/\.git$/i, '').split('?')[0].split('#')[0];
    if (['topics', 'trending', 'features', 'pricing', 'about', 'explore', 'orgs'].includes(owner.toLowerCase())) {
        return null;
    }
    return {
        owner,
        repo,
        canonicalUrl: `https://github.com/${owner}/${repo}`
    };
}

function generateCleanRepoFilename(author, repoName, dateStr) {
    const cleanAuthor = sanitizeName(author);
    const cleanRepo = sanitizeName(repoName);
    const cleanDate = dateStr || new Date().toISOString().substring(0, 10);
    if (cleanAuthor && cleanRepo) {
        return `${cleanDate}_${cleanAuthor}_${cleanRepo}`;
    }
    if (cleanRepo) {
        return `${cleanDate}_${cleanRepo}`;
    }
    return `${cleanDate}_repo_${Date.now()}`;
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
    const exportPath = findExportSource();
    if (!exportPath) {
        console.error('❌ Could not find LinkedIn Data Export zip or Shares.csv.');
        console.error('   Please provide path to your export zip/csv as command argument:\n');
        console.error('   node scripts/looter_historical.js /path/to/Complete_LinkedInDataExport.zip\n');
        process.exit(1);
    }

    console.log('====================================================');
    console.log('🏛️ LinkedIn Historical Backfill & Repo Harvester');
    console.log('====================================================');
    console.log(`📦 Export Source: ${exportPath}`);
    console.log(`📁 Target Dir   : ${DOWNLOAD_DIR}`);
    console.log(`📜 History Dir  : ${HISTORY_DIR}/ (Partitioned YYYY-MM.json)`);
    console.log(`⚡ Lean Filter  : ${BLOCK_MEDIA ? 'ACTIVE (Images/Fonts/Video Aborted)' : 'OFF (All Media Loaded)'}`);
    console.log(`🔄 Force Overwrite: ${FORCE_OVERWRITE ? 'ENABLED (Overwriting existing)' : 'DISABLED (Skipping duplicates)'}`);
    if (TARGET_YEAR) console.log(`📅 Target Year  : ${TARGET_YEAR}`);
    if (AFTER_DATE)  console.log(`📅 After Date   : ${AFTER_DATE}`);
    if (BEFORE_DATE) console.log(`📅 Before Date  : ${BEFORE_DATE}`);

    const allRecords = loadPostsFromSource(exportPath);
    console.log(`\n📌 Found ${allRecords.length} total historical records matching date criteria.`);

    // Pre-flight History Deduplication
    let skippedHistoryCount = 0;
    const records = [];

    for (const r of allRecords) {
        if (!FORCE_OVERWRITE && isPostUrnLooted(r.url)) {
            skippedHistoryCount++;
        } else {
            records.push(r);
        }
    }

    if (skippedHistoryCount > 0) {
        console.log(`⏩ Pre-flight Deduplication: Skipped ${skippedHistoryCount} posts already recorded in history/*.json.`);
    }
    console.log(`🎯 Active Queue : ${records.length} posts to scan for PDFs & GitHub repos.\n`);

    if (records.length === 0) {
        console.log('🎉 All historical posts in this date range have already been looted! Exiting cleanly.');
        process.exit(0);
    }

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

    async function downloadPdfBinary(pdfUrl, manifestDocTitle = '', transcriptData = null) {
        const cleanKey = pdfUrl.split('?')[0];
        const rawDocId = extractRawDocId(pdfUrl);
        const rawFilename = `${rawDocId}.pdf`;

        // Check history ledger deduplication first
        const historyExists = isAssetLooted(cleanKey);
        if (historyExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ Previously Downloaded (${consecutiveSkips}/${limitDisplay}): ${rawFilename}`);

            if (CONSECUTIVE_SKIP_LIMIT !== Infinity && consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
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
        const saveJsonPath = savePath.replace(/\.pdf$/i, '.json');
        const fileExists = fs.existsSync(savePath);

        if (fileExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ File Already Exists on Disk (${consecutiveSkips}/${limitDisplay}): ${cleanFilename}`);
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

            // Save rich transcript JSON sidecar if available
            if (transcriptData) {
                const sidecarPayload = {
                    metadata: {
                        assetKey: cleanKey,
                        postDate: postDate,
                        author: postMeta.author || '',
                        docTitle: cleanDocTitle,
                        downloadedAt: new Date().toISOString(),
                        pdfFilename: cleanFilename
                    },
                    transcript: transcriptData
                };
                fs.writeFileSync(saveJsonPath, JSON.stringify(sidecarPayload, null, 2), 'utf8');
                console.log(`   📝 Transcript Sidecar -> ${saveJsonPath}`);
            }

            recordLootedAsset(yearMonth, {
                assetType: 'pdf_document',
                assetKey: cleanKey,
                postDate: postDate,
                author: postMeta.author || '',
                docTitle: cleanDocTitle,
                savedFilename: cleanFilename,
                savedJsonFilename: transcriptData ? path.basename(saveJsonPath) : null,
                downloadedAt: new Date().toISOString()
            });
            console.log(`✅ Saved -> ${actualPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Download failed: ${err.message}`);
        }
    }

    async function saveLootedRepo(repoInfo, author = '', postDate = '', postCommentary = '') {
        const canonicalUrl = repoInfo.canonicalUrl;
        if (isAssetLooted(canonicalUrl) && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ Previously Harvested Repo (${consecutiveSkips}/${limitDisplay}): ${repoInfo.owner}/${repoInfo.repo}`);
            if (CONSECUTIVE_SKIP_LIMIT !== Infinity && consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
                console.log(`\n🛑 Early Exit Triggered! Encountered ${CONSECUTIVE_SKIP_LIMIT} consecutive assets that already exist.`);
                console.log(`🎉 Finished loot session. Total new assets harvested: ${newLootCount}`);
                await context.close();
                process.exit(0);
            }
            return;
        }

        const effectiveDate = postDate || currentPostDate || new Date().toISOString().split('T')[0];
        const yearMonth = effectiveDate.substring(0, 7) || '2026-07';

        const cleanBaseFilename = generateCleanRepoFilename(author, repoInfo.repo, effectiveDate);
        const saveUrlPath = path.join(DOWNLOAD_DIR, `${cleanBaseFilename}.url`);
        const saveJsonPath = path.join(DOWNLOAD_DIR, `${cleanBaseFilename}.json`);

        if (fs.existsSync(saveUrlPath) && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ Repo File Already Exists on Disk (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${cleanBaseFilename}.url`);
            return;
        }

        consecutiveSkips = 0;
        newLootCount++;
        console.log(`\n🌟 [HISTORICAL GITHUB REPO LOOT] #${newLootCount}: ${cleanBaseFilename}.url`);
        if (author) console.log(`   👤 Recommended by : ${author}`);
        console.log(`   📦 Repository     : ${repoInfo.owner}/${repoInfo.repo}`);
        console.log(`   🔗 Repo URL       : ${canonicalUrl}`);
        console.log(`   📅 Post Date      : ${effectiveDate}`);

        try {
            // Standard .url internet shortcut file
            const urlContent = `[InternetShortcut]\r\nURL=${canonicalUrl}\r\n`;
            fs.writeFileSync(saveUrlPath, urlContent, 'utf8');
            console.log(`   🌐 Internet Shortcut -> ${saveUrlPath}`);

            // Companion metadata JSON sidecar
            const repoSidecar = {
                metadata: {
                    type: 'github_repository',
                    repoUrl: canonicalUrl,
                    repoOwner: repoInfo.owner,
                    repoName: repoInfo.repo,
                    postAuthor: author || '',
                    postDate: effectiveDate,
                    downloadedAt: new Date().toISOString(),
                    savedUrlFilename: path.basename(saveUrlPath)
                },
                postCommentary: postCommentary || ''
            };
            fs.writeFileSync(saveJsonPath, JSON.stringify(repoSidecar, null, 2), 'utf8');
            console.log(`   📝 Companion Metadata -> ${saveJsonPath}`);

            recordLootedAsset(yearMonth, {
                assetType: 'github_repository',
                assetKey: canonicalUrl,
                repoUrl: canonicalUrl,
                repoOwner: repoInfo.owner,
                repoName: repoInfo.repo,
                postDate: effectiveDate,
                author: author || '',
                savedFilename: path.basename(saveUrlPath),
                savedJsonFilename: path.basename(saveJsonPath),
                downloadedAt: new Date().toISOString()
            });
            console.log(`✅ Saved Repo -> ${saveUrlPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Failed saving repo ${canonicalUrl}: ${err.message}`);
        }
    }

    async function scanAndLootSinglePost() {
        try {
            const postData = await page.evaluate((keywords) => {
                const authorElem = document.querySelector('.update-components-actor__title, .feed-shared-actor__title, .update-components-actor__name, .feed-shared-actor__name');
                let author = '';
                if (authorElem) {
                    const authorSpan = authorElem.querySelector('span[aria-hidden="true"], span[dir="ltr"]');
                    author = (authorSpan ? authorSpan.innerText : authorElem.innerText).split('\n')[0].trim();
                }

                const commElem = document.querySelector('.update-components-update-v2__commentary, .feed-shared-update-v2__description, .update-components-text');
                const commentary = commElem ? commElem.innerText : '';

                const links = Array.from(document.querySelectorAll('a[href]'))
                    .map(a => a.href)
                    .filter(h => h && (h.includes('github.com') || h.includes('lnkd.in')));

                const rawGhMatches = commentary.match(/https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9_\-\.\/]+/gi) || [];
                for (const rgm of rawGhMatches) {
                    if (!links.includes(rgm)) links.push(rgm);
                }

                return { author, commentary, links };
            }, REPO_KEYWORDS);

            for (const rawLink of postData.links) {
                const resolvedUrl = await resolveLnkdIn(rawLink);
                const repoInfo = extractGitHubRepo(resolvedUrl);
                if (repoInfo) {
                    await saveLootedRepo(repoInfo, postData.author, currentPostDate, postData.commentary);
                }
            }
        } catch (e) {}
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
                const derivedPdfUrl = url.includes('feedshare-document-transcript') 
                    ? url.replace('feedshare-document-transcript', 'feedshare-document-pdf-analyzed')
                    : null;
                const realPdfUrl = data.transcribedDocumentUrl || data.documentUrl || data.pdfUrl || derivedPdfUrl;
                const manifestDocTitle = data.title || data.documentTitle || data.name || '';
                if (realPdfUrl) await downloadPdfBinary(realPdfUrl, manifestDocTitle, data);
            } catch (e) {}
        }

        if (url.includes('comment') || url.includes('graphql') || url.includes('voyager')) {
            try {
                const text = await response.text();
                const ghMatches = text.match(/https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9_\-\.\/]+/gi) || [];
                const lnkdMatches = text.match(/https?:\/\/lnkd\.in\/[a-zA-Z0-9_\-]+/gi) || [];
                for (const match of [...ghMatches, ...lnkdMatches]) {
                    const resolvedUrl = await resolveLnkdIn(match);
                    const repoInfo = extractGitHubRepo(resolvedUrl);
                    if (repoInfo) {
                        await saveLootedRepo(repoInfo, '', currentPostDate, '');
                    }
                }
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
            await scanAndLootSinglePost();
        } catch (err) {
            console.log(`   ⚠️ Navigation timeout (skipping).`);
        }
    }

    console.log(`\n🎉 Date-Filtered Backfill Complete! Downloaded ${newLootCount} new assets.`);
    await context.close();
}

runHistoricalLooter().catch(err => {
    console.error('Fatal error running historical backfill:', err);
});

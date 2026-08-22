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

const DEFAULT_TARGET_URL = profileConfig.targetUrl || 'https://www.linkedin.com/';
const TARGET_URL = process.env.LINKEDIN_TARGET_URL || process.argv.find(a => a.startsWith('--url='))?.split('=')[1] || DEFAULT_TARGET_URL;
const CUSTOM_OUTPUT_DIR = process.env.LINKEDIN_LOOT_DIR || process.argv.find(a => a.startsWith('--output-dir='))?.split('=')[1] || profileConfig.downloadDir;
const DOWNLOAD_DIR = CUSTOM_OUTPUT_DIR ? path.resolve(CUSTOM_OUTPUT_DIR.replace(/^~/, process.env.HOME)) : path.join(process.env.HOME, 'Downloads', 'LinkedIn_PDFs');
const HISTORY_DIR = path.join(__dirname, '..', 'history');

// CLI Arguments & Configuration
const AUTO_SCROLL = process.argv.includes('--auto-scroll');
const ONLY_REPOSTS = process.argv.includes('--all-posts') ? false : (process.argv.includes('--only-reposts') ? true : (profileConfig.onlyReposts !== undefined ? profileConfig.onlyReposts : false));
const FORCE_OVERWRITE = process.argv.includes('--force') || process.argv.includes('-f');
const BLOCK_MEDIA = !process.argv.includes('--load-images');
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

async function runLooter() {
    if (!fs.existsSync(DOWNLOAD_DIR)) {
        fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
    }

    let consecutiveSkips = 0;
    let newLootCount = 0;
    let scrollCount = 0;
    let lootingDormant = false;

    console.log('====================================================');
    console.log('📥 LinkedIn Looter — CDP Network & Repo Harvester');
    console.log('====================================================');
    console.log(`👤 Active Profile    : ${profileConfig.profileName || PROFILE_ARG || 'default'}`);
    console.log(`🔗 Target Activity URL: ${TARGET_URL}`);
    console.log(`📁 Target Directory   : ${DOWNLOAD_DIR}`);
    console.log(`📜 History Location   : ${HISTORY_DIR}/ (Partitioned YYYY-MM.json)`);
    console.log(`⚡ Lean Media Filter  : ${BLOCK_MEDIA ? 'ACTIVE (Images/Fonts/Video Aborted)' : 'OFF (All Media Loaded)'}`);
    console.log(`🎯 Content Filter     : ${ONLY_REPOSTS ? 'Reposts Only' : 'All Posts & Reposts'}`);
    console.log(`🕹️ Scroll Mode        : ${AUTO_SCROLL ? `AUTO (Max ${MAX_SCROLLS} scrolls)` : 'MANUAL (Interactive Control)'}`);
    console.log(`🔄 Force Overwrite    : ${FORCE_OVERWRITE ? 'ENABLED (Overwriting existing)' : 'DISABLED (Skipping duplicates)'}`);
    const thresholdDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity 
        ? 'DISABLED (--no-cutoff active, continuous scanning)'
        : `${CONSECUTIVE_SKIP_LIMIT} consecutive items`;
    console.log(`🛑 Duplicate Threshold: ${thresholdDisplay}\n`);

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

                        // Extract clean document title and iframe source
                        const iframe = card.querySelector('iframe');
                        let docTitle = '';
                        let iframeSrc = '';
                        if (iframe) {
                            iframeSrc = iframe.getAttribute('src') || '';
                            const rawTitle = iframe.getAttribute('title') || '';
                            docTitle = rawTitle.replace(/^Document player for:\s*/i, '').trim();
                        }

                        results.push({ isRepost, urn, author, docTitle, iframeSrc });
                    }
                }
                return results;
            });
        } catch (e) {
            return [];
        }
    }

    const sessionEvaluatedPdfs = new Set();
    const sessionEvaluatedRepos = new Set();

    async function downloadPdfBinary(pdfUrl, manifestUrn = '', manifestDocTitle = '', transcriptData = null) {
        const cleanKey = pdfUrl.split('?')[0];
        const rawDocId = extractRawDocId(pdfUrl);
        const rawFilename = `${rawDocId}.pdf`;

        // Only evaluate each unique PDF asset key once per session
        if (sessionEvaluatedPdfs.has(cleanKey) && !FORCE_OVERWRITE) {
            return;
        }
        sessionEvaluatedPdfs.add(cleanKey);

        // Check history ledger deduplication first
        const historyExists = isAssetLooted(cleanKey);
        if (historyExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ Previously Downloaded (${consecutiveSkips}/${limitDisplay}): ${rawFilename}`);

            if (CONSECUTIVE_SKIP_LIMIT !== Infinity && consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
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
                    console.log(`   (Zero compute overhead while Chrome remains open for your manual browsing).`);
                    console.log(`   (Tip: Run with --no-cutoff or --skip-limit=100 to scan through older history).\n`);
                }
            }
            return;
        }

        const cards = await getPostCardsMetadata();
        let cardMeta = { isRepost: true, urn: manifestUrn, author: '', docTitle: manifestDocTitle };
        if (cards.length > 0) {
            // Find specific matching card by URN or doc ID in iframe src
            const matchedCard = cards.find(c => 
                (manifestUrn && c.urn && manifestUrn.includes(c.urn)) ||
                (c.iframeSrc && c.iframeSrc.includes(rawDocId))
            );
            if (matchedCard) {
                cardMeta = matchedCard;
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
        let cleanFilename = generateCleanFilename(cleanDocTitle, cardMeta.author, dateStr, rawDocId);
        let savePath = path.join(DOWNLOAD_DIR, cleanFilename);
        let saveJsonPath = savePath.replace(/\.pdf$/i, '.json');
        let fileExists = fs.existsSync(savePath);

        // Disambiguate collision if same-named file exists but asset is not in history
        if (fileExists && !historyExists && !FORCE_OVERWRITE && !cleanFilename.includes(rawDocId)) {
            cleanFilename = cleanFilename.replace(/\.pdf$/i, `_${rawDocId}.pdf`);
            savePath = path.join(DOWNLOAD_DIR, cleanFilename);
            saveJsonPath = savePath.replace(/\.pdf$/i, '.json');
            fileExists = fs.existsSync(savePath);
        }

        if (fileExists && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ File Already Exists on Disk (${consecutiveSkips}/${limitDisplay}): ${cleanFilename}`);
            if (CONSECUTIVE_SKIP_LIMIT !== Infinity && consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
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
                    console.log(`   (Zero compute overhead while Chrome remains open for your manual browsing).`);
                    console.log(`   (Tip: Run with --no-cutoff or --skip-limit=100 to scan through older history).\n`);
                }
            }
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

            // Save rich transcript JSON sidecar if available
            if (transcriptData) {
                const sidecarPayload = {
                    metadata: {
                        assetKey: cleanKey,
                        postDate: dateStr,
                        author: cardMeta.author || '',
                        docTitle: cleanDocTitle,
                        postUrn: cardMeta.urn || manifestUrn || '',
                        downloadedAt: now.toISOString(),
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
                postDate: dateStr,
                author: cardMeta.author || '',
                docTitle: cleanDocTitle,
                savedFilename: cleanFilename,
                savedJsonFilename: transcriptData ? path.basename(saveJsonPath) : null,
                downloadedAt: now.toISOString()
            });
            console.log(`✅ Saved -> ${actualPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Download failed: ${err.message}`);
        }
    }

    async function scanAndLootReposFromDom() {
        if (lootingDormant) return;
        try {
            const rawCards = await page.evaluate((keywords) => {
                const cards = Array.from(document.querySelectorAll('.feed-shared-update-v2, div[data-urn]'));
                const results = [];
                for (const card of cards) {
                    const urn = card.getAttribute('data-urn') || card.getAttribute('data-id') || card.querySelector('a[href*="activity"]')?.href || '';
                    
                    const authorElem = card.querySelector('.update-components-actor__title, .feed-shared-actor__title, .update-components-actor__name, .feed-shared-actor__name');
                    let author = '';
                    if (authorElem) {
                        const authorSpan = authorElem.querySelector('span[aria-hidden="true"], span[dir="ltr"]');
                        author = (authorSpan ? authorSpan.innerText : authorElem.innerText).split('\n')[0].trim();
                    }

                    const commElem = card.querySelector('.update-components-update-v2__commentary, .feed-shared-update-v2__description, .update-components-text');
                    const commentary = commElem ? commElem.innerText : '';
                    const lowerText = (commentary + ' ' + (card.innerText || '')).toLowerCase();

                    const matchesKw = keywords.some(kw => lowerText.includes(kw));

                    const links = Array.from(card.querySelectorAll('a[href]'))
                        .map(a => a.href)
                        .filter(h => h && (h.includes('github.com') || h.includes('lnkd.in')));

                    const rawGhMatches = commentary.match(/https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9_\-\.\/]+/gi) || [];
                    for (const rgm of rawGhMatches) {
                        if (!links.includes(rgm)) links.push(rgm);
                    }

                    if (matchesKw || links.length > 0) {
                        results.push({ urn, author, commentary, links });
                    }
                }
                return results;
            }, REPO_KEYWORDS);

            for (const item of rawCards) {
                for (const rawLink of item.links) {
                    const resolvedUrl = await resolveLnkdIn(rawLink);
                    const repoInfo = extractGitHubRepo(resolvedUrl);
                    if (repoInfo) {
                        await saveLootedRepo(repoInfo, item.author, item.urn, item.commentary);
                    }
                }
            }
        } catch (e) {}
    }

    async function saveLootedRepo(repoInfo, author = '', postUrn = '', postCommentary = '') {
        const canonicalUrl = repoInfo.canonicalUrl;
        
        // Only evaluate each unique GitHub repo once per session
        if (sessionEvaluatedRepos.has(canonicalUrl) && !FORCE_OVERWRITE) {
            return;
        }
        sessionEvaluatedRepos.add(canonicalUrl);

        if (isAssetLooted(canonicalUrl) && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            const limitDisplay = CONSECUTIVE_SKIP_LIMIT === Infinity ? '∞' : String(CONSECUTIVE_SKIP_LIMIT);
            console.log(`⏩ Previously Harvested Repo (${consecutiveSkips}/${limitDisplay}): ${repoInfo.owner}/${repoInfo.repo}`);
            if (CONSECUTIVE_SKIP_LIMIT !== Infinity && consecutiveSkips >= CONSECUTIVE_SKIP_LIMIT) {
                if (AUTO_SCROLL) {
                    console.log(`\n🛑 Early Exit Triggered! Reached ${CONSECUTIVE_SKIP_LIMIT} consecutive existing assets.`);
                    console.log(`🎉 Finished loot session. Total new assets harvested: ${newLootCount}`);
                    await context.close();
                    process.exit(0);
                } else if (!lootingDormant) {
                    lootingDormant = true;
                    console.log(`\n🛑 [LOOTING DORMANT] Reached ${CONSECUTIVE_SKIP_LIMIT} consecutive previously looted assets.`);
                    console.log(`   You are now browsing in the domain of duplicates.`);
                    console.log(`   Background network interception and DOM scanning are now SUSPENDED.`);
                    console.log(`   (Zero compute overhead while Chrome remains open for your manual browsing).`);
                    console.log(`   (Tip: Run with --no-cutoff or --skip-limit=100 to scan through older history).\n`);
                }
            }
            return;
        }

        const decodedDate = decodeUrnDate(postUrn);
        const now = new Date();
        const yearMonth = decodedDate ? decodedDate.yearMonth : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const dateStr = decodedDate ? decodedDate.dateStr : now.toISOString().split('T')[0];

        const cleanBaseFilename = generateCleanRepoFilename(author, repoInfo.repo, dateStr);
        const saveUrlPath = path.join(DOWNLOAD_DIR, `${cleanBaseFilename}.url`);
        const saveJsonPath = path.join(DOWNLOAD_DIR, `${cleanBaseFilename}.json`);

        if (fs.existsSync(saveUrlPath) && !FORCE_OVERWRITE) {
            consecutiveSkips++;
            console.log(`⏩ Repo File Already Exists on Disk (${consecutiveSkips}/${CONSECUTIVE_SKIP_LIMIT}): ${cleanBaseFilename}.url`);
            return;
        }

        consecutiveSkips = 0;
        newLootCount++;
        console.log(`\n🌟 [NEW GITHUB REPO LOOT] #${newLootCount}: ${cleanBaseFilename}.url`);
        if (author) console.log(`   👤 Recommended by : ${author}`);
        console.log(`   📦 Repository     : ${repoInfo.owner}/${repoInfo.repo}`);
        console.log(`   🔗 Repo URL       : ${canonicalUrl}`);
        if (postUrn) console.log(`   🆔 Post URN       : ${postUrn}`);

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
                    postDate: dateStr,
                    postUrn: postUrn || '',
                    downloadedAt: now.toISOString(),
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
                postDate: dateStr,
                author: author || '',
                savedFilename: path.basename(saveUrlPath),
                savedJsonFilename: path.basename(saveJsonPath),
                downloadedAt: now.toISOString()
            });
            console.log(`✅ Saved Repo -> ${saveUrlPath} (Recorded in history/${yearMonth}.json)`);
        } catch (err) {
            console.error(`❌ Failed saving repo ${canonicalUrl}: ${err.message}`);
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
                const derivedPdfUrl = url.includes('feedshare-document-transcript') 
                    ? url.replace('feedshare-document-transcript', 'feedshare-document-pdf-analyzed')
                    : null;
                const realPdfUrl = data.transcribedDocumentUrl || data.documentUrl || data.pdfUrl || derivedPdfUrl;
                const manifestUrn = data.urn || data.entityUrn || data.activityUrn || '';
                const manifestDocTitle = data.title || data.documentTitle || data.name || '';
                if (realPdfUrl) {
                    await downloadPdfBinary(realPdfUrl, manifestUrn, manifestDocTitle, data);
                }
            } catch (e) {}
        }

        // Intercept background Voyager comment & graphql network streams
        if (url.includes('comment') || url.includes('graphql') || url.includes('voyager')) {
            try {
                const text = await response.text();
                const ghMatches = text.match(/https?:\/\/(?:www\.)?github\.com\/[a-zA-Z0-9_\-\.\/]+/gi) || [];
                const lnkdMatches = text.match(/https?:\/\/lnkd\.in\/[a-zA-Z0-9_\-]+/gi) || [];
                for (const match of [...ghMatches, ...lnkdMatches]) {
                    const resolvedUrl = await resolveLnkdIn(match);
                    const repoInfo = extractGitHubRepo(resolvedUrl);
                    if (repoInfo) {
                        await saveLootedRepo(repoInfo, '', '', '');
                    }
                }
            } catch (e) {}
        }
    });

    console.log(`🔗 Opening direct activity URL: ${TARGET_URL}`);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });

    // Initial DOM scan for repos on page load
    setTimeout(() => scanAndLootReposFromDom(), 3000);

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
                await scanAndLootReposFromDom();
                await page.evaluate(() => window.scrollBy({ top: 800, behavior: 'smooth' }));
            } catch(e) {}
        }, 2500);
    } else {
        console.log('\n🕹️ Manual Scroll Mode active. Browse/scroll Chrome as desired.');
        console.log('   PDF attachments and GitHub .url links will harvest automatically.');
        console.log('   Press Ctrl+C in this terminal when finished.\n');

        setInterval(async () => {
            await scanAndLootReposFromDom();
        }, 3000);
    }
}

runLooter().catch(err => {
    console.error('Fatal error running looter:', err);
});

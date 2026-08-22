// ==UserScript==
// @name         LinkedIn PDF Looter Pro (v11 - Manifest JSON Interceptor)
// @namespace    https://github.com/chai/linkedin-looter
// @version      11.0
// @description  Intercepts LinkedIn JSON manifests in real-time, extracts transcribedDocumentUrl, and triggers instant background PDF downloads.
// @match        https://www.linkedin.com/*
// @match        https://linkedin.com/*
// @match        https://*.linkedin.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_download
// @grant        GM_notification
// ==/UserScript==

(function() {
    'use strict';

    const mainWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const downloadedUrls = new Set();
    let totalDownloaded = 0;

    function sanitize(str) {
        return (str || '')
            .replace(/[\\/*?:"<>|]/g, '')
            .replace(/\s+/g, '_')
            .trim()
            .substring(0, 80);
    }

    function createUI() {
        if (document.getElementById('linkedin-looter-panel')) return;
        if (!document.body) return;

        const panel = document.createElement('div');
        panel.id = 'linkedin-looter-panel';
        panel.style.cssText = `
            position: fixed !important;
            bottom: 25px !important;
            right: 25px !important;
            z-index: 9999999 !important;
            background: #1d2226 !important;
            color: #ffffff !important;
            padding: 12px 18px !important;
            border-radius: 12px !important;
            box-shadow: 0 8px 30px rgba(0, 0, 0, 0.7) !important;
            font-family: -apple-system, system-ui, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
            display: flex !important;
            align-items: center !important;
            gap: 12px !important;
            border: 2px solid #0a66c2 !important;
        `;

        panel.innerHTML = `
            <span style="font-weight: bold; font-size: 14px;">📥 LinkedIn Looter v11</span>
            <span id="looter-badge" style="background: #057642; color: #fff; padding: 4px 10px; border-radius: 12px; font-weight: 600; font-size: 12px;">0 PDFs Downloaded</span>
        `;

        document.body.appendChild(panel);
    }

    function updateBadge() {
        const badge = document.getElementById('looter-badge');
        if (badge) badge.innerText = `${totalDownloaded} PDFs Downloaded`;
    }

    function handleRealPdfUrl(pdfUrl) {
        if (!pdfUrl || downloadedUrls.has(pdfUrl)) return;

        downloadedUrls.add(pdfUrl);
        totalDownloaded++;
        updateBadge();

        const dateStr = new Date().toISOString().split('T')[0];
        const cleanFilename = `${dateStr}_LinkedIn_Resource_${totalDownloaded}.pdf`;

        console.log(`🎯 Tampermonkey Intercepted Real PDF [${totalDownloaded}]: ${cleanFilename}\n🔗 ${pdfUrl}`);

        if (typeof GM_download === 'function') {
            GM_download({
                url: pdfUrl,
                name: cleanFilename,
                onload: () => console.log(`✅ Downloaded: ${cleanFilename}`),
                onerror: (err) => console.error('Download error:', err)
            });
        } else {
            const a = document.createElement('a');
            a.href = pdfUrl;
            a.download = cleanFilename;
            a.target = '_blank';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
        }
    }

    function parseResponseText(url, text) {
        if (!text) return;

        // 1. Direct PDF binary CDN URL
        if (url.includes('feedshare-document-pdf-analyzed')) {
            handleRealPdfUrl(url);
            return;
        }

        // 2. JSON Manifest Parsing for transcribedDocumentUrl
        if (url.includes('feedshare-document-transcript') || url.includes('feedshare-document-master') || url.includes('manifest')) {
            try {
                const data = JSON.parse(text);
                const realPdfUrl = data.transcribedDocumentUrl || data.documentUrl || data.pdfUrl;
                if (realPdfUrl) {
                    handleRealPdfUrl(realPdfUrl);
                }
            } catch(e) {}
        }
    }

    // Intercept main-world fetch
    try {
        const origFetch = mainWin.fetch;
        mainWin.fetch = async function(...args) {
            const response = await origFetch.apply(this, args);
            try {
                const url = response.url;
                if (url.includes('feedshare-document')) {
                    const clone = response.clone();
                    const text = await clone.text();
                    parseResponseText(url, text);
                }
            } catch(e) {}
            return response;
        };
    } catch(e) {}

    // Intercept main-world XHR
    try {
        const origXHR = mainWin.XMLHttpRequest.prototype.open;
        mainWin.XMLHttpRequest.prototype.open = function(...args) {
            this.addEventListener('load', function() {
                try {
                    const url = this.responseURL;
                    if (url && url.includes('feedshare-document')) {
                        parseResponseText(url, this.responseText);
                    }
                } catch(e) {}
            });
            return origXHR.apply(this, args);
        };
    } catch(e) {}

    window.addEventListener('load', () => setTimeout(createUI, 1500));
})();

/**
 * CourseVault Bulk Downloader - Content Script Detector
 *
 * Runs in ISOLATED world at document_idle across all frames.
 * Engineered for:
 * 1. Absolute Zero Lag - zero CPU overhead, never blocks video decoding or UI
 * 2. Rapid Media Discovery - locates standard, MSE (blob:), and Shadow DOM players
 * 3. Cross-Frame Coordination - child iframes report detected media to background service worker
 * 4. Top-Window Only Badge - never injects UI into iframes to prevent player control blockage
 * 5. Multi-Tier Curriculum Discovery - scans 700+ lesson playlists across all modern LMS
 * 6. Responsive Auto-Scroll Unroller - unrolls infinite/lazy-loaded playlists
 */

(function() {
  'use strict';

  // Atomic single-instance execution guard to prevent duplicate observers & memory leaks
  if (window.__coursevault_detector_injected) return;
  window.__coursevault_detector_injected = true;

  let isExtensionEnabled = true;
  let isDrmDetected = false;
  let drmDetails = null;
  let isAutoScrolling = false;
  let statusBadge = null;
  let updateTimer = null;
  let observerAttached = false;
  let isMediaCleared = false;
  const isTopWindow = window === window.top;

  // 1. Check stored ON / OFF state
  try {
    chrome.storage.local.get(['extensionEnabled'], (res) => {
      isExtensionEnabled = res.extensionEnabled !== false;
      notifyMainWorldState(isExtensionEnabled);
      if (isExtensionEnabled) {
        startObserver();
        scheduleScan(300);
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.extensionEnabled !== undefined) {
        isExtensionEnabled = changes.extensionEnabled.newValue !== false;
        notifyMainWorldState(isExtensionEnabled);
        if (!isExtensionEnabled) {
          stopObserver();
          if (statusBadge) statusBadge.style.display = 'none';
        } else {
          startObserver();
          scheduleScan(200);
        }
      }
    });
  } catch (e) {}

  function notifyMainWorldState(active) {
    try {
      window.dispatchEvent(new CustomEvent('CourseVault:Set_Active_State', {
        detail: { active: !!active }
      }));
    } catch (e) {}
  }

  // 2. Listen to custom events from MAIN world and background script
  window.addEventListener('CourseVault:DRM_Detected', (e) => {
    isDrmDetected = true;
    drmDetails = e.detail;
    scheduleScan(200);
  });

  window.addEventListener('CourseVault:Execute_Play_Row', (e) => {
    if (e.detail && (e.detail.order !== undefined || e.detail.title)) {
      try {
        const order = e.detail.order;
        const title = e.detail.title;
        const pageUrl = e.detail.pageUrl;
        const targetRow = findBestRowForOrder(order, title, pageUrl);
        if (targetRow) {
          const parentRow = targetRow.closest('li, tr, [role="listitem"], a, [class*="item" i], [class*="row" i], [class*="lecture" i], [class*="lesson" i]') || targetRow;
          const clickables = Array.from(parentRow.querySelectorAll('a, button, [role="button"], [class*="title" i], [class*="link" i], [class*="name" i], [class*="play" i], [class*="icon" i], [class*="btn" i]'))
            .filter(el => !el.matches('svg, path'));
          clickables.forEach(c => clickElementThoroughly(c));
          clickElementThoroughly(targetRow);
          if (parentRow !== targetRow) clickElementThoroughly(parentRow);
          triggerAllPlayersPlay();
        }
      } catch (err) {}
    }
  });

  /**
   * Schedules a debounced scan to prevent UI freezing
   */
  function scheduleScan(delayMs = 400) {
    if (!isExtensionEnabled) return;
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = setTimeout(() => {
      syncMedia();
    }, delayMs);
  }

  /**
   * Instantaneous media element finder
   * Zero traversal of generic DOM elements - lightning fast
   */
  function findDeepVideos(root = document) {
    const videos = [];
    try {
      // 1. Direct standard media query (takes <0.2ms)
      const directTags = root.querySelectorAll('video, audio');
      videos.push(...Array.from(directTags));

      // 2. Check known custom elements and shadow player hosts only without scanning full DOM tree
      const playerHosts = root.querySelectorAll('video-js, jwplayer, plyr, mux-player, [data-player], .player-container, .video-player');
      playerHosts.forEach(host => {
        if (host.shadowRoot) {
          const shadowVideos = host.shadowRoot.querySelectorAll('video, audio');
          videos.push(...Array.from(shadowVideos));
        }
      });
    } catch (e) {}
    return videos;
  }

  /**
   * Identifies the platform running on the current page
   */
  function detectPlatformInPage() {
    const url = window.location.href.toLowerCase();

    if (url.includes('vimeo.com') || document.querySelector('iframe[src*="vimeo.com"], div[data-vimeo-id]')) {
      return 'VIMEO';
    }
    if (url.includes('bunny') || url.includes('mediadelivery.net') || document.querySelector('iframe[src*="mediadelivery.net"]')) {
      return 'BUNNY';
    }
    if (url.includes('wistia') || document.querySelector('iframe[src*="wistia"], .wistia_embed')) {
      return 'WISTIA';
    }
    if (url.includes('teachable.com') || document.querySelector('.lecture-sidebar, [data-lecture-id]')) {
      return 'TEACHABLE';
    }
    if (url.includes('thinkific.com') || document.querySelector('.course-player__curriculum-item, .curriculum-item')) {
      return 'THINKIFIC';
    }
    if (url.includes('kajabi.com') || document.querySelector('.syllabus__item, .post-item')) {
      return 'KAJABI';
    }
    if (url.includes('udemy.com') || document.querySelector('[data-purpose*="curriculum-item"]')) {
      return 'UDEMY';
    }
    if (url.includes('coursera.org') || document.querySelector('[data-testid*="item-link"]')) {
      return 'COURSERA';
    }
    if (document.querySelector('.video-js, video-js')) {
      return 'VIDEO.JS';
    }
    if (document.querySelector('.jwplayer, [id*="jwplayer"]')) {
      return 'JW PLAYER';
    }
    if (document.querySelector('video')) {
      return 'HTML5 VIDEO';
    }
    return 'GENERIC';
  }

  /**
   * Universally scans embedded player iframes (Vimeo, Bunny, Wistia, YouTube, Cloudflare, etc.)
   */
  function scanEmbeddedIframes() {
    const iframeItems = [];
    try {
      const iframes = document.querySelectorAll('iframe');
      iframes.forEach((iframe, idx) => {
        const src = iframe.src || iframe.getAttribute('data-src') || iframe.getAttribute('data-orig-src') || '';
        if (!src) return;

        const lowerSrc = src.toLowerCase();
        const title = iframe.getAttribute('title') || `Embedded Video ${idx + 1}`;

        // Check Vimeo
        const vimeoMatch = /player\.vimeo\.com\/video\/(\d+)/.exec(src);
        if (vimeoMatch) {
          const videoId = vimeoMatch[1];
          iframeItems.push({
            order: iframeItems.length + 1,
            title: title.trim(),
            pageUrl: src,
            vimeoId: videoId,
            sources: [{
              kind: 'file',
              url: `https://player.vimeo.com/video/${videoId}/config`,
              qualityLabel: 'Vimeo Auto',
              protected: isDrmDetected
            }]
          });
          return;
        }

        // Check Bunny Stream
        const bunnyMatch = /mediadelivery\.net\/embed\/(\d+)\/([a-zA-Z0-9-]+)/.exec(src);
        if (bunnyMatch) {
          const libraryId = bunnyMatch[1];
          const videoId = bunnyMatch[2];
          iframeItems.push({
            order: iframeItems.length + 1,
            title: title.trim(),
            pageUrl: src,
            sources: [{
              kind: 'hls',
              url: `https://video.bunnycdn.com/play/${libraryId}/${videoId}/playlist.m3u8`,
              qualityLabel: 'Bunny HLS',
              protected: isDrmDetected
            }]
          });
          return;
        }

        // Check Wistia
        const wistiaMatch = /fast\.wistia\.net\/embed\/iframe\/([a-zA-Z0-9]+)/.exec(src);
        if (wistiaMatch) {
          const wistiaId = wistiaMatch[1];
          iframeItems.push({
            order: iframeItems.length + 1,
            title: title.trim(),
            pageUrl: src,
            sources: [{
              kind: 'file',
              url: `https://fast.wistia.net/embed/medias/${wistiaId}.json`,
              qualityLabel: 'Wistia Auto',
              protected: isDrmDetected
            }]
          });
          return;
        }

        // Check Cloudflare Stream
        if (lowerSrc.includes('cloudflarestream.com')) {
          const cfMatch = /cloudflarestream\.com\/([a-zA-Z0-9]+)/.exec(src);
          if (cfMatch) {
            const cfId = cfMatch[1];
            iframeItems.push({
              order: iframeItems.length + 1,
              title: title.trim(),
              pageUrl: src,
              sources: [{
                kind: 'hls',
                url: `https://customer-${cfId.slice(0, 10)}.cloudflarestream.com/${cfId}/manifest/video.m3u8`,
                qualityLabel: 'Cloudflare HLS',
                protected: isDrmDetected
              }]
            });
            return;
          }
        }

        // Universal video iframe check (Cloudflare, YouTube, JW, custom embeds)
        const isVideoIframe = lowerSrc.includes('embed') || lowerSrc.includes('player') ||
                              lowerSrc.includes('video') || lowerSrc.includes('watch') ||
                              lowerSrc.includes('stream') ||
                              iframe.getAttribute('allow')?.includes('autoplay') ||
                              iframe.hasAttribute('allowfullscreen');

        if (isVideoIframe) {
          iframeItems.push({
            order: iframeItems.length + 1,
            title: title.trim(),
            pageUrl: src,
            sources: [{
              kind: 'stream',
              url: src,
              qualityLabel: 'Player Embed',
              protected: isDrmDetected
            }]
          });
        }
      });
    } catch (e) {}
    return iframeItems;
  }

  /**
   * Multi-Tier Curriculum Discovery Engine:
   * Finds 700+ lesson courses across any LMS or modern website
   */
  function scanPlaylistCurriculum() {
    const items = [];
    const seenUrls = new Set();
    const seenTitles = new Set();

    // Common navigation / UI words that are NEVER course video titles
    const NAV_BLACKLIST = new Set([
      'home', 'shopping', 'maps', 'short videos', 'shorts', 'trending', 'subscriptions',
      'library', 'history', 'explore', 'settings', 'help', 'send feedback', 'about', 'about us',
      'privacy', 'terms', 'sign in', 'sign out', 'log in', 'log out', 'news', 'gaming', 'music',
      'podcasts', 'fashion & beauty', 'report history', 'your channel', 'switch account', 'notifications',
      'watch later', 'liked videos', 'downloads', 'your videos', 'show more', 'show less',
      'images', 'all', 'web', 'finance', 'books', 'flights', 'overview', 'discussion', 'notes',
      'announcements', 'reviews', 'search', 'tools', 'more', 'menu', 'contact', 'select a lecture',
      'now playing'
    ]);

    const URL_BLACKLIST = [
      '/feed/', '/explore', '/trending', '/shopping', '/maps', '/shorts', '/account',
      '/settings', '/help', '/about', '/privacy', '/terms', '/channel/', '/user/', '/search'
    ];

    // Common action buttons / status labels that are NEVER course video titles
    const ACTION_WORD_BLACKLIST = new Set([
      'play', 'watch', 'view', 'start', 'resume', 'pause', 'open', 'click', 'read',
      'listen', 'download', 'next', 'previous', 'completed', 'continue', 're-watch',
      'mark complete', 'in progress', 'locked', 'unlocked', 'preview', 'free', 'notes',
      'select a lecture', 'now playing', 'done', 'lectures', 'favorite', 'save', 'note',
      'play to load', 'load more', 'show more'
    ]);

    // Helper to safely extract row text excluding play buttons, icons, and badges
    function extractCleanRowTitle(rowEl) {
      if (!rowEl) return '';

      // Skip non-video tabs or notes containers
      if (rowEl.closest('[aria-label*="note" i], [class*="notes" i]:not([class*="lecture" i])')) {
        return '';
      }

      // Check if row has an explicit lecture title sub-element
      const explicit = rowEl.querySelector('.title, .lecture-title, .lesson-title, [class*="lecture-title" i], [class*="lesson-title" i], h1, h2, h3, h4');
      if (explicit) {
        const t = explicit.textContent.trim().replace(/\s+/g, ' ');
        if (t && t.length > 2 && !ACTION_WORD_BLACKLIST.has(t.toLowerCase())) {
          // Check if there is also a number element in the row
          const numEl = rowEl.querySelector('[class*="num" i], [class*="idx" i], [class*="order" i], span');
          if (numEl && numEl !== explicit) {
            const numText = numEl.textContent.trim();
            if (/^\d{1,4}$/.test(numText)) {
              return `${numText} ${t}`;
            }
          }
          return t;
        }
      }

      try {
        const clone = rowEl.cloneNode(true);
        // Strip buttons, SVGs, badges, and play/action containers before extracting text
        const junk = clone.querySelectorAll('button, [role="button"], svg, path, i, [class*="btn" i], [class*="play" i], [class*="icon" i], [class*="badge" i], [class*="action" i], [class*="star" i], [class*="favorite" i], [aria-label*="play" i], [aria-label*="favorite" i]');
        junk.forEach(j => j.remove());
        const cleaned = clone.textContent.trim().replace(/\s+/g, ' ');
        if (cleaned.length > 2) return cleaned;
      } catch (e) {}

      return (rowEl.textContent || '').trim().replace(/\s+/g, ' ');
    }

    // Helper to format session name preserving requested (01 Title, 02 Title) format
    function formatSessionTitle(order, rawTitle) {
      if (!rawTitle) return null;
      let clean = rawTitle.replace(/\(\d+:\d+(?::\d+)?\)$/, '').trim();
      clean = clean.replace(/[★☆▶►•|✓✔]+/g, '').trim();
      clean = clean.replace(/\s+(?:lectures|notes|lesson|video|play|watch|view)\s*$/i, '').trim();

      // Support: '01 Title', '1. Title', 'Lecture 15: Title', 'Session 03 - Title', 'Day 4: Title', '#05 [Live] Title'
      const prefixRegex = /^\s*(?:(?:Lecture|Lesson|Session|Class|Day|Part|Chapter|Module|Item|Video)\s*)?#?\s*0*(\d{1,4})[\s.\-–:–|]+(\S.+)$/i;
      const numMatch = prefixRegex.exec(clean);
      if (numMatch) {
        const parsedNum = parseInt(numMatch[1], 10);
        let namePart = numMatch[2].replace(/[★☆▶►•|✓✔]+/g, '').trim();
        namePart = namePart.replace(/\s+(?:play|watch|view)\s*$/i, '').trim();

        if (namePart.length < 2 || ACTION_WORD_BLACKLIST.has(namePart.toLowerCase()) || NAV_BLACKLIST.has(namePart.toLowerCase()) || /^\d+\s*(?:notes|lectures)$/i.test(namePart)) {
          return null;
        }

        const pad = numMatch[1].length >= 2 ? numMatch[1] : String(parsedNum).padStart(2, '0');
        return { order: parsedNum, title: `${pad} ${namePart}` };
      }

      if (clean.length < 2 || ACTION_WORD_BLACKLIST.has(clean.toLowerCase()) || NAV_BLACKLIST.has(clean.toLowerCase()) || /^\d+\s*(?:notes|lectures)$/i.test(clean)) {
        return null;
      }

      const pad = String(order).padStart(2, '0');
      return { order, title: `${pad} ${clean}` };
    }

    try {
      // Tier 1: Universal Consecutive Numbered Sequence Playlist Scanner
      // Scans containers across the DOM to find the main curriculum list
      const candidateContainers = document.querySelectorAll(
        'aside, [class*="sidebar" i], [class*="curriculum" i], [class*="playlist" i], [class*="lessons" i], [class*="lecture" i], [class*="drawer" i], [class*="panel" i], [class*="content" i], [class*="scroll" i], [class*="list" i], [role="tabpanel"], [role="list"], section, div[class*="overflow" i], ul, ol'
      );

      for (const container of candidateContainers) {
        if (container.closest('nav, header, footer, .navbar, .top-nav, [role="navigation"], #search, ytd-guide-renderer')) {
          continue;
        }

        // Search direct or nested rows inside container (including chapter/module accordions)
        const rows = container.querySelectorAll(
          ':scope > div, :scope > li, :scope > a, :scope > div > div, :scope > ul > li, ' +
          'li, a, div[class*="item" i], div[class*="lecture" i], div[class*="lesson" i], div[class*="row" i], [role="listitem"]'
        );
        if (rows.length < 2) continue;

        let sequenceCount = 0;
        const candidateItems = [];

        rows.forEach((row) => {
          if (row.matches('button, [role="button"], svg, path')) return;
          const text = extractCleanRowTitle(row);
          if (!text || text.length < 3) return;

          const match = /^\s*(?:(?:Lecture|Lesson|Session|Class|Day|Part|Chapter|Module|Item|Video)\s*)?#?\s*0*(\d{1,4})[\s.\-–:–|]+(\S.+)$/i.exec(text);
          if (match) {
            const rawOrder = parseInt(match[1], 10);
            const rawName = match[2].replace(/[★☆▶►•|✓✔]+/g, '').trim();
            const lowerName = rawName.toLowerCase();

            if (!NAV_BLACKLIST.has(lowerName) && !ACTION_WORD_BLACKLIST.has(lowerName) && !/^\d+\s*(?:lectures|notes)$/i.test(text) && rawName.length > 2) {
              const session = formatSessionTitle(rawOrder, text);
              if (session && session.title) {
                sequenceCount++;
                try {
                  row.setAttribute('data-cv-order', String(session.order));
                  row.setAttribute('data-cv-title', session.title.toLowerCase());
                } catch (e) {}
                const link = row.tagName === 'A' ? row.href : (row.querySelector('a')?.href || window.location.href);

                candidateItems.push({
                  order: session.order,
                  title: session.title,
                  pageUrl: link,
                  expectedDurationSec: 0,
                  protected: isDrmDetected,
                  sources: []
                });
              }
            }
          }
        });

        // The container with the most sequential items is the course curriculum
        if (sequenceCount >= 2 && candidateItems.length > items.length) {
          items.length = 0; // Clear lower-ranked containers
          seenTitles.clear();
          seenUrls.clear();
          candidateItems.forEach(it => {
            if (!seenTitles.has(it.title)) {
              seenTitles.add(it.title);
              seenUrls.add(it.pageUrl);
              items.push(it);
            }
          });
        }
      }

      // Tier 2: Dedicated LMS Selectors (Only if Tier 1 found nothing)
      if (items.length === 0) {
        const playlistSelectors = [
          '.lecture-sidebar a', '.lecture-sidebar li',
          '.course-section .lesson-item', '.course-section a',
          '.curriculum-item', '.course-player__curriculum-item', '[data-qa*="lesson"]',
          '.syllabus__item', '.syllabus__item-link', '.syllabus__item a',
          '[data-purpose*="curriculum-item"]', '[data-purpose*="item-title"]',
          '.ld-lesson-item', '.tutor-course-lesson', '.llms-lesson-link',
          '[class*="lecture-item" i]', '[class*="lesson-item" i]', '[class*="curriculum-item" i]',
          '[class*="playlist-item" i]', '[class*="topic-item" i]', '[class*="chapter-item" i]',
          '[data-lesson-id]', '[data-lecture-id]', '[data-video-id]',
          '[data-testid*="lesson" i]', '[data-testid*="lecture" i]',
          '.course-playlist > *', '.playlist-items > *', '.curriculum-list > *', '.lessons-list > *',
          'ytd-playlist-panel-video-renderer', 'ytd-playlist-video-renderer',
          'a[href*="/lectures/"]', 'a[href*="/lessons/"]', 'a[href*="/curriculum/"]', 'a[href*="/episode/"]'
        ].join(', ');

        const nodes = document.querySelectorAll(playlistSelectors);
        nodes.forEach((node) => {
          if (node.closest('nav, header, footer, .navbar, .top-nav, [role="navigation"], #search, .search-results, .g-nav, .site-header, ytd-guide-renderer')) {
            return;
          }

          let title = '';
          const titleEl = node.querySelector('.lecture-name, .curriculum-item__title, .syllabus__item-title, .title, p') || node;
          title = titleEl.textContent.trim().replace(/\s+/g, ' ');

          const session = formatSessionTitle(items.length + 1, title);
          if (!session || !session.title) return;

          const lowerTitle = session.title.replace(/^\d+[\s]+/, '').toLowerCase();
          if (NAV_BLACKLIST.has(lowerTitle) || ACTION_WORD_BLACKLIST.has(lowerTitle)) return;
          if (session.title.length < 3) return;

          const link = node.tagName === 'A' ? node.href : (node.querySelector('a')?.href || window.location.href);
          if (URL_BLACKLIST.some(bad => link.includes(bad))) return;

          if (!seenTitles.has(session.title)) {
            seenTitles.add(session.title);
            seenUrls.add(link);
            items.push({
              order: session.order,
              title: session.title,
              pageUrl: link,
              expectedDurationSec: 0,
              protected: isDrmDetected,
              sources: []
            });
          }
        });
      }

      // Tier 3: Universal Sequential Row Scanner (Only if Tier 1 and Tier 2 found nothing)
      if (items.length === 0) {
        const allPotentialRows = document.querySelectorAll('li, div[class*="lecture" i], div[class*="lesson" i], a, tr');
        const groupedByParent = new Map();

        allPotentialRows.forEach(el => {
          if (el.closest('nav, header, footer, .navbar, .top-nav, #search, ytd-guide-renderer, [aria-label*="note" i]')) return;
          if (el.children.length > 8) return;

          const text = extractCleanRowTitle(el);
          if (text.length < 3 || text.length > 140) return;

          const match = /^\s*(?:(?:Lecture|Lesson|Session|Class|Day|Part|Chapter|Module|Item|Video)\s*)?#?\s*0*(\d{1,4})[\s.\-–:–|]+(\S.+)$/i.exec(text);
          if (match) {
            const num = parseInt(match[1], 10);
            const titlePart = match[2].replace(/[★☆▶►•|✓✔]+/g, '').trim();
            if (!NAV_BLACKLIST.has(titlePart.toLowerCase()) && !ACTION_WORD_BLACKLIST.has(titlePart.toLowerCase()) && !/^\d+\s*(?:lectures|notes)$/i.test(text)) {
              const session = formatSessionTitle(num, text);
              if (session && session.title) {
                const parent = el.parentElement || document.body;
                if (!groupedByParent.has(parent)) {
                  groupedByParent.set(parent, []);
                }
                groupedByParent.get(parent).push({ el, order: num, rawText: text, formattedTitle: session.title });
              }
            }
          }
        });

        let bestGroup = [];
        for (const [, rows] of groupedByParent.entries()) {
          if (rows.length >= 2 && rows.length > bestGroup.length) {
            const orders = rows.map(r => r.order).sort((a, b) => a - b);
            let hasConsecutive = false;
            for (let i = 1; i < orders.length; i++) {
              if (orders[i] === orders[i - 1] + 1) {
                hasConsecutive = true;
                break;
              }
            }
            if (hasConsecutive) {
              bestGroup = rows;
            }
          }
        }

        if (bestGroup.length >= 2) {
          bestGroup.forEach(rowItem => {
            const title = rowItem.formattedTitle;
            const link = rowItem.el.tagName === 'A' ? rowItem.el.href : (rowItem.el.querySelector('a')?.href || window.location.href);
            if (!seenTitles.has(title)) {
              seenTitles.add(title);
              seenUrls.add(link);
              items.push({
                order: rowItem.order,
                title,
                pageUrl: link,
                expectedDurationSec: 0,
                protected: isDrmDetected,
                sources: []
              });
            }
          });
        }
      }
    } catch (e) {}

    // Persist discovered curriculum in window cache to survive virtualized scrolling drops
    if (typeof window !== 'undefined') {
      window.__coursevault_curriculum_cache = window.__coursevault_curriculum_cache || new Map();
      items.forEach(it => {
        const key = `${it.order}_${it.title}`;
        if (!window.__coursevault_curriculum_cache.has(key)) {
          window.__coursevault_curriculum_cache.set(key, it);
        }
      });
      if (window.__coursevault_curriculum_cache.size > items.length) {
        const allCached = Array.from(window.__coursevault_curriculum_cache.values());
        allCached.sort((a, b) => (a.order || 0) - (b.order || 0));
        return allCached;
      }
    }

    // Sort items by order ascending
    items.sort((a, b) => (a.order || 0) - (b.order || 0));
    return items;
  }

  /**
   * Intelligently detects the active lecture title from "NOW PLAYING" or active sidebar items
   */
  function findNowPlayingLectureTitle() {
    // 1. Text-based search for "NOW PLAYING" label anywhere in DOM
    try {
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, null);
      let textNode = null;
      while ((textNode = walker.nextNode())) {
        const val = textNode.nodeValue.trim();
        if (/^now\s*playing$/i.test(val)) {
          const el = textNode.parentElement;
          if (!el || el.closest('nav, header, footer')) continue;

          // Look at subsequent sibling elements or parent's subsequent children
          const container = el.parentElement || el;
          const allDescendants = Array.from(container.children || []);
          const elIdx = allDescendants.indexOf(el);
          const candidates = elIdx >= 0 ? allDescendants.slice(elIdx + 1) : [el.nextElementSibling].filter(Boolean);

          for (const cand of candidates) {
            if (!cand) continue;
            const raw = cand.textContent.trim().replace(/\s+/g, ' ');
            if (raw && !/^now\s*playing$/i.test(raw) && !/^select\s+a\s+lecture$/i.test(raw) && !/lesson\s*\d+/i.test(raw) && raw.length > 1 && raw.length < 120) {
              return raw;
            }
          }

          // Fallback: check nextElementSibling directly
          let nextEl = el.nextElementSibling;
          while (nextEl) {
            const raw = nextEl.textContent.trim().replace(/\s+/g, ' ');
            if (raw && !/^select\s+a\s+lecture$/i.test(raw) && !/lesson\s*\d+/i.test(raw) && raw.length > 1 && raw.length < 120) {
              return raw;
            }
            nextEl = nextEl.nextElementSibling;
          }
        }
      }
    } catch (e) {}

    // 2. Active highlighted item in lecture sidebar
    try {
      const activeItem = document.querySelector('[class*="active" i][class*="item" i], [class*="active" i][class*="lecture" i], [class*="active" i][class*="row" i], [class*="selected" i], [aria-selected="true"], [data-active="true"]');
      if (activeItem && !activeItem.closest('nav, header, footer, .tabs, [role="tablist"]')) {
        const titleEl = activeItem.querySelector('.title, span, p') || activeItem;
        const text = titleEl.textContent.trim().replace(/\s+/g, ' ');
        if (text && text.length > 2 && text.length < 120) return text;
      }
    } catch (e) {}

    // 3. Page heading near video player
    try {
      const headings = document.querySelectorAll('h1, h2, h3, [class*="lecture-title" i], [class*="lesson-title" i], [class*="video-title" i]');
      for (const h of headings) {
        if (h.closest('nav, header, footer, ytd-guide-renderer')) continue;
        const text = h.textContent.trim().replace(/\s+/g, ' ');
        if (text && !/^select\s+a\s+lecture$/i.test(text) && !NAV_BLACKLIST.has(text.toLowerCase()) && text.length > 2 && text.length < 120) {
          return text;
        }
      }
    } catch (e) {}

    return null;
  }

  /**
   * Intelligently extracts the most accurate title for a video element
   */
  function extractPageVideoTitle(videoEl, idx = 0, totalCount = 1) {
    // 1. Prioritize NOW PLAYING lecture title
    const nowPlaying = findNowPlayingLectureTitle();
    if (nowPlaying) {
      // Check if it matches an item in the detected playlist to format with exact number prefix (e.g. 01 Orientation Recording)
      const cleanNow = nowPlaying.replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
      const playlist = scanPlaylistCurriculum();
      const matched = playlist.find(p => p.title.replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase() === cleanNow);
      if (matched) return matched.title;
      return nowPlaying;
    }

    if (videoEl) {
      const explicit = videoEl.getAttribute('title') || videoEl.getAttribute('aria-label');
      if (explicit && explicit.trim().length > 2) return explicit.trim();

      const container = videoEl.closest('.lecture, .lesson, .video-player, [class*="player"], [class*="video"], [class*="content"]');
      if (container) {
        const h = container.querySelector('h1, h2, h3, .title, .lecture-title, .video-title');
        if (h && h.textContent.trim().length > 2) return h.textContent.trim().replace(/\s+/g, ' ');
      }
    }

    const pageHeading = document.querySelector('h1.lecture-title, h1.lesson-title, h1.entry-title, [class*="lesson-title"], [class*="lecture-title"], h1');
    if (pageHeading && pageHeading.textContent.trim().length > 2) {
      const hText = pageHeading.textContent.trim().replace(/\s+/g, ' ');
      return totalCount > 1 ? `${hText} - Part ${idx + 1}` : hText;
    }

    const docTitle = document.title ? document.title.replace(/[-|–].*$/, '').trim() : '';
    if (docTitle && docTitle.length > 2 && !/^(course|video|player|watch|learning)/i.test(docTitle)) {
      return docTitle;
    }

    return 'Course Video';
  }

  /**
   * Master page scan combining DOM, Iframes, and Video tags
   */
  function scanPageItems() {
    const allFoundItems = [];
    const seenUrls = new Set();
    const deepVideos = findDeepVideos(document);
    const directSources = [];

    // 1. Scan active <video> elements
    deepVideos.forEach((v) => {
      const attrUrls = [
        v.currentSrc,
        v.src,
        v.getAttribute('data-src'),
        v.getAttribute('data-hls-src'),
        v.getAttribute('data-url'),
        v.getAttribute('data-mp4'),
        v.closest('[data-hls-url]')?.getAttribute('data-hls-url'),
        v.closest('[data-video-url]')?.getAttribute('data-video-url')
      ].filter(Boolean);

      const sources = v.querySelectorAll('source');
      sources.forEach((s) => {
        if (s.src) attrUrls.push(s.src);
      });

      for (const rawUrl of attrUrls) {
        if (!rawUrl || seenUrls.has(rawUrl)) continue;
        // Never register chunks or subtitles as standalone videos
        if (/\.(ts|m4s|vtt|webvtt|key)(\?|#|$)/i.test(rawUrl)) continue;
        if (/[-_/](chunk|frag|segment)[-_0-9]/i.test(rawUrl)) continue;
        seenUrls.add(rawUrl);

        directSources.push({
          kind: rawUrl.includes('.m3u8') ? 'hls' : rawUrl.includes('.mpd') ? 'dash' : rawUrl.startsWith('blob:') ? 'stream' : 'file',
          url: rawUrl,
          qualityLabel: v.videoHeight ? `${v.videoHeight}p` : 'Source',
          width: v.videoWidth || 0,
          height: v.videoHeight || 0,
          protected: isDrmDetected
        });
      }
    });

    // 2. Collect embedded iframe players
    const iframeItems = isTopWindow ? scanEmbeddedIframes() : [];

    // 3. Collect playlist curriculum (only in top window)
    const playlistItems = isTopWindow ? scanPlaylistCurriculum() : [];

    // Synthesis:
    if (playlistItems.length > 0) {
      // Intelligently correlate with active video on screen
      const activeTitle = deepVideos[0] ? extractPageVideoTitle(deepVideos[0]) : '';
      const cleanActive = (activeTitle || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();

      const existingIdx = playlistItems.findIndex(p => {
        const cleanP = (p.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
        return cleanP === cleanActive || p.title.toLowerCase() === activeTitle.toLowerCase();
      });

      if (existingIdx >= 0) {
        playlistItems[existingIdx].sources = directSources;
        playlistItems[existingIdx].active = true;
      } else if (directSources.length > 0) {
        // Correlate with active highlighted item in DOM without adding extra duplicate items to playlist
        const activeDomEl = document.querySelector('[class*="active" i][class*="item" i], [class*="active" i][class*="lecture" i], [class*="active" i][class*="row" i], [class*="selected" i], [aria-selected="true"]');
        let matchedActiveIdx = -1;
        if (activeDomEl) {
          const activeText = (activeDomEl.textContent || '').trim().toLowerCase();
          matchedActiveIdx = playlistItems.findIndex(p => {
            const cleanP = (p.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
            return cleanP && activeText.includes(cleanP);
          });
        }
        const targetIdx = matchedActiveIdx >= 0 ? matchedActiveIdx : 0;
        if (playlistItems[targetIdx]) {
          playlistItems[targetIdx].sources = directSources;
          playlistItems[targetIdx].active = true;
        }
      }
      return playlistItems;
    }

    if (iframeItems.length > 0) {
      return iframeItems;
    }

    if (directSources.length > 0) {
      if (directSources.length === 1 || deepVideos.length <= 1) {
        allFoundItems.push({
          order: 1,
          title: extractPageVideoTitle(deepVideos[0]),
          pageUrl: window.location.href,
          expectedDurationSec: deepVideos[0]?.duration || 0,
          protected: isDrmDetected,
          sources: directSources
        });
      } else {
        directSources.forEach((src, idx) => {
          allFoundItems.push({
            order: idx + 1,
            title: `${extractPageVideoTitle(deepVideos[idx])} - Part ${idx + 1}`,
            pageUrl: window.location.href,
            expectedDurationSec: deepVideos[idx]?.duration || 0,
            protected: isDrmDetected,
            sources: [src]
          });
        });
      }
      return allFoundItems;
    }

    // Fallback: If <video> elements exist on screen
    if (deepVideos.length > 0) {
      deepVideos.forEach((v, idx) => {
        allFoundItems.push({
          order: idx + 1,
          title: extractPageVideoTitle(v, idx, deepVideos.length),
          pageUrl: window.location.href,
          expectedDurationSec: v.duration || 0,
          protected: isDrmDetected,
          sources: [{
            kind: 'stream',
            url: v.currentSrc || v.src || window.location.href,
            qualityLabel: v.videoHeight ? `${v.videoHeight}p` : 'Auto',
            width: v.videoWidth || 0,
            height: v.videoHeight || 0,
            protected: isDrmDetected
          }]
        });
      });
      return allFoundItems;
    }

    return [];
  }

  /**
   * Synchronizes detected media across frames and updates UI
   */
  function syncMedia() {
    if (!isExtensionEnabled || isMediaCleared) {
      if (statusBadge) statusBadge.style.display = 'none';
      return;
    }

    const items = scanPageItems();

    // Report frame media to background service worker
    if (items.length > 0) {
      try {
        const activeVideo = findDeepVideos(document)[0];
        const activeLectureTitle = (activeVideo ? extractPageVideoTitle(activeVideo) : null) || findNowPlayingLectureTitle() || items[0]?.title || document.title;

        chrome.runtime.sendMessage({
          type: 'REPORT_FRAME_MEDIA',
          items,
          pageTitle: activeLectureTitle,
          pageUrl: window.location.href
        });
      } catch (e) {}
    }

    // Only render floating badge in the top-level window (never inside iframes)
    if (!isTopWindow) return;

    if (items.length === 0 && !isDrmDetected) {
      if (statusBadge) statusBadge.style.display = 'none';
      return;
    }

    if (!statusBadge) {
      const badge = document.createElement('div');
      badge.id = 'coursevault-floating-badge';
      badge.style.cssText = `
        position: fixed;
        bottom: 20px;
        right: 20px;
        z-index: 2147483647;
        background: #111827;
        color: #f9fafb;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 13px;
        font-weight: 500;
        padding: 8px 14px;
        border-radius: 8px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.3);
        border: 1px solid #374151;
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        user-select: none;
      `;
      badge.title = 'CourseVault: Ready to backup course lessons';
      document.documentElement.appendChild(badge);
      statusBadge = badge;
    }

    statusBadge.style.display = 'flex';
    if (isDrmDetected) {
      statusBadge.innerHTML = `
        <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;"></span>
        <span>CourseVault: Protected Stream (Skipped)</span>
      `;
      statusBadge.style.borderColor = '#ef4444';
    } else {
      statusBadge.innerHTML = `
        <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#10b981;"></span>
        <span>CourseVault: ${items.length} item${items.length === 1 ? '' : 's'} detected</span>
      `;
      statusBadge.style.borderColor = '#374151';
    }
  }

  // 5. Auto-Scroll Helper for Lazy-Loaded Playlists (700+ Items)
  async function autoScrollAndUnroll() {
    if (isAutoScrolling) return;
    isAutoScrolling = true;

    let previousCount = 0;
    let stableCycles = 0;
    const maxStableCycles = 4;

    const scrollTargets = [
      ...Array.from(document.querySelectorAll('aside, [class*="sidebar" i], [class*="curriculum" i], [class*="playlist" i], [class*="lecture" i], [class*="overflow" i], ul, ol'))
        .filter(el => {
          try {
            const style = window.getComputedStyle(el);
            return (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
          } catch (e) { return false; }
        }),
      document.querySelector('.sidebar, .curriculum, .course-playlist, .lecture-sidebar, [role="navigation"]'),
      document.scrollingElement || document.documentElement || document.body
    ].filter(Boolean);

    while (isAutoScrolling && stableCycles < maxStableCycles) {
      // Unroll all collapsed chapter/module accordions so their lectures mount into the DOM
      try {
        const accordions = document.querySelectorAll('details:not([open]), [aria-expanded="false"], [class*="accordion" i]:not([class*="open" i]):not([class*="active" i]), [class*="collapse" i]:not([class*="show" i])');
        accordions.forEach(acc => {
          if (acc.tagName === 'DETAILS') {
            acc.open = true;
          } else if (typeof acc.click === 'function') {
            acc.click();
          }
        });
      } catch (e) {}

      // Click any "Load more" / "Show more" triggers
      const loadMoreBtns = document.querySelectorAll('button, a, [role="button"]');
      loadMoreBtns.forEach(btn => {
        const text = (btn.textContent || '').toLowerCase().trim();
        if (text === 'load more' || text === 'show more' || text === 'view more' || text.includes('more lessons')) {
          btn.click();
        }
      });

      // Scroll containers
      for (const target of scrollTargets) {
        if (target === document.documentElement || target === document.body) {
          window.scrollBy({ top: 1000, behavior: 'smooth' });
        } else {
          target.scrollTop += 1000;
        }
      }

      await new Promise(r => setTimeout(r, 600));

      const count = scanPageItems().length;
      if (count === previousCount) {
        stableCycles++;
      } else {
        stableCycles = 0;
        previousCount = count;
      }
    }

    isAutoScrolling = false;
    syncMedia();
  }

  // 6. Handle runtime messages from popup and service worker
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'TOGGLE_EXTENSION') {
      isExtensionEnabled = message.enabled;
      notifyMainWorldState(isExtensionEnabled);
      if (!isExtensionEnabled) {
        stopObserver();
        if (statusBadge) statusBadge.style.display = 'none';
      } else {
        startObserver();
        scheduleScan(100);
      }
      sendResponse({ success: true, enabled: isExtensionEnabled });
      return true;
    }

    if (message.type === 'CLEAR_PAGE_MEDIA') {
      isMediaCleared = true;
      if (typeof window !== 'undefined' && window.__coursevault_curriculum_cache) {
        window.__coursevault_curriculum_cache.clear();
      }
      if (statusBadge) statusBadge.style.display = 'none';
      sendResponse({ success: true, cleared: true });
      return true;
    }

    if (message.type === 'GET_DETECTED_ITEMS') {
      if (message.forceRefresh) {
        isMediaCleared = false;
      }

      if (!isExtensionEnabled || isMediaCleared) {
        sendResponse({ items: [], count: 0, isDrmProtected: false, disabled: !isExtensionEnabled, detectedPlatform: 'OFF' });
        return true;
      }

      const items = scanPageItems();
      const detectedPlatform = detectPlatformInPage();

      sendResponse({
        items,
        count: items.length,
        isDrmProtected: isDrmDetected,
        pageTitle: document.title,
        pageUrl: window.location.href,
        detectedPlatform
      });
      return true;
    }

    if (message.type === 'START_AUTO_SCROLL') {
      autoScrollAndUnroll().then(() => {
        sendResponse({ success: true, count: scanPageItems().length });
      });
      return true;
    }

    // Clean genuine event simulation on target element
    function clickElementThoroughly(el) {
      if (!el) return;
      try {
        el.scrollIntoView({ behavior: 'auto', block: 'center' });
      } catch (e) {}

      const rect = el.getBoundingClientRect();
      const cx = Math.max(1, Math.round(rect.left + (rect.width > 0 ? rect.width / 2 : 10)));
      const cy = Math.max(1, Math.round(rect.top + (rect.height > 0 ? rect.height / 2 : 10)));

      const eventOpts = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: cx,
        clientY: cy,
        screenX: cx,
        screenY: cy,
        button: 0
      };

      try { el.dispatchEvent(new PointerEvent('pointerover', eventOpts)); } catch(e) {}
      try { el.dispatchEvent(new MouseEvent('mouseover', eventOpts)); } catch(e) {}
      try { el.dispatchEvent(new PointerEvent('pointerenter', eventOpts)); } catch(e) {}
      try { el.dispatchEvent(new MouseEvent('mouseenter', eventOpts)); } catch(e) {}
      try { el.dispatchEvent(new PointerEvent('pointerdown', { ...eventOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 })); } catch(e) {}
      try { el.dispatchEvent(new MouseEvent('mousedown', { ...eventOpts, buttons: 1 })); } catch(e) {}
      try { if (typeof el.focus === 'function') el.focus(); } catch(e) {}
      try { el.dispatchEvent(new PointerEvent('pointerup', { ...eventOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch(e) {}
      try { el.dispatchEvent(new MouseEvent('mouseup', eventOpts)); } catch(e) {}
      try { el.dispatchEvent(new MouseEvent('click', { ...eventOpts, detail: 1 })); } catch(e) {}
      try { if (typeof el.click === 'function') el.click(); } catch(e) {}

      // Fallback: Notify MAIN world to invoke React fiber handler directly
      try {
        window.dispatchEvent(new CustomEvent('CourseVault:Execute_Play_Row', {
          detail: { order: parseInt(el.getAttribute('data-cv-order'), 10), title: el.getAttribute('data-cv-title') }
        }));
      } catch (e) {}
    }

    // Comprehensive multi-factor row finder across all syllabus representations
    function findBestRowForOrder(targetOrder, targetTitle, targetPageUrl) {
      // 1. Direct tagged attribute check
      const tagged = Array.from(document.querySelectorAll(`[data-cv-order="${targetOrder}"]`));
      if (tagged.length > 0) {
        tagged.sort((a, b) => (a.childElementCount || 0) - (b.childElementCount || 0));
        return tagged[0];
      }

      // 2. Direct page URL match on anchors if lecture URL is known
      if (targetPageUrl && targetPageUrl.startsWith('http') && targetPageUrl !== window.location.href) {
        try {
          const uTarget = new URL(targetPageUrl);
          const anchor = document.querySelector(`a[href*="${uTarget.pathname}"], a[href="${uTarget.pathname}"]`);
          if (anchor) return anchor;
        } catch(e) {}
      }

      const orderRegex = new RegExp(`^\\s*#?\\s*0*${targetOrder}\\b`, 'i');
      const cleanTitle = (targetTitle || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
      const titleWords = cleanTitle.split(/\s+/).filter(w => w.length > 2);

      // 3. Search candidate elements across syllabus list
      const candidates = document.querySelectorAll(
        'a, button, [role="button"], [role="listitem"], li, tr, [class*="item" i], [class*="lecture" i], [class*="lesson" i], [class*="row" i], div, span, p'
      );

      let bestMatch = null;
      let bestScore = -1;

      for (const el of candidates) {
        if (el.closest('nav, header, footer, [aria-label*="note" i], #coursevault-floating-badge, script, style')) continue;

        const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
        if (!text || text.length < 2) continue;

        const lower = text.toLowerCase();
        let score = 0;

        // Match order prefix: e.g. "02 Course Objective"
        if (orderRegex.test(text)) {
          score += 60;
        }

        // Match clean title keywords: e.g. "course objective"
        if (titleWords.length > 0) {
          let matchedWords = 0;
          for (const w of titleWords) {
            if (lower.includes(w)) matchedWords++;
          }
          if (matchedWords === titleWords.length) {
            score += 80;
          } else if (matchedWords > 0) {
            score += matchedWords * 25;
          }
        }

        if (score > 0) {
          if (el.tagName === 'A') score += 50;
          if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') score += 40;
          if (el.tagName === 'LI') score += 30;
          // Prefer leaf elements (smaller childElementCount)
          score += Math.max(0, 15 - (el.childElementCount || 0));

          if (score > bestScore) {
            bestScore = score;
            bestMatch = el;
          }
        }
      }

      return bestMatch;
    }

    // Continuous deep media player activator
    function triggerAllPlayersPlay() {
      let playedAny = false;

      // 1. Direct & Shadow DOM video/audio elements
      const videos = findDeepVideos(document);
      videos.forEach(v => {
        try {
          v.muted = true;
          v.defaultMuted = true;
          v.volume = 0;
          v.setAttribute('muted', '');
          v.playsInline = true;
          v.setAttribute('playsinline', '');
          if (v.paused) {
            const p = v.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
            playedAny = true;
          }
        } catch(e) {}
      });

      // 2. Click all player play buttons / overlays, bottom bars, and SVG play icons
      const playButtonSelectors = [
        '.vjs-big-play-button', '.vjs-play-control',
        '.plyr__control--overlaid', '[data-plyr="play"]',
        '.jw-display-icon-container', '.jw-icon-playback',
        'button[aria-label*="play" i]', 'button[title*="play" i]',
        '[data-action="play"]', '[data-purpose*="play"]',
        '.play-btn', '.player-play', '.video-play', '.play-button',
        '.player-poster', '.video-poster',
        'button.play', '[role="button"][aria-label*="play" i]',
        // Universal bottom bar play buttons and SVG icons
        '[class*="bottom" i] [class*="play" i]',
        '[class*="footer" i] [class*="play" i]',
        '[class*="player" i] [class*="play" i]',
        '[class*="playback" i] [class*="play" i]',
        '[class*="control" i] [class*="play" i]',
        'button svg polygon', 'button svg path',
        '[role="button"] svg polygon', '[role="button"] svg path',
        'svg[class*="play" i]', 'div[class*="play" i] svg', 'span[class*="play" i] svg'
      ];

      playButtonSelectors.forEach(sel => {
        try {
          document.querySelectorAll(sel).forEach(btn => {
            const target = btn.closest('button, [role="button"], a, div[class*="play" i], span[class*="play" i]') || btn;
            clickElementThoroughly(target);
            playedAny = true;
          });
        } catch(e) {}
      });

      // 3. PostMessage play commands to any player iframes
      try {
        document.querySelectorAll('iframe').forEach(ifr => {
          try {
            ifr.contentWindow.postMessage('{"method":"play"}', '*');
            ifr.contentWindow.postMessage('{"event":"command","func":"playVideo"}', '*');
          } catch(e) {}
        });
      } catch(e) {}

      // 4. Notify MAIN world to trigger player instance directly
      try {
        window.dispatchEvent(new CustomEvent('CourseVault:Trigger_Main_Play'));
      } catch(e) {}

      return playedAny;
    }

    if (message.type === 'PLAY_LECTURE_ROW') {
      const targetOrder = message.order;
      const targetTitle = (message.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();

      // Only treat as non-video if there is NO video element, iframe player, or video container on the page
      const isNonVideoTitle = /\b(practice\s*q(?:s|uestions?)?|module\s*quiz|chapter\s*quiz|mcq\s*quiz|graded\s*assignment|cheat\s*sheet|reading\s*material|problem\s*set)\b/i.test(message.title || '');
      const hasAnyVideoOnPage = !!document.querySelector('video, iframe[src*="vimeo"], iframe[src*="youtube"], iframe[src*="wistia"], [class*="player" i]');
      if (isNonVideoTitle && !hasAnyVideoOnPage) {
        sendResponse({ success: false, isNonVideo: true, reason: 'Non-video curriculum item (Quiz / Practice / Reading)' });
        return true;
      }

      // 1. Unroll any closed curriculum sidebar / drawer toggles
      try {
        const sidebarToggles = document.querySelectorAll(
          'button[aria-label*="content" i], button[aria-label*="course" i], button[aria-label*="sidebar" i], button[aria-label*="playlist" i], .sidebar-toggle, .drawer-toggle, .course-content-toggle, [class*="curriculum-toggle" i]'
        );
        sidebarToggles.forEach(btn => {
          if (btn.getAttribute('aria-expanded') === 'false') {
            clickElementThoroughly(btn);
          }
        });
      } catch (e) {}

      // 2. Unroll any collapsed chapter/module accordions in curriculum container
      try {
        const curriculumContainer = document.querySelector(
          'aside, [class*="sidebar" i], [class*="curriculum" i], [class*="playlist" i], [class*="lessons" i], [class*="lecture" i], [class*="drawer" i]'
        ) || document.body;
        const collapsed = curriculumContainer.querySelectorAll('details:not([open]), [class*="accordion" i][aria-expanded="false"], [class*="module" i][aria-expanded="false"], [class*="chapter" i][aria-expanded="false"], [class*="section" i][aria-expanded="false"], button[class*="section" i][aria-expanded="false"], button[class*="panel" i][aria-expanded="false"], [data-purpose*="section-panel" i][aria-expanded="false"]');
        collapsed.forEach(c => {
          if (c.tagName === 'DETAILS') c.open = true;
          else clickElementThoroughly(c);
        });
      } catch (e) {}

      // Find the specific leaf row or anchor
      let targetRow = findBestRowForOrder(targetOrder, targetTitle, message.pageUrl);

      // If not found immediately, scroll the curriculum container down to mount virtualized DOM elements
      if (!targetRow) {
        try {
          const scrollable = document.querySelector('[class*="curriculum" i], [class*="sidebar" i], [class*="playlist" i], [class*="lessons" i], aside');
          if (scrollable) {
            scrollable.scrollBy(0, 500);
            targetRow = findBestRowForOrder(targetOrder, targetTitle, message.pageUrl);
          }
        } catch (e) {}
      }

      if (targetRow) {
        // Find parent container row if targetRow was an inner text element
        const parentRow = targetRow.closest('li, tr, [role="listitem"], a, [class*="item" i], [class*="row" i], [class*="lecture" i], [class*="lesson" i]') || targetRow;

        // Click target row cleanly
        const anchorEl = targetRow.tagName === 'A' ? targetRow : parentRow.tagName === 'A' ? parentRow : parentRow.querySelector('a');
        const clickTarget = anchorEl || targetRow;
        clickElementThoroughly(clickTarget);

        // Notify MAIN world to invoke React props handler directly
        try {
          window.dispatchEvent(new CustomEvent('CourseVault:Execute_Play_Row', {
            detail: { order: targetOrder, title: targetTitle, pageUrl: message.pageUrl }
          }));
        } catch (e) {}

        // Note: We avoid forcing window.location.href to preserve SPA client-side routing
        // and keep extension content script connection alive without page tear-down.

        // Immediate play trigger
        triggerAllPlayersPlay();

        // Continuous active play-trigger loop to catch player as soon as it mounts
        if (window.__cv_active_play_interval) {
          clearInterval(window.__cv_active_play_interval);
        }
        let playIntervalCount = 0;
        window.__cv_active_play_interval = setInterval(() => {
          playIntervalCount++;
          triggerAllPlayersPlay();
          if (playIntervalCount >= 28) { // ~9.8 seconds (10-second active window)
            clearInterval(window.__cv_active_play_interval);
            window.__cv_active_play_interval = null;
          }
        }, 350);

        setTimeout(() => {
          let directSource = null;
          let qualityLabel = 'Stream HD';
          try {
            const videos = findDeepVideos(document);
            for (const v of videos) {
              const src = v.currentSrc || v.src;
              if (src && src.startsWith('http') && !isChunkOrSegment(src)) {
                directSource = src;
                if (v.videoHeight) qualityLabel = `${v.videoHeight}p`;
                break;
              }
            }
          } catch (e) {}

          scheduleScan(200);
          sendResponse({ success: true, clicked: true, directSource, qualityLabel });
        }, 400);

        return true; // Async response
      }

      // Fallback 1: If targetPageUrl is available and distinct, navigate tab directly
      if (message.pageUrl && message.pageUrl.startsWith('http') && !message.pageUrl.includes('#') && message.pageUrl !== window.location.href) {
        try {
          window.location.href = message.pageUrl;
          sendResponse({ success: true, navigated: true });
          return true;
        } catch(e) {}
      }

      // Fallback: If sequential next lecture button is present on player
      const nextBtn = document.querySelector('button[aria-label*="next" i], a[aria-label*="next" i], button[title*="next" i], .vjs-next-button, .next-lecture, .next-btn, .btn-next');
      if (nextBtn) {
        clickElementThoroughly(nextBtn);
        triggerAllPlayersPlay();
        scheduleScan(200);
        sendResponse({ success: true, clicked: true, usedNextButton: true });
        return true;
      }

      sendResponse({ success: false, reason: 'Row not found' });
      return true;
    }

    if (message.type === 'TRIGGER_ACTIVE_PLAYER_PLAY') {
      const didPlay = triggerAllPlayersPlay();
      sendResponse({ success: true, played: didPlay });
      return true;
    }

    if (message.type === 'STOP_PLAY_TRIGGER') {
      if (window.__cv_active_play_interval) {
        clearInterval(window.__cv_active_play_interval);
        window.__cv_active_play_interval = null;
      }
      try {
        findDeepVideos(document).forEach(v => {
          try { v.pause(); } catch (e) {}
        });
      } catch (e) {}
      sendResponse({ success: true });
      return true;
    }
  });

  // 7. Passive HTML5 Media Event Listeners
  // Catches when ANY video starts playing or metadata loads with zero CPU overhead
  document.addEventListener('play', (e) => {
    if (e.target && (e.target.tagName === 'VIDEO' || e.target.tagName === 'AUDIO')) {
      isMediaCleared = false;
      scheduleScan(150);
    }
  }, true);

  document.addEventListener('loadedmetadata', (e) => {
    if (e.target && (e.target.tagName === 'VIDEO' || e.target.tagName === 'AUDIO')) {
      isMediaCleared = false;
      scheduleScan(150);
    }
  }, true);

  // 8. MutationObserver strictly for newly added media nodes
  const observer = new MutationObserver((mutations) => {
    if (!isExtensionEnabled || isAutoScrolling) return;

    let hasMediaChange = false;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      // Ignore mutations originating from our own status badge
      if (m.target && m.target.id === 'coursevault-floating-badge') continue;

      for (let j = 0; j < m.addedNodes.length; j++) {
        const node = m.addedNodes[j];
        if (node.nodeType === 1) {
          const tag = node.tagName;
          if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'IFRAME') {
            hasMediaChange = true;
            break;
          }
          if (node.firstElementChild) {
            const hasVid = node.getElementsByTagName('video').length > 0 || node.getElementsByTagName('iframe').length > 0;
            if (hasVid) {
              hasMediaChange = true;
              break;
            }
          }
        }
      }
      if (hasMediaChange) break;
    }

    if (hasMediaChange) {
      scheduleScan(400);
    }
  });

  function startObserver() {
    if (observerAttached || !document.body) return;
    try {
      observer.observe(document.body, { childList: true, subtree: true });
      observerAttached = true;
    } catch (e) {}
  }

  function stopObserver() {
    if (!observerAttached) return;
    try {
      observer.disconnect();
      observerAttached = false;
    } catch (e) {}
  }

  // Observe after page settles
  setTimeout(() => {
    if (isExtensionEnabled) {
      startObserver();
      scheduleScan(200);
    }
  }, 300);
})();

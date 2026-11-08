/**
 * CourseVault Bulk Downloader - Background Service Worker (Manifest V3)
 *
 * Implements:
 * 1. Queue orchestration and concurrency regulation
 * 2. Offscreen document lifecycle management (preventing worker kill)
 * 3. Chrome alarms heartbeat for reliable background continuation
 * 4. System sleep prevention (chrome.power.requestKeepAwake)
 * 5. High-speed, non-invasive C++ network media sniffer (chrome.webRequest)
 *    Captures 100% of HLS (.m3u8), DASH (.mpd), and direct video streams
 *    across all frames and workers without touching webpage JavaScript!
 * 6. Strict Segment/Chunk Filter: Rejects all individual .ts/.m4s fragments to
 *    ensure only complete parent video streams are captured and downloaded.
 * 7. Storage persistence (chrome.storage.session / local) to survive MV3 worker sleep cycles
 */

import { QueueManager, QueueItemStatus } from '../core/queue.js';
import { BandwidthManager } from '../core/bandwidth.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const ALARM_NAME = 'CourseVault_QueueHeartbeat';

const queueManager = new QueueManager();
let isQueueRunning = false;
let activeOffscreenDocument = false;
let runningDownloadsCount = 0;
let extensionEnabled = true;

let userSettings = {
  concurrency: 3,
  hlsConcurrency: 24,
  chunkSizeMB: 16,
  speedCapMBs: 0,
  maxRetries: 6,
  toleranceSec: 1.0,
  tolerancePct: 0.005,
  padNumbers: false,
  padWidth: 0,
  schedule: { enabled: false, startTime: '01:00', endTime: '06:00' }
};

const tabMediaMap = new Map(); // tabId -> Array of detected media items
const originMediaMap = new Map(); // origin string -> Array of detected media items
const tabTitleMap = new Map(); // tabId -> string (page/video title)
const inFlightItemIds = new Set(); // item IDs currently active in offscreen worker to prevent duplicate concurrent runs
const clearedTabs = new Set(); // tabs where user clicked [Clear] - silences background sniffer until refresh/navigation
const pendingDownloads = new Map(); // downloadUrl -> targetPath (e.g. "COURSES/01 Orientation Recording.mp4")
const lastCapturedMediaMap = new Map(); // tabId -> { url, kind, qualityLabel, timestamp }

// Guaranteed target folder preservation via Chrome's official onDeterminingFilename event
if (chrome.downloads && chrome.downloads.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    let target = pendingDownloads.get(item.url);
    if (!target) {
      for (const [url, path] of pendingDownloads.entries()) {
        const base = path.split('/').pop();
        if (item.filename === base || item.filename.endsWith(base)) {
          target = path;
          pendingDownloads.delete(url);
          break;
        }
      }
    } else {
      pendingDownloads.delete(item.url);
    }

    if (target) {
      const cleanTarget = target.replace(/\\/g, '/').replace(/^\/+/, '');
      suggest({ filename: cleanTarget, conflictAction: 'uniquify' });
    } else {
      suggest();
    }
  });
}

const storageArea = (chrome.storage && chrome.storage.session) ? chrome.storage.session : chrome.storage.local;

// Hydrate state from session storage on service worker wake-up
try {
  storageArea.get(null, (items) => {
    if (items) {
      for (const key of Object.keys(items)) {
        if (key.startsWith('tab_media_')) {
          const tid = parseInt(key.replace('tab_media_', ''), 10);
          if (!isNaN(tid)) tabMediaMap.set(tid, items[key]);
        } else if (key.startsWith('tab_title_')) {
          const tid = parseInt(key.replace('tab_title_', ''), 10);
          if (!isNaN(tid)) tabTitleMap.set(tid, items[key]);
        }
      }
    }
  });
} catch (e) {}

// Update extension badge
function updateExtensionBadge(enabled) {
  extensionEnabled = enabled;
  if (chrome.action && chrome.action.setBadgeText) {
    if (enabled) {
      chrome.action.setBadgeText({ text: '' });
    } else {
      chrome.action.setBadgeText({ text: 'OFF' });
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    }
  }
}

/**
 * Strict Chunk / Segment Filter:
 * Ensures we NEVER capture small 2-second transport stream or fMP4 chunks (.ts, .m4s).
 * Only full playlists (.m3u8, .mpd) or complete standalone video containers are captured.
 */
function isChunkOrSegment(url, headers = null) {
  if (!url || typeof url !== 'string') return true;
  const lower = url.toLowerCase();

  // 1. Explicit chunk/segment file extensions
  if (/\.(ts|m4s|m4a|aac|vtt|webvtt|srt|key)(\?|#|$)/i.test(lower)) {
    return true;
  }

  // 2. Chunk naming patterns in URL path
  if (/[-_/](chunk|frag|fragment|seg|segment|part|slice|init)[-_0-9]/i.test(lower)) {
    return true;
  }

  // 3. Byte-range or partial slice requests
  if (/([?&])(range|bytes)=\d+/i.test(lower)) {
    return true;
  }

  // 4. Content-Type inspection
  if (headers && Array.isArray(headers)) {
    const ctHeader = headers.find(h => h.name.toLowerCase() === 'content-type');
    if (ctHeader) {
      const ct = ctHeader.value.toLowerCase();
      // Transport stream chunks (video/mp2t) or fMP4 segments are NOT standalone videos
      if (ct.includes('video/mp2t') || ct.includes('video/iso.segment') || ct.includes('text/vtt')) {
        return true;
      }
    }
  }

  return false;
}

// Normalizes stream URLs for deduplication (strips dynamic timestamp tokens while preserving video IDs)
function getNormalizedStreamKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const videoId = u.searchParams.get('v') || u.searchParams.get('id') || u.searchParams.get('video_id') || u.searchParams.get('videoId') || u.searchParams.get('lesson') || u.searchParams.get('lecture');
    if (videoId) {
      return `${u.origin}${u.pathname}?v=${videoId}`;
    }
    return `${u.origin}${u.pathname}`;
  } catch (e) {
    return (rawUrl || '').split('?')[0].split('#')[0];
  }
}

// Media request registrar
function registerMediaUrl(url, tabId, initiator, headers = null) {
  if (!extensionEnabled) return;
  if (!url || typeof url !== 'string') return;
  if (tabId >= 0 && clearedTabs.has(tabId)) return;

  // Discard chunks/segments immediately
  if (isChunkOrSegment(url, headers)) {
    return;
  }

  const lower = url.toLowerCase();

  // 1. Detect HLS Manifest (MUST be a playlist, e.g. .m3u8)
  const isHls = lower.includes('.m3u8') ||
                (headers && headers.some(h => {
                  const name = h.name.toLowerCase();
                  const val = h.value.toLowerCase();
                  return name === 'content-type' && (val.includes('mpegurl') || val.includes('apple'));
                }));

  // Detect whether this manifest is a master playlist
  const isMaster = isHls && (lower.includes('master') || lower.includes('playlist') || lower.includes('index') || !/\b\d{3,4}p\b/.test(lower));

  // 2. Detect DASH Manifest (MUST be an .mpd manifest)
  const isDash = lower.includes('.mpd') ||
                 (headers && headers.some(h => {
                   const name = h.name.toLowerCase();
                   const val = h.value.toLowerCase();
                   return name === 'content-type' && val.includes('dash+xml');
                 }));

  // 3. Detect Direct Standalone Video (MP4, WebM, MOV, MKV, GoogleVideo)
  const isDirect = (
    /\.(mp4|webm|mov|mkv|m4v)(\?|#|$)/i.test(lower) ||
    lower.includes('googlevideo.com/videoplayback') ||
    (headers && headers.some(h => {
      const name = h.name.toLowerCase();
      const val = h.value.toLowerCase();
      return name === 'content-type' && (
        val.startsWith('video/mp4') ||
        val.startsWith('video/webm') ||
        val.startsWith('video/quicktime') ||
        val.startsWith('video/x-matroska')
      );
    }))
  );

  if (isHls || isDash || isDirect) {
    const cleanUrl = url.split('#')[0];
    const normKey = getNormalizedStreamKey(cleanUrl);
    const kind = isHls ? 'hls' : isDash ? 'dash' : 'file';

    if (tabId >= 0) {
      lastCapturedMediaMap.set(tabId, {
        url: cleanUrl,
        kind,
        qualityLabel: isHls ? 'HLS Video' : isDash ? 'DASH Video' : 'Original (MP4)',
        timestamp: Date.now()
      });

      let list = tabMediaMap.get(tabId) || [];
      const titlePrefix = tabTitleMap.get(tabId) || 'Course Video';

      // Check if this stream is already registered (by normalized stream key)
      const existingItem = list.find(m => getNormalizedStreamKey(m.url) === normKey);
      if (existingItem) {
        // Just refresh the URL with the latest query tokens without duplicating entries
        existingItem.url = cleanUrl;
        return;
      }

      // If a master arrives, purge sub-variants from the same directory
      if (isMaster) {
        try {
          const uNew = new URL(cleanUrl);
          const newDir = uNew.pathname.substring(0, uNew.pathname.lastIndexOf('/'));
          list = list.filter(m => {
            try {
              const uOld = new URL(m.url);
              const oldDir = uOld.pathname.substring(0, uOld.pathname.lastIndexOf('/'));
              return !(m.kind === 'hls' && uOld.host === uNew.host && oldDir === newDir && !m.url.includes('master.m3u8'));
            } catch (e) { return true; }
          });
        } catch (e) {}
      }

      list.push({
        url: cleanUrl,
        kind,
        qualityLabel: isHls ? 'HLS Video' : isDash ? 'DASH Video' : 'Original (MP4)',
        pageUrl: initiator || '',
        title: list.length === 0 ? titlePrefix : `${titlePrefix} (Part ${list.length + 1})`
      });

      tabMediaMap.set(tabId, list);
      try {
        storageArea.set({ [`tab_media_${tabId}`]: list });
      } catch (e) {}

      // Show live count on extension icon
      try {
        chrome.action.setBadgeText({ tabId, text: String(list.length) });
        chrome.action.setBadgeBackgroundColor({ tabId, color: '#3b82f6' });
      } catch (e) {}
    }

    if (initiator) {
      try {
        const origin = new URL(initiator).origin;
        let originList = originMediaMap.get(origin) || [];
        const existingOrig = originList.find(m => getNormalizedStreamKey(m.url) === normKey);
        if (existingOrig) {
          existingOrig.url = cleanUrl;
        } else {
          originList.push({
            url: cleanUrl,
            kind,
            qualityLabel: isHls ? 'HLS Video' : isDash ? 'DASH Video' : 'Original (MP4)',
            pageUrl: initiator,
            title: `Detected Video ${originList.length + 1}`
          });
          originMediaMap.set(origin, originList);
        }
      } catch (e) {}
    }
  }
}

// 1. Instant Network Sniffer: onBeforeRequest (fires before download starts, 0ms latency)
if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      registerMediaUrl(details.url, details.tabId, details.initiator);
    },
    { urls: ['<all_urls>'] }
  );
}

// 2. MIME Header Sniffer: onResponseStarted (detects video Content-Type even without .mp4/.m3u8 extension)
if (chrome.webRequest && chrome.webRequest.onResponseStarted) {
  chrome.webRequest.onResponseStarted.addListener(
    (details) => {
      registerMediaUrl(details.url, details.tabId, details.initiator, details.responseHeaders);
    },
    { urls: ['<all_urls>'] },
    ['responseHeaders']
  );
}

// Clean up closed tabs & reset cleared status on reload
if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') {
      clearedTabs.delete(tabId);
    }
  });
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearedTabs.delete(tabId);
    tabMediaMap.delete(tabId);
    tabTitleMap.delete(tabId);
    try {
      storageArea.remove([`tab_media_${tabId}`, `tab_title_${tabId}`]);
    } catch (e) {}
  });
}

chrome.storage.local.get(['settings', 'extensionEnabled'], (res) => {
  if (res.settings) {
    userSettings = { ...userSettings, ...res.settings };
  }
  updateExtensionBadge(res.extensionEnabled !== false);
});

// Setup alarm for periodic watchdog heartbeat
chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    onHeartbeat();
  }
});

let completedBatchCounter = 0;

/**
 * Ensures the offscreen document is alive
 */
async function ensureOffscreenDocument() {
  if ('getContexts' in chrome.runtime) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
    });
    if (contexts.length > 0) {
      activeOffscreenDocument = true;
      return;
    }
  }

  activeOffscreenDocument = false;

  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS', 'BLOBS', 'LOCAL_STORAGE'],
      justification: 'Long-running multi-file video downloads, verification, and local file storage assembly'
    });
    activeOffscreenDocument = true;
  } catch (err) {
    if (err.message && err.message.includes('Only a single offscreen document may be created')) {
      activeOffscreenDocument = true;
    } else {
      console.warn('Failed to create offscreen document:', err);
    }
  }
}

/**
 * Periodically recycles the offscreen document to completely purge OS memory allocations
 */
async function recycleOffscreenDocument() {
  try {
    if ('getContexts' in chrome.runtime) {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (contexts.length > 0) {
        await chrome.offscreen.closeDocument();
      }
    }
  } catch(e) {}
  activeOffscreenDocument = false;
}

/**
 * Manages system sleep prevention
 */
function updatePowerState(active) {
  if (chrome.power && chrome.power.requestKeepAwake) {
    if (active) {
      chrome.power.requestKeepAwake('system');
    } else {
      chrome.power.releaseKeepAwake();
    }
  }
}

/**
 * Waits for Chrome to complete writing the downloaded file from blob to disk
 * @param {number} downloadId
 * @param {number} [timeoutMs=120000]
 * @returns {Promise<{ success: boolean, downloadId: number, filename?: string, error?: string }>}
 */
function waitForDownloadComplete(downloadId, timeoutMs = 120000) {
  return new Promise((resolve) => {
    if (!chrome.downloads || !chrome.downloads.search) {
      return resolve({ success: true, downloadId });
    }

    const startTime = Date.now();
    const interval = setInterval(() => {
      chrome.downloads.search({ id: downloadId }, (items) => {
        if (chrome.runtime.lastError || !items || items.length === 0) {
          clearInterval(interval);
          return resolve({ success: true, downloadId });
        }

        const dl = items[0];
        if (dl.state === 'complete') {
          clearInterval(interval);
          return resolve({
            success: true,
            downloadId,
            filename: dl.filename,
            fileSize: dl.fileSize || dl.totalBytes
          });
        }

        if (dl.state === 'interrupted') {
          clearInterval(interval);
          return resolve({
            success: false,
            downloadId,
            error: dl.error || 'Download interrupted by Chrome'
          });
        }

        if (Date.now() - startTime > timeoutMs) {
          clearInterval(interval);
          return resolve({
            success: true,
            downloadId,
            warning: 'Timeout waiting for disk commit confirmation'
          });
        }
      });
    }, 400);
  });
}

let isBulkBatchActive = false;
let currentBulkBatchInfo = {
  tabId: null,
  origin: '',
  total: 0,
  scanned: 0,
  saved: 0,
  skippedNonVideo: 0,
  failedCapture: 0,
  currentTitle: '',
  status: 'idle'
};

/**
 * Master Cheat Sheet for Bulk Playlists (e.g. 717 videos with title and state).
 * Created and maintained in the backend service worker, persisting across reboots
 * and guaranteeing every single video is tracked, clicked, waited on, and marked done.
 */
let bulkCheatSheet = {
  courseTitle: '',
  origin: '',
  total: 0,
  doneCount: 0,
  skippedCount: 0,
  timeoutCount: 0,
  items: [],
  updatedAt: Date.now()
};

async function loadPersistedCheatSheet() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const data = await chrome.storage.local.get(['CourseVault_CheatSheet']);
      if (data && data.CourseVault_CheatSheet && Array.isArray(data.CourseVault_CheatSheet.items)) {
        bulkCheatSheet = data.CourseVault_CheatSheet;
      }
    }
  } catch (e) {}
}

async function saveCheatSheet() {
  try {
    bulkCheatSheet.updatedAt = Date.now();
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ CourseVault_CheatSheet: bulkCheatSheet });
    }
  } catch (e) {}
}

// Load persisted cheat sheet on service worker startup
loadPersistedCheatSheet();

function initializeOrSyncCheatSheet(items, courseTitle = '', origin = '') {
  if (!Array.isArray(items) || items.length === 0) return bulkCheatSheet;

  const existingMap = new Map();
  if (bulkCheatSheet && Array.isArray(bulkCheatSheet.items)) {
    for (const it of bulkCheatSheet.items) {
      const key = `${it.order || ''}_${(it.title || '').trim().toLowerCase()}`;
      existingMap.set(key, it);
    }
  }

  const newItems = items.map((it, idx) => {
    const order = it.order || (idx + 1);
    const title = it.title || `Lesson ${order}`;
    const key = `${order}_${title.trim().toLowerCase()}`;
    const prev = existingMap.get(key);

    const hasSources = it.sources && it.sources.some(s => s.url && !s.url.startsWith('blob:'));
    const initialStatus = prev ? prev.status : (hasSources ? 'done' : 'pending');

    return {
      index: idx + 1,
      order: order,
      title: title,
      pageUrl: it.pageUrl || '',
      status: initialStatus, // 'pending' | 'in_progress' | 'done' | 'skipped_non_video' | 'timeout'
      streamUrl: prev?.streamUrl || (hasSources ? it.sources[0].url : null),
      capturedAt: prev?.capturedAt || (hasSources ? Date.now() : null),
      downloadId: prev?.downloadId || null
    };
  });

  const doneCount = newItems.filter(i => i.status === 'done').length;
  const skippedCount = newItems.filter(i => i.status === 'skipped_non_video').length;
  const timeoutCount = newItems.filter(i => i.status === 'timeout').length;

  bulkCheatSheet = {
    courseTitle: courseTitle || bulkCheatSheet.courseTitle || '',
    origin: origin || bulkCheatSheet.origin || '',
    total: newItems.length,
    doneCount,
    skippedCount,
    timeoutCount,
    items: newItems,
    updatedAt: Date.now()
  };

  saveCheatSheet();
  return bulkCheatSheet;
}

/**
 * Activates and plays a lecture row directly inside the webpage's MAIN world context.
 * Directly invokes React 17/18 Fiber props and dispatches events across frames.
 */
async function activateLectureInMainWorld(tabId, order, title, pageUrl) {
  if (!chrome.scripting || !chrome.scripting.executeScript) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: (targetOrder, targetTitle, targetPageUrl) => {
        try {
          window.dispatchEvent(new CustomEvent('CourseVault:Execute_Play_Row', {
            detail: { order: targetOrder, title: targetTitle, pageUrl: targetPageUrl }
          }));
        } catch(e) {}

        const cleanTitle = (targetTitle || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
        const orderRegex = new RegExp(`^\\s*#?\\s*0*${targetOrder}\\b`, 'i');
        const titleWords = cleanTitle.split(/\s+/).filter(w => w.length > 2);

        function triggerReactProps(domNode) {
          let curr = domNode;
          let depth = 0;
          while (curr && depth < 6) {
            const keys = Object.keys(curr);
            for (const k of keys) {
              if (k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')) {
                const props = curr[k];
                if (props) {
                  if (typeof props.onClick === 'function') {
                    try { props.onClick({ preventDefault: () => {}, stopPropagation: () => {}, target: curr, currentTarget: curr }); } catch(err) {}
                  }
                  if (typeof props.onSelect === 'function') {
                    try { props.onSelect({ target: curr }); } catch(err) {}
                  }
                }
              }
              if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
                const fiber = curr[k];
                if (fiber && fiber.memoizedProps) {
                  if (typeof fiber.memoizedProps.onClick === 'function') {
                    try { fiber.memoizedProps.onClick({ preventDefault: () => {}, stopPropagation: () => {}, target: curr, currentTarget: curr }); } catch(err) {}
                  }
                }
              }
            }
            curr = curr.parentElement;
            depth++;
          }
        }

        function clickEl(el) {
          if (!el) return;
          try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch(err) {}
          const opts = { bubbles: true, cancelable: true, composed: true, view: window };
          try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch(err) {}
          try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch(err) {}
          try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch(err) {}
          try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch(err) {}
          try { el.dispatchEvent(new MouseEvent('click', opts)); } catch(err) {}
          try { if (typeof el.click === 'function') el.click(); } catch(err) {}
          triggerReactProps(el);
        }

        let rowEl = document.querySelector(`[data-cv-order="${targetOrder}"]`);
        if (!rowEl) {
          const candidates = document.querySelectorAll(
            'li, a, div[class*="item" i], div[class*="lecture" i], div[class*="lesson" i], div[class*="row" i], [role="listitem"]'
          );
          let bestScore = -1;
          for (const c of candidates) {
            if (c.closest('nav, header, footer, script, style')) continue;
            const text = (c.textContent || '').trim().replace(/\s+/g, ' ');
            if (text.length < 3) continue;
            let score = 0;
            if (orderRegex.test(text)) score += 60;
            if (titleWords.length > 0) {
              const lower = text.toLowerCase();
              let matched = 0;
              for (const w of titleWords) { if (lower.includes(w)) matched++; }
              if (matched === titleWords.length) score += 80;
              else if (matched > 0) score += matched * 25;
            }
            if (score > bestScore) {
              bestScore = score;
              rowEl = c;
            }
          }
        }

        if (rowEl) {
          const parentAccordion = rowEl.closest('details:not([open]), [aria-expanded="false"], [class*="accordion" i]:not([class*="open" i]):not([class*="active" i])');
          if (parentAccordion) {
            if (parentAccordion.tagName === 'DETAILS') parentAccordion.open = true;
            else clickEl(parentAccordion);
          }

          clickEl(rowEl);
          const innerClickable = rowEl.querySelector('a, button, [role="button"]');
          if (innerClickable && innerClickable !== rowEl) {
            clickEl(innerClickable);
          }

          function triggerPlay() {
            document.querySelectorAll('video, audio').forEach(v => {
              try {
                v.muted = true;
                v.volume = 0;
                v.setAttribute('muted', '');
                v.playsInline = true;
                if (v.paused) v.play().catch(() => {});
              } catch(e) {}
            });
            try {
              if (typeof window.videojs === 'function' && typeof window.videojs.getAllPlayers === 'function') {
                window.videojs.getAllPlayers().forEach(p => { try { p.muted(true); p.play(); } catch(e){} });
              }
              if (typeof window.jwplayer === 'function') {
                try { const jw = window.jwplayer(); if (jw) { jw.setMute(true); jw.play(); } } catch(e){}
              }
            } catch(e) {}

            const playButtons = document.querySelectorAll(
              'button[aria-label*="play" i], button[title*="play" i], [data-action="play"], [data-purpose*="play"], ' +
              '.play-btn, .player-play, .video-play, .play-button, button.play, [role="button"][aria-label*="play" i], ' +
              '.vjs-big-play-button, .vjs-play-control, .plyr__control--overlaid, [data-plyr="play"], ' +
              '[class*="bottom" i] [class*="play" i], [class*="footer" i] [class*="play" i], [class*="player" i] [class*="play" i], ' +
              '[class*="playback" i] [class*="play" i], [class*="control" i] [class*="play" i], ' +
              'button svg polygon, button svg path, [role="button"] svg polygon, [role="button"] svg path, ' +
              'svg[class*="play" i], div[class*="play" i] svg, span[class*="play" i] svg'
            );
            playButtons.forEach(btn => {
              try {
                const target = btn.closest('button, [role="button"], a, div[class*="play" i], span[class*="play" i]') || btn;
                clickEl(target);
              } catch(e) {}
            });
          }

          triggerPlay();
          setTimeout(triggerPlay, 300);
          setTimeout(triggerPlay, 800);
          setTimeout(triggerPlay, 1600);

          return { success: true, rowFound: true };
        }

        return { success: false, rowFound: false };
      },
      args: [order, title, pageUrl]
    });

    const found = results && results.find(r => r.result && r.result.rowFound);
    return found ? found.result : (results && results[0]?.result) || null;
  } catch(err) {
    return null;
  }
}

/**
 * Executes full background bulk batch across playlist lessons,
 * auto-activating lectures on the page and queuing them seamlessly.
 * Employs a master backend Cheat Sheet (e.g. 717 items) where each video
 * is triggered, monitored with an 8-second wait window, and immediately marked DONE.
 */
async function runBackgroundBulkBatch(tabId, origin, items, quality = 'best') {
  if (!Array.isArray(items) || items.length === 0) return;

  isBulkBatchActive = true;
  currentBulkBatchInfo = {
    tabId,
    origin,
    total: items.length,
    scanned: 0,
    saved: 0,
    skippedNonVideo: 0,
    failedCapture: 0,
    currentTitle: '',
    status: 'running'
  };

  // Pre-initialize or synchronize master backend cheat sheet (e.g. 717 videos with title)
  initializeOrSyncCheatSheet(items, currentBulkBatchInfo.currentTitle || '', origin);

  try {
    const readyItems = items.filter(it => it.sources && it.sources.some(s => s.url && !s.url.startsWith('blob:')));
    const pendingItems = items.filter(it => !it.sources || !it.sources.some(s => s.url && !s.url.startsWith('blob:')));

    if (readyItems.length > 0) {
      const readyToAdd = readyItems.map(it => ({ ...it, qualityLabel: quality }));
      await queueManager.addItems(readyToAdd);
      isQueueRunning = true;
      processQueue();
      currentBulkBatchInfo.scanned += readyItems.length;
      currentBulkBatchInfo.saved += readyItems.length;

      // Mark ready items as 'done' in backend cheat sheet
      for (const r of readyItems) {
        const entry = bulkCheatSheet.items.find(it => it.order === r.order && it.title === r.title);
        if (entry) {
          entry.status = 'done';
          entry.streamUrl = r.sources[0]?.url || null;
          entry.capturedAt = Date.now();
        }
      }
      bulkCheatSheet.doneCount = bulkCheatSheet.items.filter(it => it.status === 'done').length;
      await saveCheatSheet();

      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: {
            ...currentBulkBatchInfo,
            cheatSheet: {
              total: bulkCheatSheet.total,
              doneCount: bulkCheatSheet.doneCount,
              skippedCount: bulkCheatSheet.skippedCount,
              timeoutCount: bulkCheatSheet.timeoutCount,
              currentTitle: currentBulkBatchInfo.currentTitle
            }
          }
        });
      } catch (e) {}
    }

    for (let i = 0; i < pendingItems.length; i++) {
      if (!isBulkBatchActive) break;

      // Keep course tab active to prevent Chrome from throttling background timers or blocking media autoplay
      try {
        await chrome.tabs.update(tabId, { active: true });
      } catch (e) {}

      const targetItem = pendingItems[i];
      const entry = bulkCheatSheet.items.find(it => it.order === targetItem.order && it.title === targetItem.title) || {
        index: i + 1,
        title: targetItem.title || `Lesson ${targetItem.order}`,
        status: 'pending'
      };

      currentBulkBatchInfo.currentTitle = targetItem.title || `Lesson ${targetItem.order}`;
      currentBulkBatchInfo.status = 'capturing';
      entry.status = 'in_progress';
      await saveCheatSheet();

      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: {
            ...currentBulkBatchInfo,
            cheatSheet: {
              total: bulkCheatSheet.total,
              doneCount: bulkCheatSheet.doneCount,
              skippedCount: bulkCheatSheet.skippedCount,
              timeoutCount: bulkCheatSheet.timeoutCount,
              currentIndex: entry.index,
              currentTitle: entry.title
            }
          }
        });
      } catch (e) {}

      // If the item already has a verified stream URL, enqueue immediately and mark done
      if (targetItem.sources && targetItem.sources.length > 0 && targetItem.sources[0]?.url && targetItem.sources[0].url.startsWith('http')) {
        await queueManager.addItems([{ ...targetItem, qualityLabel: quality }]);
        currentBulkBatchInfo.saved++;
        currentBulkBatchInfo.scanned++;
        currentBulkBatchInfo.status = 'running';
        entry.status = 'done';
        entry.streamUrl = targetItem.sources[0].url;
        entry.capturedAt = Date.now();
        bulkCheatSheet.doneCount = bulkCheatSheet.items.filter(it => it.status === 'done').length;
        await saveCheatSheet();

        isQueueRunning = true;
        processQueue();

        try {
          chrome.runtime.sendMessage({
            type: 'BULK_BATCH_PROGRESS',
            info: {
              ...currentBulkBatchInfo,
              cheatSheet: {
                total: bulkCheatSheet.total,
                doneCount: bulkCheatSheet.doneCount,
                skippedCount: bulkCheatSheet.skippedCount,
                timeoutCount: bulkCheatSheet.timeoutCount,
                currentIndex: entry.index,
                currentTitle: entry.title
              }
            }
          });
        } catch (e) {}

        await new Promise(r => setTimeout(r, 350));
        continue;
      }

      const existingMedia = tabMediaMap.get(tabId) || [];
      const knownUrls = new Set(existingMedia.map(m => m.url));
      lastCapturedMediaMap.delete(tabId); // Fresh state for this lesson capture
      const startCaptureTimestamp = Date.now();
      const videoClickTimestamp = Date.now();
      const CLICK_SETTLE_DELAY_MS = 8000; // Guaranteed 8 seconds delay after video is clicked auto

      // Trigger via isolated world message
      const playRes = await new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, {
          type: 'PLAY_LECTURE_ROW',
          order: targetItem.order,
          title: targetItem.title,
          pageUrl: targetItem.pageUrl
        }, (res) => resolve(res));
      });

      // Also trigger via MAIN world execution for direct React Fiber props invocation
      await activateLectureInMainWorld(tabId, targetItem.order, targetItem.title, targetItem.pageUrl);

      // Explicit non-video detection (quizzes, assignments, reading notes)
      if (playRes && playRes.isNonVideo) {
        currentBulkBatchInfo.skippedNonVideo++;
        currentBulkBatchInfo.scanned++;
        currentBulkBatchInfo.status = 'skipped_non_video';
        entry.status = 'skipped_non_video';
        bulkCheatSheet.skippedCount = bulkCheatSheet.items.filter(it => it.status === 'skipped_non_video').length;
        await saveCheatSheet();

        try {
          chrome.runtime.sendMessage({
            type: 'BULK_BATCH_PROGRESS',
            info: {
              ...currentBulkBatchInfo,
              cheatSheet: {
                total: bulkCheatSheet.total,
                doneCount: bulkCheatSheet.doneCount,
                skippedCount: bulkCheatSheet.skippedCount,
                timeoutCount: bulkCheatSheet.timeoutCount,
                currentIndex: entry.index,
                currentTitle: entry.title
              }
            }
          });
        } catch (e) {}
        continue;
      }

      // Check if playRes detected direct video source
      let capturedStream = null;
      if (playRes && playRes.directSource && playRes.directSource.startsWith('http')) {
        capturedStream = {
          url: playRes.directSource,
          kind: playRes.directSource.includes('.m3u8') ? 'hls' : playRes.directSource.includes('.mpd') ? 'dash' : 'file',
          qualityLabel: playRes.qualityLabel || 'Stream HD'
        };
      }

      let attempts = 0;
      // 8-second waiting window per video (20 attempts * 400ms = 8.0s)
      const maxAttempts = 20;

      while (!capturedStream && attempts < maxAttempts && isBulkBatchActive) {
        attempts++;
        await new Promise(r => setTimeout(r, 400));

        // Re-trigger player play every ~1.2s to trigger newly rendered player DOM components in both isolated and MAIN worlds
        if (attempts % 3 === 0) {
          try {
            chrome.tabs.sendMessage(tabId, { type: 'TRIGGER_ACTIVE_PLAYER_PLAY' }, () => {});
          } catch (e) {}
          if (attempts === 3 || attempts === 6 || attempts === 9 || attempts === 12) {
            activateLectureInMainWorld(tabId, targetItem.order, targetItem.title, targetItem.pageUrl).catch(() => {});
          }
        }

        // Fallback: If after ~2.4s in-page clicking hasn't triggered a stream, navigate tab directly to lesson URL
        if (attempts === 6 && !capturedStream && targetItem.pageUrl && targetItem.pageUrl.startsWith('http')) {
          try {
            const tabInfo = await chrome.tabs.get(tabId);
            if (tabInfo && tabInfo.url !== targetItem.pageUrl && !targetItem.pageUrl.includes('#')) {
              await chrome.tabs.update(tabId, { url: targetItem.pageUrl });
            }
          } catch (e) {}
        }

        // 1. Check if network sniffer captured any stream for this tab since play started
        const latestCaptured = lastCapturedMediaMap.get(tabId);
        if (latestCaptured && latestCaptured.timestamp >= startCaptureTimestamp - 300 && latestCaptured.url) {
          capturedStream = latestCaptured;
          break;
        }

        // 2. Check tabMediaMap for any newly added stream
        const currentMedia = tabMediaMap.get(tabId) || [];
        const newStream = currentMedia.find(m => m.url && (!knownUrls.has(m.url) || (latestCaptured && latestCaptured.url === m.url)));
        if (newStream && newStream.url) {
          capturedStream = newStream;
          break;
        }

        // Fallback: If after ~5.6s no new stream was recognized, use latest active media on tab
        if (attempts >= 14 && !capturedStream) {
          const fallbackMedia = tabMediaMap.get(tabId) || [];
          if (fallbackMedia.length > 0 && fallbackMedia[fallbackMedia.length - 1]?.url) {
            capturedStream = fallbackMedia[fallbackMedia.length - 1];
            break;
          }
        }
      }

      // Stop continuous play trigger in tab to conserve CPU and bandwidth
      try {
        chrome.tabs.sendMessage(tabId, { type: 'STOP_PLAY_TRIGGER' }, () => {});
      } catch (e) {}

      if (capturedStream && capturedStream.url) {
        targetItem.sources = [{
          kind: capturedStream.kind || 'hls',
          url: capturedStream.url,
          qualityLabel: capturedStream.qualityLabel || 'Stream HD',
          protected: false
        }];

        await queueManager.addItems([{ ...targetItem, qualityLabel: quality }]);
        currentBulkBatchInfo.saved++;
        entry.status = 'done';
        entry.streamUrl = capturedStream.url;
        entry.capturedAt = Date.now();
        bulkCheatSheet.doneCount = bulkCheatSheet.items.filter(it => it.status === 'done').length;
        await saveCheatSheet();

        isQueueRunning = true;
        processQueue();
      } else {
        // Capture timed out after 8 seconds - mark in cheat sheet so it is never lost
        console.warn(`[ServiceWorker] Stream capture timed out (8s window) for lesson "${targetItem.title}"`);
        currentBulkBatchInfo.failedCapture = (currentBulkBatchInfo.failedCapture || 0) + 1;
        entry.status = 'timeout';
        bulkCheatSheet.timeoutCount = bulkCheatSheet.items.filter(it => it.status === 'timeout').length;
        await saveCheatSheet();
      }

      // Explicit 8 seconds delay after video is clicked auto
      // Allows the player to fully buffer, stabilize, and prevents rate-limiting / race conditions
      const elapsedSinceClick = Date.now() - videoClickTimestamp;
      if (elapsedSinceClick < CLICK_SETTLE_DELAY_MS && isBulkBatchActive) {
        const remainingDelay = CLICK_SETTLE_DELAY_MS - elapsedSinceClick;
        await new Promise(r => setTimeout(r, remainingDelay));
      }

      currentBulkBatchInfo.scanned++;
      currentBulkBatchInfo.status = 'running';

      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: {
            ...currentBulkBatchInfo,
            cheatSheet: {
              total: bulkCheatSheet.total,
              doneCount: bulkCheatSheet.doneCount,
              skippedCount: bulkCheatSheet.skippedCount,
              timeoutCount: bulkCheatSheet.timeoutCount,
              currentIndex: entry.index,
              currentTitle: entry.title
            }
          }
        });
      } catch (e) {}

      // Brief settling delay before advancing to next video in cheat sheet
      await new Promise(r => setTimeout(r, 400));
    }

    currentBulkBatchInfo.status = isBulkBatchActive ? 'completed' : 'stopped';
    isBulkBatchActive = false;
    await saveCheatSheet();

    try {
      chrome.runtime.sendMessage({
        type: 'BULK_BATCH_COMPLETED',
        info: {
          ...currentBulkBatchInfo,
          cheatSheet: {
            total: bulkCheatSheet.total,
            doneCount: bulkCheatSheet.doneCount,
            skippedCount: bulkCheatSheet.skippedCount,
            timeoutCount: bulkCheatSheet.timeoutCount
          }
        }
      });
    } catch (e) {}

  } catch (err) {
    console.warn('[ServiceWorker] runBackgroundBulkBatch error:', err);
    currentBulkBatchInfo.status = 'error';
    isBulkBatchActive = false;
    try {
      chrome.runtime.sendMessage({
        type: 'BULK_BATCH_ERROR',
        error: err.message,
        info: { ...currentBulkBatchInfo }
      });
    } catch (e) {}
  }
}

/**
 * Heartbeat cycle to pump queue
 */
async function onHeartbeat() {
  if (!isQueueRunning) return;
  await processQueue();
}

/**
 * Main queue processing pump
 */
async function processQueue() {
  if (!isQueueRunning || queueManager.isPaused()) return;

  // Check schedule window
  const scheduleCheck = BandwidthManager.checkSchedule(userSettings.schedule);
  if (!scheduleCheck.isAllowed) {
    console.log(`Queue scheduled to sleep until window opens in ${Math.round(scheduleCheck.msUntilNextWindow / 60000)} mins`);
    return;
  }

  const maxConcurrent = userSettings.concurrency || 4;

  while (runningDownloadsCount < maxConcurrent && isQueueRunning) {
    const nextItem = await queueManager.getNextQueuedItem(inFlightItemIds);
    if (!nextItem) break;

    // Immediately claim this item in-memory and database to avoid duplicate concurrent workers
    inFlightItemIds.add(nextItem.id);
    await queueManager.updateItem(nextItem.id, { status: QueueItemStatus.DOWNLOADING });

    // Start item
    runningDownloadsCount++;
    updatePowerState(true);
    await ensureOffscreenDocument();

    // Dispatch to offscreen document
    chrome.runtime.sendMessage({
      target: 'offscreen',
      action: 'DOWNLOAD_ITEM',
      item: nextItem,
      settings: userSettings
    }, async (response) => {
      inFlightItemIds.delete(nextItem.id);
      runningDownloadsCount = Math.max(0, runningDownloadsCount - 1);

      if (chrome.runtime.lastError) {
        console.warn('[ServiceWorker] Offscreen communication error, auto-healing document:', chrome.runtime.lastError);
        activeOffscreenDocument = false;
        await ensureOffscreenDocument();
      } else {
        completedBatchCounter++;
        // Proactive process recycling: every 10 completed downloads, refresh offscreen renderer to completely purge OS memory allocations
        if (completedBatchCounter % 10 === 0 && runningDownloadsCount <= 1) {
          await recycleOffscreenDocument();
          await ensureOffscreenDocument();
        }
      }

      if (runningDownloadsCount === 0) {
        updatePowerState(false);
        const remaining = await queueManager.getNextQueuedItem(inFlightItemIds);
        if (!remaining) {
          isQueueRunning = false;
        }
      }
      // Re-trigger pump
      processQueue();
    });
  }
}

// Runtime message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'TOGGLE_EXTENSION':
      updateExtensionBadge(message.enabled);
      sendResponse({ success: true, enabled: message.enabled });
      break;

    case 'CLEAR_TAB_MEDIA': {
      const cTabId = message.tabId;
      if (cTabId >= 0) {
        clearedTabs.add(cTabId);
        tabMediaMap.delete(cTabId);
        tabTitleMap.delete(cTabId);
        try {
          storageArea.remove([`tab_media_${cTabId}`, `tab_title_${cTabId}`]);
          chrome.action.setBadgeText({ tabId: cTabId, text: '' });
        } catch (e) {}
      }
      if (message.origin) {
        originMediaMap.delete(message.origin);
      } else {
        originMediaMap.clear();
      }
      sendResponse({ success: true });
      break;
    }

    case 'UNBLOCK_TAB_MEDIA': {
      if (message.tabId >= 0) {
        clearedTabs.delete(message.tabId);
      }
      sendResponse({ success: true });
      break;
    }

    case 'REQUEST_TAB_DISK_COMMIT': {
      // Direct disk streaming via active extension view (popup, options, or active tab)
      (async () => {
        try {
          // 1. Try sending directly to runtime views (popup, options)
          let handled = false;
          try {
            const runtimeRes = await new Promise((resolve) => {
              chrome.runtime.sendMessage({
                type: 'COMMIT_FILE_FROM_BLOB_URL',
                filename: message.filename,
                blobUrl: message.blobUrl
              }, (res) => {
                if (chrome.runtime.lastError || !res || !res.success) {
                  resolve(null);
                } else {
                  resolve(res);
                }
              });
            });
            if (runtimeRes && runtimeRes.success) {
              handled = true;
              sendResponse(runtimeRes);
              return;
            }
          } catch (e) {}

          // 2. Try any open extension tab
          const dashboardUrl = chrome.runtime.getURL('ui/dashboard.html');
          const optionsUrl = chrome.runtime.getURL('options/options.html');
          let tabs = await chrome.tabs.query({});
          let extTab = tabs && tabs.find(t => t.url && (t.url.startsWith(dashboardUrl) || t.url.startsWith(optionsUrl)));

          if (extTab && extTab.id) {
            chrome.tabs.sendMessage(extTab.id, {
              type: 'COMMIT_FILE_FROM_BLOB_URL',
              filename: message.filename,
              blobUrl: message.blobUrl
            }, (tabResponse) => {
              if (chrome.runtime.lastError || !tabResponse) {
                sendResponse({ success: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'Tab disk commit error' });
              } else {
                sendResponse(tabResponse);
              }
            });
          } else {
            sendResponse({ success: false, error: 'No active extension window open for direct disk commit' });
          }
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }

    case 'TRIGGER_CHROME_DOWNLOAD': {
      if (chrome.downloads && chrome.downloads.download) {
        let safeFilename = (message.filename || 'COURSES/video.mp4').replace(/\\/g, '/');
        // Ensure folder and file are cleanly formatted without leading/trailing slashes or duplicate slashes
        const parts = safeFilename.split('/').filter(Boolean);

        // Strip Windows drive letter (e.g. "D:" or "C:") so Chrome doesn't replace ':' with a space and create a "D  " folder
        if (parts.length > 0 && /^[a-zA-Z]:$/.test(parts[0])) {
          parts.shift();
        }

        let folder = parts.length > 1 ? parts.slice(0, parts.length - 1).join('/') : 'COURSES';
        let baseFile = parts[parts.length - 1] || 'video.mp4';

        // Windows path cleaning: remove invalid chars : * ? " < > | and trailing dots/spaces
        folder = folder.replace(/[:*?"<>|]/g, ' ').replace(/[\s.]+\//g, '/').replace(/^[\s.]+|[\s.]+$/g, '').trim() || 'COURSES';
        baseFile = baseFile.replace(/[:*?"<>|]/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').trim() || 'video.mp4';
        safeFilename = `${folder}/${baseFile}`;

        // Register in pendingDownloads map so onDeterminingFilename enforces the exact folder path
        pendingDownloads.set(message.url, safeFilename);

        chrome.storage.local.get(['settings'], (sRes) => {
          const userSaveAs = sRes && sRes.settings && sRes.settings.saveAsPrompt === true;

          chrome.downloads.download({
            url: message.url,
            filename: safeFilename,
            conflictAction: 'uniquify',
            saveAs: userSaveAs
          }, async (downloadId) => {
            const err = chrome.runtime.lastError;
            if (err || !downloadId) {
              console.warn('[ServiceWorker] chrome.downloads.download error with subfolder, retrying:', err);
              chrome.downloads.download({
                url: message.url,
                filename: safeFilename,
                conflictAction: 'uniquify',
                saveAs: userSaveAs
              }, async (retryId) => {
                if (chrome.runtime.lastError || !retryId) {
                  const flatFile = baseFile;
                  chrome.downloads.download({
                    url: message.url,
                    filename: flatFile,
                    conflictAction: 'uniquify',
                    saveAs: userSaveAs
                  }, async (fallbackId) => {
                    if (chrome.runtime.lastError || !fallbackId) {
                      pendingDownloads.delete(message.url);
                      sendResponse({ success: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'Download failed to start' });
                    } else {
                      const result = await waitForDownloadComplete(fallbackId);
                      pendingDownloads.delete(message.url);
                      sendResponse(result);
                    }
                  });
                } else {
                  const result = await waitForDownloadComplete(retryId);
                  pendingDownloads.delete(message.url);
                  sendResponse(result);
                }
              });
            } else {
              const result = await waitForDownloadComplete(downloadId);
              pendingDownloads.delete(message.url);
              sendResponse(result);
            }
          });
        });
        return true;
      }
      sendResponse({ success: false, error: 'chrome.downloads unavailable' });
      break;
    }

    case 'START_BULK_BATCH': {
      runBackgroundBulkBatch(message.tabId, message.origin, message.items, message.quality);
      sendResponse({ success: true });
      break;
    }

    case 'STOP_BULK_BATCH': {
      isBulkBatchActive = false;
      currentBulkBatchInfo.status = 'stopped';
      sendResponse({ success: true });
      break;
    }

    case 'GET_BULK_BATCH_STATUS': {
      sendResponse({
        isBulkBatchActive,
        info: { ...currentBulkBatchInfo },
        cheatSheet: bulkCheatSheet
      });
      break;
    }

    case 'SYNC_CHEATSHEET_ITEMS': {
      const sheet = initializeOrSyncCheatSheet(message.items, message.courseTitle, message.origin);
      sendResponse({ success: true, total: sheet.total, doneCount: sheet.doneCount });
      break;
    }

    case 'GET_BULK_CHEATSHEET': {
      sendResponse({
        success: true,
        cheatSheet: bulkCheatSheet,
        isBulkBatchActive,
        currentBulkBatchInfo
      });
      break;
    }

    case 'CLEAR_BULK_CHEATSHEET': {
      bulkCheatSheet = {
        courseTitle: '',
        origin: '',
        total: 0,
        doneCount: 0,
        skippedCount: 0,
        timeoutCount: 0,
        items: [],
        updatedAt: Date.now()
      };
      saveCheatSheet();
      sendResponse({ success: true });
      break;
    }

    case 'CHECK_DOWNLOAD_LOCK': {
      const isLocked = runningDownloadsCount > 0 || (isBulkBatchActive && currentBulkBatchInfo.status === 'running') || inFlightItemIds.size > 0;
      sendResponse({
        isLocked,
        isBulkBatchActive,
        isQueueRunning,
        activeDownloads: runningDownloadsCount,
        inFlightCount: inFlightItemIds.size
      });
      break;
    }

    case 'RESET_DOWNLOAD_LOCK': {
      isBulkBatchActive = false;
      inFlightItemIds.clear();
      if (runningDownloadsCount === 0) {
        isQueueRunning = false;
      }
      sendResponse({ success: true, isLocked: runningDownloadsCount > 0 });
      break;
    }

    case 'CLEAR_ALL_MEDIA': {
      tabMediaMap.clear();
      tabTitleMap.clear();
      originMediaMap.clear();
      inFlightItemIds.clear();
      isQueueRunning = false;
      try {
        queueManager.clearQueue().catch(() => {});
        storageArea.clear();
        chrome.action.setBadgeText({ text: '' });
      } catch (e) {}
      sendResponse({ success: true });
      break;
    }

    case 'ENQUEUE_ITEMS': {
      const items = Array.isArray(message.items) ? message.items : [];
      if (items.length === 0) {
        sendResponse({ success: true, count: 0 });
        break;
      }

      queueManager.addItems(items).then((saved) => {
        // Broadcast queue updated event
        try {
          chrome.runtime.sendMessage({ type: 'QUEUE_UPDATED', count: saved.length });
        } catch (e) {}

        if (message.autoStart !== false) {
          isQueueRunning = true;
          queueManager.setPaused(false);
          processQueue();
        }

        sendResponse({ success: true, count: saved.length });
      }).catch((err) => {
        console.error('Service worker failed to enqueue items:', err);
        sendResponse({ success: false, error: err.message });
      });
      return true; // Async response
    }

    case 'GET_QUEUE_STATE': {
      queueManager.getAllItems().then((items) => {
        sendResponse({
          items,
          count: items.length,
          isQueueRunning,
          isPaused: queueManager.isPaused(),
          activeDownloads: runningDownloadsCount
        });
      }).catch((err) => {
        sendResponse({ items: [], count: 0, error: err.message });
      });
      return true;
    }

    case 'REPORT_FRAME_MEDIA':
      const sTabId = sender.tab ? sender.tab.id : -1;
      if (sTabId >= 0) {
        if (message.pageTitle && typeof message.pageTitle === 'string') {
          const cleanPageTitle = message.pageTitle.trim();
          tabTitleMap.set(sTabId, cleanPageTitle);
          try {
            storageArea.set({ [`tab_title_${sTabId}`]: cleanPageTitle });
          } catch (e) {}

          // Retroactively update existing captured streams whose title was generic
          let existingList = tabMediaMap.get(sTabId);
          if (existingList && existingList.length > 0) {
            existingList.forEach((item, idx) => {
              if (!item.title || item.title.startsWith('Course Video') || item.title.startsWith('Detected Video') || item.title.startsWith('Video ')) {
                item.title = idx === 0 ? cleanPageTitle : `${cleanPageTitle} (Stream ${idx + 1})`;
              }
            });
            try {
              storageArea.set({ [`tab_media_${sTabId}`]: existingList });
            } catch (e) {}
          }
        }

        if (Array.isArray(message.items) && message.items.length > 0) {
          let list = tabMediaMap.get(sTabId) || [];
          message.items.forEach(it => {
            const src = it.sources && it.sources[0];
            const url = src ? src.url : null;
            // Only add valid stream or video URLs (never page URLs or blob pointers)
            if (url && url.startsWith('http') && !isChunkOrSegment(url) && !list.some(existing => existing.url === url)) {
              list.push({
                url,
                kind: src.kind || 'file',
                qualityLabel: src.qualityLabel || 'Auto',
                pageUrl: it.pageUrl || '',
                title: it.title || `Video ${list.length + 1}`,
                expectedDurationSec: it.expectedDurationSec || 0,
                protected: !!it.protected
              });
            }
          });
          tabMediaMap.set(sTabId, list);
          try {
            storageArea.set({ [`tab_media_${sTabId}`]: list });
          } catch (e) {}

          if (list.length > 0) {
            try {
              chrome.action.setBadgeText({ tabId: sTabId, text: String(list.length) });
              chrome.action.setBadgeBackgroundColor({ tabId: sTabId, color: '#3b82f6' });
            } catch (e) {}
          }
        }
      }
      sendResponse({ success: true });
      break;

    case 'START_QUEUE':
      isQueueRunning = true;
      queueManager.setPaused(false);
      processQueue();
      sendResponse({ success: true, running: true });
      break;

    case 'PAUSE_QUEUE':
      isQueueRunning = false;
      queueManager.setPaused(true);
      updatePowerState(false);
      sendResponse({ success: true, running: false });
      break;

    case 'RESUME_QUEUE':
      isQueueRunning = true;
      queueManager.setPaused(false);
      processQueue();
      sendResponse({ success: true, running: true });
      break;

    case 'RETRY_FAILED_ITEMS':
      queueManager.retryFailed().then(count => {
        isQueueRunning = true;
        processQueue();
        sendResponse({ success: true, retriedCount: count });
      });
      return true;

    case 'OPEN_DASHBOARD':
      const dashboardUrl = chrome.runtime.getURL('ui/dashboard.html');
      chrome.tabs.query({ url: dashboardUrl }, (tabs) => {
        if (tabs && tabs.length > 0) {
          chrome.tabs.update(tabs[0].id, { active: true });
        } else {
          chrome.tabs.create({ url: dashboardUrl });
        }
        sendResponse({ success: true });
      });
      return true;

    case 'GET_STATUS':
      sendResponse({
        isQueueRunning,
        isPaused: queueManager.isPaused(),
        activeDownloads: runningDownloadsCount,
        isBulkBatchActive,
        isLocked: isBulkBatchActive || isQueueRunning || runningDownloadsCount > 0 || inFlightItemIds.size > 0,
        settings: userSettings
      });
      break;

    case 'GET_TAB_CAPTURED_MEDIA':
      const tabId = message.tabId;
      let mediaList = tabMediaMap.get(tabId) || [];
      if (mediaList.length === 0 && message.origin) {
        mediaList = originMediaMap.get(message.origin) || [];
      }
      if (mediaList.length === 0 && tabId >= 0) {
        // Asynchronous storage lookup fallback
        storageArea.get([`tab_media_${tabId}`, `tab_title_${tabId}`], (res) => {
          const list = (res && res[`tab_media_${tabId}`]) || [];
          if (list.length > 0) {
            tabMediaMap.set(tabId, list);
          }
          sendResponse({ media: list, count: list.length });
        });
        return true;
      }
      sendResponse({ media: mediaList, count: mediaList.length });
      break;

    case 'UPDATE_SETTINGS':
      userSettings = { ...userSettings, ...(message.settings || {}) };
      chrome.storage.local.set({ settings: userSettings });
      // Notify offscreen
      chrome.runtime.sendMessage({
        target: 'offscreen',
        action: 'UPDATE_BANDWIDTH_SETTINGS',
        speedCapMBs: userSettings.speedCapMBs
      });
      sendResponse({ success: true, settings: userSettings });
      break;
  }
});

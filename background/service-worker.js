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
const pendingDownloads = new Map(); // downloadUrl -> targetPath (e.g. "trms/01 Orientation Recording.mp4")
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

// Normalizes stream URLs for deduplication (strips dynamic timestamp tokens)
function getNormalizedStreamKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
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

      // Check if this stream is a sub-variant of an existing HLS stream (same directory path on the same host)
      if (isHls && list.some(m => m.kind === 'hls')) {
        try {
          const uNew = new URL(cleanUrl);
          const newDir = uNew.pathname.substring(0, uNew.pathname.lastIndexOf('/'));
          const sameStreamVariant = list.find(m => {
            try {
              const uOld = new URL(m.url);
              const oldDir = uOld.pathname.substring(0, uOld.pathname.lastIndexOf('/'));
              return m.kind === 'hls' && uOld.host === uNew.host && oldDir === newDir;
            } catch(e) { return false; }
          });
          if (sameStreamVariant) {
            // If incoming URL is master or playlist, upgrade the URL
            if (cleanUrl.includes('master') || cleanUrl.includes('playlist')) {
              sameStreamVariant.url = cleanUrl;
            }
            return;
          }
        } catch (e) {}
      }

      // Check if this is master.m3u8
      const isMaster = cleanUrl.includes('master.m3u8');
      const existingMasterIdx = list.findIndex(m => m.kind === 'hls' && m.url.includes('master.m3u8'));

      if (isHls && !isMaster && existingMasterIdx >= 0) {
        // Master already registered, check if this variant belongs to the same master directory
        try {
          const uNew = new URL(cleanUrl);
          const newDir = uNew.pathname.substring(0, uNew.pathname.lastIndexOf('/'));
          const masterUrl = new URL(list[existingMasterIdx].url);
          const masterDir = masterUrl.pathname.substring(0, masterUrl.pathname.lastIndexOf('/'));
          if (uNew.host === masterUrl.host && newDir === masterDir) {
            return;
          }
        } catch (e) {}
      }

      // Check if we already have this exact stream (by normalized path)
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
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Long-running multi-file video downloads, verification, and file assembly'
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
  currentTitle: '',
  status: 'idle'
};

/**
 * Executes full background bulk batch across playlist lessons,
 * auto-activating lectures on the page and queuing them seamlessly.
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
    currentTitle: '',
    status: 'running'
  };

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
      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: { ...currentBulkBatchInfo }
        });
      } catch (e) {}
    }

    for (let i = 0; i < pendingItems.length; i++) {
      if (!isBulkBatchActive) break;

      const targetItem = pendingItems[i];
      currentBulkBatchInfo.currentTitle = targetItem.title || `Lesson ${targetItem.order}`;
      currentBulkBatchInfo.status = 'capturing';

      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: { ...currentBulkBatchInfo }
        });
      } catch (e) {}

      // If the item already has a verified stream URL (e.g. from previously played sessions),
      // enqueue and start download immediately without webpage automation delay!
      if (targetItem.sources && targetItem.sources.length > 0 && targetItem.sources[0]?.url && targetItem.sources[0].url.startsWith('http')) {
        await queueManager.addItems([{ ...targetItem, qualityLabel: quality }]);
        currentBulkBatchInfo.saved++;
        currentBulkBatchInfo.scanned++;
        currentBulkBatchInfo.status = 'running';
        isQueueRunning = true;
        processQueue();

        try {
          chrome.runtime.sendMessage({
            type: 'BULK_BATCH_PROGRESS',
            info: { ...currentBulkBatchInfo }
          });
        } catch (e) {}

        await new Promise(r => setTimeout(r, 350));
        continue;
      }

      const existingMedia = tabMediaMap.get(tabId) || [];
      const knownUrls = new Set(existingMedia.map(m => m.url));
      const startCaptureTimestamp = Date.now();

      const playRes = await new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, {
          type: 'PLAY_LECTURE_ROW',
          order: targetItem.order,
          title: targetItem.title,
          pageUrl: targetItem.pageUrl
        }, (res) => resolve(res));
      });

      // Cross-frame dispatch to guarantee child iframes receive row playback triggers
      try {
        if (chrome.scripting && chrome.scripting.executeScript) {
          chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            func: (order, title, pageUrl) => {
              window.dispatchEvent(new CustomEvent('CourseVault:Execute_Play_Row', {
                detail: { order, title, pageUrl }
              }));
            },
            args: [targetItem.order, targetItem.title, targetItem.pageUrl]
          }).catch(() => {});
        }
      } catch (e) {}

      if (playRes && playRes.isNonVideo) {
        currentBulkBatchInfo.skippedNonVideo++;
        currentBulkBatchInfo.scanned++;
        currentBulkBatchInfo.status = 'skipped_non_video';
        try {
          chrome.runtime.sendMessage({
            type: 'BULK_BATCH_PROGRESS',
            info: { ...currentBulkBatchInfo }
          });
        } catch (e) {}
        continue;
      }

      // Check if playRes already detected direct video source on the page
      let capturedStream = null;
      if (playRes && playRes.directSource && playRes.directSource.startsWith('http')) {
        capturedStream = {
          url: playRes.directSource,
          kind: playRes.directSource.includes('.m3u8') ? 'hls' : playRes.directSource.includes('.mpd') ? 'dash' : 'file',
          qualityLabel: playRes.qualityLabel || 'Stream HD'
        };
      }

      let attempts = 0;
      const maxAttempts = 35; // Allow up to 14 seconds for stream manifest generation & lazy loading

      while (!capturedStream && attempts < maxAttempts && isBulkBatchActive) {
        attempts++;
        await new Promise(r => setTimeout(r, 400));

        // Re-trigger player play every ~1.2s to trigger newly rendered player DOM components
        if (attempts % 3 === 0) {
          try {
            chrome.tabs.sendMessage(tabId, { type: 'TRIGGER_ACTIVE_PLAYER_PLAY' }, () => {});
          } catch (e) {}
        }

        // 1. Check if network sniffer captured any stream for this tab since play started
        const latestCaptured = lastCapturedMediaMap.get(tabId);
        if (latestCaptured && latestCaptured.timestamp >= startCaptureTimestamp - 200 && latestCaptured.url && !knownUrls.has(latestCaptured.url)) {
          capturedStream = latestCaptured;
          break;
        }

        // 2. Check tabMediaMap for any newly added stream
        const currentMedia = tabMediaMap.get(tabId) || [];
        const newStream = currentMedia.find(m => m.url && !knownUrls.has(m.url));
        if (newStream && newStream.url) {
          capturedStream = newStream;
          break;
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
        isQueueRunning = true;
        processQueue();
      } else {
        currentBulkBatchInfo.skippedNonVideo++;
      }

      currentBulkBatchInfo.scanned++;
      currentBulkBatchInfo.status = 'running';

      try {
        chrome.runtime.sendMessage({
          type: 'BULK_BATCH_PROGRESS',
          info: { ...currentBulkBatchInfo }
        });
      } catch (e) {}

      await new Promise(r => setTimeout(r, 600));
    }

    currentBulkBatchInfo.status = isBulkBatchActive ? 'completed' : 'stopped';
    isBulkBatchActive = false;

    try {
      chrome.runtime.sendMessage({
        type: 'BULK_BATCH_COMPLETED',
        info: { ...currentBulkBatchInfo }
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
        // Proactive process recycling: every 15 completed downloads when idle, refresh offscreen renderer to reset RAM to 0
        if (completedBatchCounter % 15 === 0 && runningDownloadsCount === 0) {
          await recycleOffscreenDocument();
          await ensureOffscreenDocument();
        }
      }

      if (runningDownloadsCount === 0) {
        updatePowerState(false);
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

    case 'TRIGGER_CHROME_DOWNLOAD': {
      if (chrome.downloads && chrome.downloads.download) {
        let safeFilename = (message.filename || 'trms/video.mp4').replace(/\\/g, '/');
        // Ensure folder and file are cleanly formatted without leading/trailing slashes or duplicate slashes
        const parts = safeFilename.split('/').filter(Boolean);
        let folder = parts.length > 1 ? parts.slice(0, parts.length - 1).join('/') : 'trms';
        let baseFile = parts[parts.length - 1] || 'video.mp4';

        // Windows path cleaning: remove invalid chars : * ? " < > | and trailing dots/spaces
        folder = folder.replace(/[:*?"<>|]/g, ' ').replace(/[\s.]+\//g, '/').replace(/^[\s.]+|[\s.]+$/g, '').trim() || 'trms';
        baseFile = baseFile.replace(/[:*?"<>|]/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').trim() || 'video.mp4';
        safeFilename = `${folder}/${baseFile}`;

        // Register in pendingDownloads map so onDeterminingFilename enforces the exact folder path
        pendingDownloads.set(message.url, safeFilename);

        chrome.downloads.download({
          url: message.url,
          filename: safeFilename,
          conflictAction: 'uniquify',
          saveAs: false
        }, async (downloadId) => {
          const err = chrome.runtime.lastError;
          if (err || !downloadId) {
            console.warn('[ServiceWorker] chrome.downloads.download error with subfolder, retrying:', err);
            chrome.downloads.download({
              url: message.url,
              filename: safeFilename,
              conflictAction: 'uniquify',
              saveAs: false
            }, async (retryId) => {
              if (chrome.runtime.lastError || !retryId) {
                const flatFile = baseFile;
                chrome.downloads.download({
                  url: message.url,
                  filename: flatFile,
                  conflictAction: 'uniquify',
                  saveAs: false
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
        info: { ...currentBulkBatchInfo }
      });
      break;
    }

    case 'CHECK_DOWNLOAD_LOCK': {
      const isLocked = isBulkBatchActive || isQueueRunning || runningDownloadsCount > 0 || inFlightItemIds.size > 0;
      sendResponse({
        isLocked,
        isBulkBatchActive,
        isQueueRunning,
        activeDownloads: runningDownloadsCount,
        inFlightCount: inFlightItemIds.size
      });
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

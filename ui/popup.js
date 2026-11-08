/**
 * CourseVault Bulk Downloader - Popup Script
 */

import { QueueManager, QueueItemStatus } from '../core/queue.js';
import { findAdapter } from '../adapters/index.js';
import { getDirectoryHandle, pickTargetDirectory, getTargetFolderName, getCustomTargetFolder, setCustomTargetFolder } from '../core/storage.js';

const queueManager = new QueueManager();
let currentItems = [];
let currentTabId = null;
let currentTabUrl = '';
let networkStreams = [];
let domItems = [];
let detectedPlatform = '';
let isDrmProtected = false;

document.addEventListener('DOMContentLoaded', async () => {
  await queueManager.init();

  const platformBadge = document.getElementById('platform-badge');
  const itemsCountBadge = document.getElementById('items-count-badge');
  const folderStatusText = document.getElementById('folder-status-text');
  const btnPopupFolder = document.getElementById('btn-popup-folder');
  const drmWarning = document.getElementById('drm-warning');
  const btnDownloadAll = document.getElementById('btn-download-all');
  const btnDownloadAllText = document.getElementById('btn-download-all-text');
  const btnDownloadCurrent = document.getElementById('btn-download-current');
  const btnAutoScroll = document.getElementById('btn-auto-scroll');
  const btnOpenOptions = document.getElementById('btn-open-options');
  const qualitySelect = document.getElementById('quality-select');
  const extensionToggle = document.getElementById('extension-toggle');
  const toggleLabel = document.getElementById('toggle-label');
  const disabledBanner = document.getElementById('disabled-banner');
  const popupMainContent = document.getElementById('popup-main-content');
  const filterInput = document.getElementById('video-filter-input');
  const videosContainer = document.getElementById('detected-videos-container');
  const activeDlCard = document.getElementById('active-download-card');
  const btnRefreshScan = document.getElementById('btn-refresh-scan');
  const btnClearHistory = document.getElementById('btn-clear-history');
  const capturedSection = document.getElementById('captured-section');
  const capturedCount = document.getElementById('captured-count');
  const capturedVideosContainer = document.getElementById('captured-videos-container');
  const btnDownloadCaptured = document.getElementById('btn-download-captured');
  const cbSelectAllCaptured = document.getElementById('cb-select-all-captured');
  const capturedSelectedCount = document.getElementById('captured-selected-count');
  const sectionDivider = document.getElementById('section-divider');
  const fullPlaylistCount = document.getElementById('full-playlist-count');
  const playlistSelectBar = document.getElementById('playlist-select-bar');
  const cbSelectAllPlaylist = document.getElementById('cb-select-all-playlist');
  const playlistSelectedCount = document.getElementById('playlist-selected-count');
  const playlistTotalCount = document.getElementById('playlist-total-count');
  const btnSelectAllPlaylist = document.getElementById('btn-select-all-playlist');
  const btnUnselectAllPlaylist = document.getElementById('btn-unselect-all-playlist');

  const selectedCapturedKeys = new Set();
  const selectedPlaylistKeys = new Set();
  let isPlaylistSelectionInitialized = false;
  const initializedPlaylistKeys = new Set();
  let isCapturedSelectionInitialized = false;
  const initializedCapturedKeys = new Set();

  function getItemKey(item, idx) {
    if (item.id) return String(item.id);
    const cleanTitle = (item.title || '').replace(/\s+/g, ' ').trim();
    return `item-${item.order || idx + 1}-${cleanTitle}`;
  }

  // Check save directory
  async function refreshFolderDisplay() {
    try {
      const dirHandle = await getDirectoryHandle('default');
      if (dirHandle && dirHandle.name) {
        folderStatusText.textContent = `📁 [Direct Disk] ${dirHandle.name}/`;
        folderStatusText.style.color = '#34d399';
        folderStatusText.title = `Direct disk streaming enabled to selected folder: ${dirHandle.name}`;
        return;
      }
    } catch (e) { }

    try {
      const customPath = await getCustomTargetFolder();
      if (customPath && customPath !== 'D:\\COURSES') {
        const cleanPath = customPath.replace(/^[\\\/]+|[\\\/]+$/g, '');
        const display = /^[a-zA-Z]:/.test(cleanPath) ? cleanPath : `D:\\${cleanPath}`;
        folderStatusText.textContent = `📁 ${display}/`;
        folderStatusText.style.color = '#38bdf8';
        folderStatusText.title = `Target destination path: ${display}`;
        return;


      }
    } catch (e) { }

    folderStatusText.textContent = `📁 Select D:\\COURSES`;
    folderStatusText.style.color = '#38bdf8';
    folderStatusText.title = `Click to connect your D:\\COURSES folder so videos save directly to D:`;
  }
  await refreshFolderDisplay();

  let isBulkBatchRunning = false;
  let isAnyDownloadActive = false;

  function updateFolderLockUI(isLocked) {
    if (btnPopupFolder) {
      btnPopupFolder.disabled = false;
      btnPopupFolder.classList.remove('locked');
      btnPopupFolder.style.opacity = '1';
      btnPopupFolder.style.cursor = 'pointer';
      btnPopupFolder.title = isLocked ? 'Browse folder on disk (Downloads active - applies to upcoming items)' : 'Browse and pick folder on disk (C: drive or any folder)';
      btnPopupFolder.innerHTML = '📁 Browse';
    }
    const btnCustomPath = document.getElementById('btn-popup-custom-path');
    if (btnCustomPath) {
      btnCustomPath.disabled = false;
      btnCustomPath.classList.remove('locked');
      btnCustomPath.style.opacity = '1';
      btnCustomPath.style.cursor = 'pointer';
      btnCustomPath.title = isLocked ? 'Set custom destination path (Downloads active - applies to upcoming items)' : 'Set custom destination path on D: drive';
    }
    if (folderStatusText) {
      folderStatusText.classList.remove('locked');
      folderStatusText.classList.add('clickable');
      folderStatusText.style.cursor = 'pointer';
      folderStatusText.title = isLocked ? 'Click to select destination path (Downloads active)' : 'Click to select D:\\COURSES folder on disk';
    }
  }

  // Check download lock status immediately on popup open
  chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (res) => {
    if (res && res.isLocked) {
      if (res.isBulkBatchActive) isBulkBatchRunning = true;
      if (res.activeDownloads > 0 || res.inFlightCount > 0 || res.isQueueRunning) isAnyDownloadActive = true;
      updateFolderLockUI(true);
    }
  });

  // Pick destination folder directly from popup via folder browser
  async function handlePickFolder() {
    try {
      const lockStatus = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (res) => {
          if (chrome.runtime.lastError || !res) resolve({ isLocked: false });
          else resolve(res);
        });
      });
      if (lockStatus && lockStatus.isLocked && lockStatus.activeDownloads > 0) {
        const proceed = confirm('Downloads are currently in progress. Changing the destination folder will apply to upcoming downloads. Continue?');
        if (!proceed) return;
      }
    } catch (e) { }

    try {
      const handle = await pickTargetDirectory(true);
      if (handle) {
        await refreshFolderDisplay();
        alert(`✔ Connected to "${handle.name}" on disk!\nDirect disk writing to D:\\${handle.name} is now active.`);
      }
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        const fallback = prompt(`Folder browser notice: ${err.message}\n\nEnter custom folder name or path (e.g. D:\\COURSES):\n(Note: To save directly to D:\\ without dialogs, also set Chrome's download location to D:\\ in chrome://settings/downloads)`, 'D:\\COURSES');
        if (fallback !== null && fallback.trim() !== '') {
          await setCustomTargetFolder(fallback.trim());
          await refreshFolderDisplay();
        }
      }
    }
  }

  // Enter/edit custom path directly (e.g. D:\COURSES, E:\Videos)
  async function handleCustomPathPrompt() {
    try {
      const lockStatus = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (res) => {
          if (chrome.runtime.lastError || !res) resolve({ isLocked: false });
          else resolve(res);
        });
      });
      if (lockStatus && lockStatus.isLocked && lockStatus.activeDownloads > 0) {
        const proceed = confirm('Downloads are currently in progress. Changing the destination path will apply to upcoming downloads. Continue?');
        if (!proceed) return;
      }
    } catch (e) { }

    // First attempt to open folder picker to bind physical disk handle
    try {
      const handle = await pickTargetDirectory(true);
      if (handle) {
        await refreshFolderDisplay();
        alert(`✔ Connected to "${handle.name}" on disk!\nDirect disk writing to D:\\${handle.name} is now active.`);
        return;
      }
    } catch (pickerErr) {
      if (pickerErr && pickerErr.name === 'AbortError') return;
    }

    const current = await getCustomTargetFolder();
    const input = prompt(
      'Enter custom destination folder or drive path (e.g., D:\\COURSES or D:\\MyVideos):\n\nImportant: To make Chrome save files directly to D:\\ without C: drive sandboxing, make sure your Chrome Download Location in chrome://settings/downloads is set to D:\\ (or D:\\COURSES).',
      current || 'D:\\COURSES'
    );
    if (input !== null && input.trim() !== '') {
      await setCustomTargetFolder(input.trim());
      await refreshFolderDisplay();
    }
  }

  if (btnPopupFolder) btnPopupFolder.addEventListener('click', handlePickFolder);
  const btnPopupCustom = document.getElementById('btn-popup-custom-path');
  if (btnPopupCustom) btnPopupCustom.addEventListener('click', handleCustomPathPrompt);
  if (folderStatusText) folderStatusText.addEventListener('click', handleCustomPathPrompt);

  // Direct disk commit listener in popup (writes directly to D: when popup is open)
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'COMMIT_FILE_FROM_BLOB_URL') {
      (async () => {
        try {
          const handle = await getDirectoryHandle('default');
          if (!handle) {
            sendResponse({ success: false, error: 'No directory handle in popup' });
            return;
          }
          if (typeof handle.queryPermission === 'function') {
            const perm = await handle.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted') {
              sendResponse({ success: false, error: 'Directory permission not active in popup context' });
              return;
            }
          }
          const fileHandle = await handle.getFileHandle(message.filename, { create: true });
          const writable = await fileHandle.createWritable();
          const resp = await fetch(message.blobUrl);
          if (resp.body && typeof resp.body.pipeTo === 'function') {
            await resp.body.pipeTo(writable);
          } else {
            const buf = await resp.arrayBuffer();
            await writable.write(buf);
            await writable.close();
          }
          console.log(`[Popup] Direct disk commit successful for ${message.filename}`);
          sendResponse({ success: true, folderName: handle.name });
        } catch (err) {
          console.warn('[Popup] Direct disk commit fallback triggered:', (err && err.message) || err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;
    }
  });

  // Load ON / OFF state
  chrome.storage.local.get(['extensionEnabled'], (res) => {
    const isEnabled = res.extensionEnabled !== false;
    updateToggleUI(isEnabled);
  });

  function updateToggleUI(isEnabled) {
    extensionToggle.checked = isEnabled;
    toggleLabel.textContent = isEnabled ? 'ON' : 'OFF';
    toggleLabel.className = isEnabled ? 'toggle-label' : 'toggle-label off';
    disabledBanner.style.display = isEnabled ? 'none' : 'flex';
    popupMainContent.style.opacity = isEnabled ? '1' : '0.4';
    popupMainContent.style.pointerEvents = isEnabled ? 'auto' : 'none';
  }

  extensionToggle.addEventListener('change', () => {
    const isEnabled = extensionToggle.checked;
    updateToggleUI(isEnabled);

    chrome.storage.local.set({ extensionEnabled: isEnabled }, () => {
      chrome.runtime.sendMessage({ type: 'TOGGLE_EXTENSION', enabled: isEnabled });
      if (currentTabId) {
        chrome.tabs.sendMessage(currentTabId, { type: 'TOGGLE_EXTENSION', enabled: isEnabled }, () => {
          if (chrome.runtime.lastError) { }
        });
      }
    });
  });

  // Query active tab
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tabs && tabs[0]) {
    const activeTab = tabs[0];
    currentTabId = activeTab.id;
    currentTabUrl = activeTab.url || '';

    let origin = '';
    try {
      origin = currentTabUrl ? new URL(currentTabUrl).origin : '';
      const hostname = new URL(currentTabUrl).hostname;
      const adapter = findAdapter({ url: currentTabUrl, hostname });
      platformBadge.textContent = adapter.name.toUpperCase();
    } catch (e) {
      platformBadge.textContent = 'WEB';
    }

    const updateDisplayItems = () => {
      const mergedItems = [];
      const seenSources = new Set();

      // Deduplicate network streams by base path (prevent sub-variant & manifest poll duplicates)
      const uniqueStreams = [];
      const seenStreamKeys = new Set();
      networkStreams.forEach(ns => {
        const key = (ns.url || '').split('?')[0].split('#')[0];
        if (key && !seenStreamKeys.has(key)) {
          seenStreamKeys.add(key);
          uniqueStreams.push(ns);
        }
      });

      if (domItems.length > 0) {
        domItems.forEach((it, idx) => {
          const item = { ...it, order: it.order || (idx + 1) };
          const hasDirectPlayableSource = item.sources && item.sources.some(s => s.url && !s.url.startsWith('blob:') && s.kind !== 'stream');

          if (!hasDirectPlayableSource && uniqueStreams.length > 0) {
            // 1. Try to find stream matching this item's title
            const cleanTitle = (item.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
            const matchedStream = uniqueStreams.find(s => {
              if (seenSources.has(s.url)) return false;
              const cleanStreamTitle = (s.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
              return cleanStreamTitle && cleanTitle && (cleanStreamTitle === cleanTitle || cleanStreamTitle.includes(cleanTitle) || cleanTitle.includes(cleanStreamTitle));
            });

            if (matchedStream) {
              item.sources = [{
                kind: matchedStream.kind,
                url: matchedStream.url,
                qualityLabel: matchedStream.qualityLabel || 'Stream HD',
                protected: false
              }];
              seenSources.add(matchedStream.url);
            } else if (item.active && uniqueStreams.length > 0 && !seenSources.has(uniqueStreams[0].url)) {
              // Assign stream to active playing lecture if title matching was fuzzy
              item.sources = [{
                kind: uniqueStreams[0].kind,
                url: uniqueStreams[0].url,
                qualityLabel: uniqueStreams[0].qualityLabel || 'Stream HD',
                protected: false
              }];
              seenSources.add(uniqueStreams[0].url);
            }
          }
          mergedItems.push(item);
        });

        // Note: Do not append duplicate standalone items to playlist when curriculum already exists.
        // Standalone streams are cleanly displayed in the "Ready to Download" top section.
      } else if (uniqueStreams.length > 0) {
        // Only network streams detected (single or multiple standalone videos)
        uniqueStreams.forEach((ns, idx) => {
          mergedItems.push({
            order: idx + 1,
            title: ns.title || `Video ${idx + 1}`,
            pageUrl: ns.pageUrl || currentTabUrl,
            expectedDurationSec: ns.expectedDurationSec || 0,
            sources: [{
              kind: ns.kind,
              url: ns.url,
              qualityLabel: ns.qualityLabel || 'Original',
              protected: false
            }]
          });
        });
      }

      currentItems = mergedItems;
      const count = currentItems.length;

      if (count > 0) {
        itemsCountBadge.textContent = `${count} found`;
        btnDownloadAllText.textContent = count > 1 ? `Bulk Download Playlist (${count})` : `Download Video`;
        btnDownloadCurrent.disabled = false;
        btnDownloadAll.disabled = false;
      } else {
        itemsCountBadge.textContent = '0 found';
        btnDownloadAllText.textContent = 'Bulk Download Playlist';
        btnDownloadCurrent.disabled = true;
        btnDownloadAll.disabled = true;
      }

      if (detectedPlatform && detectedPlatform !== 'OFF') {
        platformBadge.textContent = detectedPlatform;
      }

      if (isDrmProtected) {
        drmWarning.style.display = 'flex';
      }

      renderVideosList(currentItems);
    };

    // Query network-captured media from background service worker
    const fetchNetworkMedia = () => {
      chrome.runtime.sendMessage({ type: 'GET_TAB_CAPTURED_MEDIA', tabId: currentTabId, origin }, (mediaRes) => {
        if (mediaRes && Array.isArray(mediaRes.media)) {
          networkStreams = mediaRes.media;
          updateDisplayItems();
        }
      });
    };

    // Query content script for DOM items & playlist
    const queryContentScript = (forceRefresh = false) => {
      chrome.tabs.sendMessage(currentTabId, { type: 'GET_DETECTED_ITEMS', forceRefresh }, (res) => {
        if (chrome.runtime.lastError) {
          if (chrome.scripting && chrome.scripting.executeScript && !currentTabUrl.startsWith('chrome://')) {
            chrome.scripting.executeScript({
              target: { tabId: currentTabId },
              files: ['content/detector.js']
            }).then(() => {
              setTimeout(() => {
                chrome.tabs.sendMessage(currentTabId, { type: 'GET_DETECTED_ITEMS', forceRefresh }, (retryRes) => {
                  if (retryRes && Array.isArray(retryRes.items)) {
                    handleContentItems(retryRes);
                  }
                });
              }, 250);
            }).catch(() => { });
          }
          return;
        }

        if (res && Array.isArray(res.items)) {
          handleContentItems(res);
        }
      });
    };

    function handleContentItems(res) {
      if (res.detectedPlatform && res.detectedPlatform !== 'OFF') {
        detectedPlatform = res.detectedPlatform;
      }
      if (res.isDrmProtected) {
        isDrmProtected = true;
      }
      domItems = res.items || [];
      updateDisplayItems();

      // Pre-create and synchronize master backend cheat sheet (e.g. 717 items with title)
      if (domItems.length > 0) {
        chrome.runtime.sendMessage({
          type: 'SYNC_CHEATSHEET_ITEMS',
          items: domItems,
          courseTitle: res.pageTitle || document.title,
          origin: currentTabUrl ? new URL(currentTabUrl).origin : ''
        }, () => { });
      }
    }

    // Refresh & Re-scan Button (Explicitly re-scans the page for active video & curriculum)
    if (btnRefreshScan) {
      btnRefreshScan.addEventListener('click', () => {
        itemsCountBadge.textContent = 'Scanning...';
        btnRefreshScan.textContent = '🔄 Scanning...';
        // Dismiss completed download card on refresh so it never stays stuck
        const isStillDownloading = currentItems.some(i => i.status === QueueItemStatus.DOWNLOADING || i.status === QueueItemStatus.VERIFYING);
        if (!isStillDownloading) {
          activeDlCard.style.display = 'none';
        }
        chrome.runtime.sendMessage({ type: 'UNBLOCK_TAB_MEDIA', tabId: currentTabId });
        fetchNetworkMedia();
        queryContentScript(true);
        setTimeout(() => {
          btnRefreshScan.textContent = '🔄 Refresh';
        }, 800);
      });
    }

    // Clear History Button (Wipes all detected media from memory, background, and page)
    if (btnClearHistory) {
      btnClearHistory.addEventListener('click', async () => {
        // 1. Wipe all queue records from IndexedDB
        try {
          await queueManager.clearQueue();
        } catch (e) { }

        // 2. Clear background service worker media and session storage
        chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: currentTabId, origin });
        chrome.runtime.sendMessage({ type: 'CLEAR_ALL_MEDIA' });

        // 3. Clear content script detector state & hide badge
        if (currentTabId) {
          chrome.tabs.sendMessage(currentTabId, { type: 'CLEAR_PAGE_MEDIA' }, () => {
            if (chrome.runtime.lastError) { }
          });
        }

        // 4. Wipe in-memory popup items
        networkStreams = [];
        domItems = [];
        currentItems = [];
        selectedCapturedKeys.clear();
        selectedPlaylistKeys.clear();
        isPlaylistSelectionInitialized = false;
        initializedPlaylistKeys.clear();
        isCapturedSelectionInitialized = false;
        initializedCapturedKeys.clear();
        itemsCountBadge.textContent = '0 found';
        btnDownloadAllText.textContent = 'Bulk Download Selected';
        btnDownloadAll.disabled = true;
        btnDownloadCurrent.disabled = true;
        if (capturedSection) capturedSection.style.display = 'none';
        if (sectionDivider) sectionDivider.style.display = 'none';
        if (playlistSelectBar) playlistSelectBar.style.display = 'none';
        if (capturedVideosContainer) capturedVideosContainer.innerHTML = '';
        renderVideosList([]);
        activeDlCard.style.display = 'none';

        btnClearHistory.textContent = '✔ Cleared';
        setTimeout(() => {
          btnClearHistory.textContent = '🗑️ Clear';
        }, 1200);
      });
    }

    fetchNetworkMedia();
    queryContentScript();
  }

  // Dismiss active download card
  const btnCloseDlCard = document.getElementById('btn-close-dl-card');
  if (btnCloseDlCard) {
    btnCloseDlCard.addEventListener('click', () => {
      activeDlCard.style.display = 'none';
    });
  }

  // Check queue state with background worker to never stay stuck on refresh
  try {
    chrome.runtime.sendMessage({ type: 'GET_STATUS' }, async (statusRes) => {
      const isActuallyRunning = statusRes && statusRes.runningDownloadsCount > 0;
      const existingQueue = await queueManager.getAllItems();
      const activeDownloading = existingQueue.find(i => i.status === QueueItemStatus.DOWNLOADING || i.status === QueueItemStatus.VERIFYING);

      if (activeDownloading && isActuallyRunning) {
        activeDlCard.style.display = 'flex';
        document.getElementById('active-dl-title').textContent = activeDownloading.filename || activeDownloading.title || 'Downloading Video...';
        document.getElementById('active-dl-bar').style.width = `${activeDownloading.progress || 0}%`;
        document.getElementById('active-dl-percent').textContent = `${activeDownloading.progress || 0}%`;
      } else {
        activeDlCard.style.display = 'none';
        if (activeDownloading && !isActuallyRunning) {
          // Reset stale uncommitted state
          await queueManager.updateItem(activeDownloading.id, { status: QueueItemStatus.PAUSED });
        }
      }
    });
  } catch (e) {
    activeDlCard.style.display = 'none';
  }

  // Single source of truth for ready / captured items
  function getReadyCapturedItems() {
    const readyItems = [];
    const seenReadyUrls = new Set();

    currentItems.forEach((it) => {
      if (it.sources && it.sources.length > 0 && it.sources[0]?.url && !it.sources[0].url.startsWith('blob:') && it.sources[0].kind !== 'stream-pending') {
        const urlKey = it.sources[0].url.split('?')[0];
        if (!seenReadyUrls.has(urlKey)) {
          seenReadyUrls.add(urlKey);
          readyItems.push(it);
        }
      }
    });

    networkStreams.forEach(ns => {
      if (ns.url) {
        const urlKey = ns.url.split('?')[0];
        if (!seenReadyUrls.has(urlKey)) {
          seenReadyUrls.add(urlKey);
          const matchedItem = currentItems.find(it => {
            const cleanTitle = (it.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
            const cleanStreamTitle = (ns.title || '').replace(/^\d+[\s.\-–:]+/, '').trim().toLowerCase();
            return cleanStreamTitle && cleanTitle && (cleanStreamTitle === cleanTitle || cleanStreamTitle.includes(cleanTitle) || cleanTitle.includes(cleanStreamTitle));
          });
          readyItems.push({
            order: matchedItem ? matchedItem.order : (readyItems.length + 1),
            title: matchedItem ? matchedItem.title : (ns.title || `Captured Video ${readyItems.length + 1}`),
            pageUrl: ns.pageUrl || currentTabUrl,
            expectedDurationSec: ns.expectedDurationSec || 0,
            sources: [{
              kind: ns.kind || 'file',
              url: ns.url,
              qualityLabel: ns.qualityLabel || 'Stream HD',
              protected: false
            }]
          });
        }
      }
    });

    return readyItems;
  }

  // Fast DOM checkbox synchronizers (0ms instant updates without DOM recreation or scroll loss)
  function syncPlaylistCheckboxesDOM() {
    if (!videosContainer) return;
    const cbs = videosContainer.querySelectorAll('.video-row-cb');
    cbs.forEach(cb => {
      const key = cb.dataset.key;
      if (key) {
        cb.checked = selectedPlaylistKeys.has(key);
      }
    });
  }

  function syncCapturedCheckboxesDOM() {
    if (!capturedVideosContainer) return;
    const cbs = capturedVideosContainer.querySelectorAll('.video-row-cb');
    cbs.forEach(cb => {
      const key = cb.dataset.key;
      if (key) {
        cb.checked = selectedCapturedKeys.has(key);
      }
    });
  }

  // Update selection counter badges and master checkbox states
  function updateSelectionUI() {
    const readyItems = getReadyCapturedItems();
    const selectedCapturedCountNum = readyItems.filter((it, idx) => selectedCapturedKeys.has(getItemKey(it, idx))).length;

    if (cbSelectAllCaptured) {
      cbSelectAllCaptured.checked = selectedCapturedCountNum === readyItems.length && readyItems.length > 0;
      cbSelectAllCaptured.indeterminate = selectedCapturedCountNum > 0 && selectedCapturedCountNum < readyItems.length;
    }
    if (capturedSelectedCount) {
      capturedSelectedCount.textContent = selectedCapturedCountNum;
    }
    if (btnDownloadCaptured) {
      btnDownloadCaptured.textContent = selectedCapturedCountNum > 0 ? `⚡ Download Selected (${selectedCapturedCountNum})` : '⚡ Download Selected (0)';
      btnDownloadCaptured.disabled = selectedCapturedCountNum === 0;
    }

    const totalPlaylistNum = currentItems.length;
    const selectedPlaylistCountNum = currentItems.filter((it, idx) => selectedPlaylistKeys.has(getItemKey(it, idx))).length;

    if (cbSelectAllPlaylist) {
      cbSelectAllPlaylist.checked = selectedPlaylistCountNum === totalPlaylistNum && totalPlaylistNum > 0;
      cbSelectAllPlaylist.indeterminate = selectedPlaylistCountNum > 0 && selectedPlaylistCountNum < totalPlaylistNum;
    }
    if (playlistSelectedCount) {
      playlistSelectedCount.textContent = selectedPlaylistCountNum;
    }
    if (playlistTotalCount) {
      playlistTotalCount.textContent = totalPlaylistNum;
    }
    if (btnDownloadAllText) {
      btnDownloadAllText.textContent = selectedPlaylistCountNum > 0 ? `Bulk Download Selected (${selectedPlaylistCountNum})` : 'Bulk Download Selected (0)';
    }
    if (btnDownloadAll) {
      btnDownloadAll.disabled = selectedPlaylistCountNum === 0;
    }
  }

  // Helper to build a video row element with checkbox
  function createVideoRow(it, idx, isCaptured = false) {
    const row = document.createElement('div');
    row.className = isCaptured ? 'video-item-row captured-item-row' : 'video-item-row';
    const rowId = it.id || (isCaptured ? `cap-${it.order || idx + 1}` : `idx-${it.order || idx + 1}`);
    row.id = `video-row-${rowId}`;

    const key = getItemKey(it, idx);
    const isChecked = isCaptured ? selectedCapturedKeys.has(key) : selectedPlaylistKeys.has(key);

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'video-row-cb';
    cb.dataset.key = key;
    cb.checked = isChecked;
    cb.title = isCaptured ? 'Select ready video' : 'Select playlist video';
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    cb.addEventListener('change', () => {
      if (isCaptured) {
        if (cb.checked) selectedCapturedKeys.add(key);
        else selectedCapturedKeys.delete(key);
      } else {
        if (cb.checked) selectedPlaylistKeys.add(key);
        else selectedPlaylistKeys.delete(key);
      }
      updateSelectionUI();
    });

    const rawTitle = it.title || '';
    const displayTitle = /^\s*0*\d{1,4}[\s.\-–:]+/.test(rawTitle)
      ? rawTitle
      : `${it.order || idx + 1}. ${rawTitle}`;

    const hasPlayableSource = it.sources && it.sources.length > 0 && it.sources[0]?.url;
    const quality = hasPlayableSource ? ((it.sources[0]?.qualityLabel) || 'HD') : 'Auto HD';
    const qualityTooltip = hasPlayableSource ? 'Stream captured and ready for immediate download' : 'Auto-plays and downloads when selected in bulk';
    const duration = it.expectedDurationSec ? formatSec(it.expectedDurationSec) : '';
    const isVerified = it.status === QueueItemStatus.VERIFIED;
    const isDownloading = it.status === QueueItemStatus.DOWNLOADING;

    const infoDiv = document.createElement('div');
    infoDiv.className = 'video-item-info';
    infoDiv.innerHTML = `
      <span class="video-item-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</span>
      <div class="video-item-meta">
        <span class="quality-pill ${hasPlayableSource ? '' : 'quality-pending'}" title="${qualityTooltip}">${quality}</span>
        ${duration ? `<span>⏱ ${duration}</span>` : ''}
        <span id="row-badge-${rowId}">
          ${isVerified ? `<span class="badge-verified">✔ Saved</span>` : ''}
          ${isDownloading ? `<span class="badge-downloading">▶ ${it.progress || 0}%</span>` : ''}
        </span>
      </div>
    `;

    const dlBtn = document.createElement('button');
    dlBtn.className = 'video-dl-btn';
    dlBtn.title = isVerified ? 'Download again' : 'Download this video';
    dlBtn.textContent = isVerified ? '✔' : '⬇';
    dlBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await downloadSingleItem(it);
    });

    row.appendChild(cb);
    row.appendChild(infoDiv);
    row.appendChild(dlBtn);

    row.addEventListener('click', (e) => {
      if (e.target !== cb && e.target !== dlBtn) {
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change'));
      }
    });

    return row;
  }

  // Render list of videos inside popup
  function renderVideosList(items) {
    if (!items || items.length === 0) {
      if (capturedSection) capturedSection.style.display = 'none';
      if (sectionDivider) sectionDivider.style.display = 'none';
      if (playlistSelectBar) playlistSelectBar.style.display = 'none';
      videosContainer.innerHTML = `<div class="empty-state">Play video once or click "Auto-Scroll Playlist" to load all lessons.</div>`;
      filterInput.style.display = 'none';
      updateSelectionUI();
      return;
    }

    // 1. Separate ready items (captured streams / playable)
    const readyItems = getReadyCapturedItems();

    // Auto-select ready items with initialization guard (preserves user deselections)
    if (!isCapturedSelectionInitialized) {
      readyItems.forEach((it, idx) => {
        const key = getItemKey(it, idx);
        selectedCapturedKeys.add(key);
        initializedCapturedKeys.add(key);
      });
      if (readyItems.length > 0) isCapturedSelectionInitialized = true;
    } else {
      readyItems.forEach((it, idx) => {
        const key = getItemKey(it, idx);
        if (!initializedCapturedKeys.has(key)) {
          selectedCapturedKeys.add(key);
          initializedCapturedKeys.add(key);
        }
      });
    }

    // Auto-select playlist items with initialization guard (preserves user deselections)
    if (!isPlaylistSelectionInitialized) {
      items.forEach((it, idx) => {
        const key = getItemKey(it, idx);
        selectedPlaylistKeys.add(key);
        initializedPlaylistKeys.add(key);
      });
      if (items.length > 0) isPlaylistSelectionInitialized = true;
    } else {
      items.forEach((it, idx) => {
        const key = getItemKey(it, idx);
        if (!initializedPlaylistKeys.has(key)) {
          selectedPlaylistKeys.add(key);
          initializedPlaylistKeys.add(key);
        }
      });
    }

    if (readyItems.length > 0 && capturedSection && capturedVideosContainer) {
      capturedSection.style.display = 'block';
      if (capturedCount) capturedCount.textContent = readyItems.length;
      capturedVideosContainer.innerHTML = '';
      const capturedFrag = document.createDocumentFragment();
      readyItems.forEach((it, idx) => {
        capturedFrag.appendChild(createVideoRow(it, idx, true));
      });
      capturedVideosContainer.appendChild(capturedFrag);
    } else if (capturedSection) {
      capturedSection.style.display = 'none';
      if (capturedVideosContainer) capturedVideosContainer.innerHTML = '';
    }

    // 2. Full Course Playlist Section
    if (items.length > 0 && sectionDivider && readyItems.length > 0) {
      sectionDivider.style.display = 'flex';
      if (fullPlaylistCount) fullPlaylistCount.textContent = items.length;
    } else if (sectionDivider) {
      sectionDivider.style.display = 'none';
    }

    if (playlistSelectBar && items.length > 0) {
      playlistSelectBar.style.display = 'flex';
    }

    if (items.length > 5) {
      filterInput.style.display = 'block';
    }

    const query = (filterInput.value || '').toLowerCase().trim();
    const filtered = query ? items.filter(it => (it.title || '').toLowerCase().includes(query)) : items;

    videosContainer.innerHTML = '';
    const playlistFrag = document.createDocumentFragment();
    filtered.forEach((it, idx) => {
      playlistFrag.appendChild(createVideoRow(it, idx, false));
    });
    videosContainer.appendChild(playlistFrag);

    updateSelectionUI();
  }

  // Master Checkbox: Select/Unselect All Captured
  if (cbSelectAllCaptured) {
    cbSelectAllCaptured.addEventListener('change', () => {
      const readyItems = getReadyCapturedItems();
      if (cbSelectAllCaptured.checked) {
        readyItems.forEach((it, idx) => selectedCapturedKeys.add(getItemKey(it, idx)));
      } else {
        selectedCapturedKeys.clear();
      }
      syncCapturedCheckboxesDOM();
      updateSelectionUI();
    });
  }

  // Master Checkbox: Select/Unselect All Playlist
  if (cbSelectAllPlaylist) {
    cbSelectAllPlaylist.addEventListener('change', () => {
      if (cbSelectAllPlaylist.checked) {
        currentItems.forEach((it, idx) => selectedPlaylistKeys.add(getItemKey(it, idx)));
      } else {
        selectedPlaylistKeys.clear();
      }
      syncPlaylistCheckboxesDOM();
      updateSelectionUI();
    });
  }

  // Quick Select Links: All (Respects search filter if active)
  if (btnSelectAllPlaylist) {
    btnSelectAllPlaylist.addEventListener('click', (e) => {
      e.preventDefault();
      const query = (filterInput.value || '').toLowerCase().trim();
      const targetItems = query ? currentItems.filter(it => (it.title || '').toLowerCase().includes(query)) : currentItems;
      targetItems.forEach((it, idx) => selectedPlaylistKeys.add(getItemKey(it, idx)));
      syncPlaylistCheckboxesDOM();
      updateSelectionUI();
    });
  }

  // Quick Select Links: None (Unselects filtered or all)
  if (btnUnselectAllPlaylist) {
    btnUnselectAllPlaylist.addEventListener('click', (e) => {
      e.preventDefault();
      const query = (filterInput.value || '').toLowerCase().trim();
      if (query) {
        const targetItems = currentItems.filter(it => (it.title || '').toLowerCase().includes(query));
        targetItems.forEach((it, idx) => selectedPlaylistKeys.delete(getItemKey(it, idx)));
      } else {
        selectedPlaylistKeys.clear();
      }
      syncPlaylistCheckboxesDOM();
      updateSelectionUI();
    });
  }

  // Handle Download Selected Ready Videos (Top Section)
  if (btnDownloadCaptured) {
    btnDownloadCaptured.addEventListener('click', async () => {
      const readyItems = getReadyCapturedItems();
      const selected = readyItems.filter((it, idx) => selectedCapturedKeys.has(getItemKey(it, idx)));

      if (selected.length === 0) {
        alert('Please select at least one ready video to download.');
        return;
      }

      activeDlCard.style.display = 'flex';
      activeDlCard.style.borderColor = '#2563eb';
      document.getElementById('active-dl-title').textContent = `Downloading ${selected.length} Selected Video${selected.length > 1 ? 's' : ''}...`;
      document.getElementById('active-dl-speed').textContent = 'Starting...';
      document.getElementById('active-dl-bar').style.width = '10%';
      document.getElementById('active-dl-bar').style.background = 'linear-gradient(90deg, #3b82f6, #06b6d4)';
      document.getElementById('active-dl-percent').textContent = '0%';
      document.getElementById('active-dl-bytes').textContent = 'Preparing batch...';

      isAnyDownloadActive = true;
      updateFolderLockUI(true);
      chrome.runtime.sendMessage({ type: 'ENQUEUE_ITEMS', items: selected, autoStart: true });
    });
  }

  filterInput.addEventListener('input', () => {
    renderVideosList(currentItems);
  });

  async function downloadSingleItem(item) {
    if (!item) return;

    let hasSource = item.sources && item.sources.length > 0 && item.sources[0]?.url;

    // If item doesn't have a direct source, but networkStreams captured the stream from this page
    if (!hasSource && networkStreams.length > 0) {
      item.sources = [{
        kind: networkStreams[0].kind,
        url: networkStreams[0].url,
        qualityLabel: networkStreams[0].qualityLabel || 'Stream HD',
        protected: false
      }];
      hasSource = true;
    }

    if (!hasSource) {
      if (currentTabId) {
        // Automatically request content detector to click the lesson row to begin playback
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#2563eb';
        document.getElementById('active-dl-title').textContent = item.title || 'Loading Lecture...';
        document.getElementById('active-dl-speed').textContent = 'Loading...';
        document.getElementById('active-dl-bar').style.width = '15%';
        document.getElementById('active-dl-percent').textContent = 'Loading';
        document.getElementById('active-dl-bytes').textContent = 'Activating lecture video on page...';

        const knownUrls = new Set(networkStreams.map(s => s.url));
        chrome.tabs.sendMessage(currentTabId, {
          type: 'PLAY_LECTURE_ROW',
          order: item.order,
          title: item.title,
          pageUrl: item.pageUrl
        }, (resp) => {
          if (chrome.runtime.lastError || !resp?.success) {
            alert(`Please click or play "${item.title}" on the course page once so its video stream can be loaded.`);
            activeDlCard.style.display = 'none';
          } else {
            // Once activated, poll for stream sniffer and begin download
            let attempts = 0;
            const maxAttempts = 20;
            const checkInterval = setInterval(() => {
              attempts++;
              document.getElementById('active-dl-bytes').textContent = `Activating player (${attempts}/${maxAttempts})...`;
              chrome.runtime.sendMessage({ type: 'GET_TAB_CAPTURED_MEDIA', tabId: currentTabId, origin }, (mediaRes) => {
                if (mediaRes && Array.isArray(mediaRes.media) && mediaRes.media.length > 0) {
                  const newStream = mediaRes.media.find(m => m.url && !knownUrls.has(m.url)) || mediaRes.media[mediaRes.media.length - 1];
                  if (newStream) {
                    clearInterval(checkInterval);
                    networkStreams = mediaRes.media;
                    item.sources = [{
                      kind: newStream.kind,
                      url: newStream.url,
                      qualityLabel: newStream.qualityLabel || 'Stream HD',
                      protected: false
                    }];
                    downloadSingleItem(item);
                    return;
                  }
                }
                if (attempts >= maxAttempts) {
                  clearInterval(checkInterval);
                  alert(`Please click or play "${item.title}" on the course page once so its video stream can be loaded.`);
                  activeDlCard.style.display = 'none';
                }
              });
            }, 400);
          }
        });
        return;
      }

      alert(`Please click or play "${item.title}" on the course page once so its video stream can be loaded.`);
      return;
    }

    const quality = qualitySelect ? qualitySelect.value : 'best';
    const single = [{
      ...item,
      order: item.order || 1,
      qualityLabel: quality
    }];

    activeDlCard.style.display = 'flex';
    activeDlCard.style.borderColor = '#2563eb';
    document.getElementById('active-dl-title').textContent = item.filename || item.title || 'Starting Download...';
    document.getElementById('active-dl-speed').textContent = 'Starting...';
    document.getElementById('active-dl-bar').style.width = '5%';
    document.getElementById('active-dl-bar').style.background = 'linear-gradient(90deg, #3b82f6, #06b6d4)';
    document.getElementById('active-dl-percent').textContent = '0%';
    document.getElementById('active-dl-bytes').textContent = 'Initializing stream...';

    isAnyDownloadActive = true;
    updateFolderLockUI(true);
    chrome.runtime.sendMessage({ type: 'ENQUEUE_ITEMS', items: single, autoStart: true });
  }

  // Bulk Download Selected Playlist Videos (Persistent Background Automation)
  btnDownloadAll.addEventListener('click', async () => {
    if (isBulkBatchRunning) {
      chrome.runtime.sendMessage({ type: 'STOP_BULK_BATCH' });
      isBulkBatchRunning = false;
      const count = selectedPlaylistKeys.size;
      btnDownloadAllText.textContent = count > 0 ? `Bulk Download Selected (${count})` : 'Bulk Download Selected';
      btnDownloadAll.disabled = false;
      if (!isAnyDownloadActive) {
        updateFolderLockUI(false);
      }
      return;
    }

    if (currentItems.length === 0) {
      alert('No playlist items found on this page. Try clicking "Auto-Scroll Playlist" to load them.');
      return;
    }

    const selectedItems = currentItems.filter((item, idx) => selectedPlaylistKeys.has(getItemKey(item, idx)));
    if (selectedItems.length === 0) {
      alert('Please select at least one playlist lesson to download.');
      return;
    }

    const quality = qualitySelect ? qualitySelect.value : 'best';

    isBulkBatchRunning = true;
    updateFolderLockUI(true);
    btnDownloadAllText.textContent = `⏹ Stop Batch (${selectedItems.length} items)`;
    activeDlCard.style.display = 'flex';
    activeDlCard.style.borderColor = '#2563eb';
    document.getElementById('active-dl-title').textContent = selectedItems[0]?.title || 'Starting Bulk Download...';
    document.getElementById('active-dl-speed').textContent = 'Starting...';
    document.getElementById('active-dl-bar').style.width = '10%';
    document.getElementById('active-dl-bar').style.background = 'linear-gradient(90deg, #3b82f6, #06b6d4)';
    document.getElementById('active-dl-percent').textContent = '0%';
    document.getElementById('active-dl-bytes').textContent = `Starting bulk download of ${selectedItems.length} items...`;

    // Hand off execution completely to the persistent background service worker
    chrome.runtime.sendMessage({
      type: 'START_BULK_BATCH',
      tabId: currentTabId,
      origin: origin,
      items: selectedItems,
      quality: quality
    });
  });

  // Download Current Video
  btnDownloadCurrent.addEventListener('click', async () => {
    if (currentItems.length === 0 && networkStreams.length === 0) {
      alert('No video detected on current page. Start playing the video once to allow stream capture.');
      return;
    }

    // Find active video (currently playing or the one with playable sources)
    const activeItem = currentItems.find(it => it.active && it.sources && it.sources.length > 0 && it.sources[0]?.url)
      || currentItems.find(it => it.sources && it.sources.some(s => s.url && !s.url.startsWith('blob:')))
      || currentItems[0];

    if (activeItem) {
      await downloadSingleItem(activeItem);
    } else if (networkStreams.length > 0) {
      await downloadSingleItem({
        order: 1,
        title: networkStreams[0].title || '01 Orientation Recording',
        pageUrl: currentTabUrl,
        sources: [networkStreams[0]]
      });
    }
  });

  // Auto-scroll lazy loaded playlist
  btnAutoScroll.addEventListener('click', () => {
    btnAutoScroll.disabled = true;
    btnAutoScroll.textContent = 'Scrolling page...';

    chrome.tabs.sendMessage(currentTabId, { type: 'START_AUTO_SCROLL' }, (res) => {
      btnAutoScroll.disabled = false;
      btnAutoScroll.textContent = 'Auto-Scroll Playlist (Unroll All)';
      if (res && res.count) {
        itemsCountBadge.textContent = `${res.count} found`;
        btnDownloadAllText.textContent = `Bulk Download Playlist (${res.count})`;
      }
    });
  });

  // Listen for live download progress updates from offscreen worker
  let lastProgressBytes = 0;
  let lastProgressTimestamp = 0;
  let clientCalculatedSpeedMBs = 0;
  let lastValidSpeed = 0;
  let lastSpeedUpdate = 0;

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'BULK_BATCH_PROGRESS') {
      isBulkBatchRunning = true;
      updateFolderLockUI(true);
      const info = msg.info || {};
      const sheet = info.cheatSheet;
      const scanned = info.scanned || info.processed || 0;
      const total = info.total || sheet?.total || 0;
      const saved = sheet?.doneCount ?? (info.saved || 0);
      const skipped = sheet?.skippedCount ?? (info.skippedNonVideo || 0);
      const failed = sheet?.timeoutCount ?? (info.failedCapture || 0);

      btnDownloadAllText.textContent = `⏹ Stop Batch (${scanned}/${total} • ${saved} Done)`;
      if (info.currentTitle) {
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#2563eb';
        document.getElementById('active-dl-title').textContent = info.currentTitle;
        document.getElementById('active-dl-speed').textContent = info.status === 'capturing' ? 'Capturing (8s wait)...' : (info.status === 'skipped_non_video' ? 'Quiz / Text (Skipped)' : 'Queued (Done)');
        const pct = total ? Math.round((scanned / total) * 100) : 0;
        document.getElementById('active-dl-bar').style.width = `${Math.max(5, pct)}%`;
        document.getElementById('active-dl-bar').style.background = 'linear-gradient(90deg, #3b82f6, #06b6d4)';
        document.getElementById('active-dl-percent').textContent = `${pct}%`;
        let batchStatusDetails = `Cheat Sheet: ${scanned} of ${total} • ${saved} done`;
        if (skipped > 0) batchStatusDetails += `, ${skipped} non-video`;
        if (failed > 0) batchStatusDetails += `, ${failed} timeout`;
        batchStatusDetails += ')';
        document.getElementById('active-dl-bytes').textContent = batchStatusDetails;
      }
    } else if (msg.type === 'BULK_BATCH_COMPLETED' || msg.type === 'BULK_BATCH_ERROR') {
      isBulkBatchRunning = false;
      const count = selectedPlaylistKeys.size;
      btnDownloadAllText.textContent = count > 0 ? `Bulk Download Selected (${count})` : 'Bulk Download Selected';
      btnDownloadAll.disabled = false;
      chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (lockRes) => {
        if (lockRes && lockRes.isLocked) {
          isAnyDownloadActive = true;
          updateFolderLockUI(true);
        } else {
          isAnyDownloadActive = false;
          updateFolderLockUI(false);
        }
      });
    } else if (msg.type === 'ITEM_PROGRESS_UPDATE') {
      if (msg.status === 'DOWNLOADING') {
        isAnyDownloadActive = true;
        updateFolderLockUI(true);
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#2563eb';
        document.getElementById('active-dl-title').textContent = msg.filename || `Downloading Video...`;

        // Accurate live speed calculation (dual-layer: backend rolling throughput + client delta)
        const now = Date.now();
        if (msg.bytesDownloaded && lastProgressTimestamp > 0 && now > lastProgressTimestamp) {
          const dt = (now - lastProgressTimestamp) / 1000;
          if (dt >= 0.2) {
            const deltaBytes = msg.bytesDownloaded - lastProgressBytes;
            if (deltaBytes > 0) {
              const instantMBs = (deltaBytes / (1024 * 1024)) / dt;
              clientCalculatedSpeedMBs = clientCalculatedSpeedMBs > 0
                ? (0.6 * clientCalculatedSpeedMBs + 0.4 * instantMBs)
                : instantMBs;
            }
            lastProgressBytes = msg.bytesDownloaded;
            lastProgressTimestamp = now;
          }
        } else if (msg.bytesDownloaded) {
          lastProgressBytes = msg.bytesDownloaded;
          lastProgressTimestamp = now;
        }

        const backendSpeed = parseFloat(msg.speedMBs) || 0;
        const candidateSpeed = backendSpeed > 0 ? backendSpeed : clientCalculatedSpeedMBs;
        if (candidateSpeed > 0) {
          lastValidSpeed = candidateSpeed;
          lastSpeedUpdate = now;
        }

        const effectiveSpeed = candidateSpeed > 0
          ? candidateSpeed
          : (now - lastSpeedUpdate < 3000 ? lastValidSpeed : 0);

        const speedText = effectiveSpeed > 0
          ? `${effectiveSpeed.toFixed(2)} MB/s`
          : (msg.percent >= 99 ? 'Finalizing...' : 'Calculating...');

        document.getElementById('active-dl-speed').textContent = speedText;
        document.getElementById('active-dl-bar').style.width = `${msg.percent || 0}%`;
        document.getElementById('active-dl-bar').style.background = 'linear-gradient(90deg, #3b82f6, #06b6d4)';
        document.getElementById('active-dl-percent').textContent = `${msg.percent || 0}%`;
        if (msg.bytesDownloaded) {
          const mb = (msg.bytesDownloaded / (1024 * 1024)).toFixed(1);
          const totalMb = msg.totalBytes ? (msg.totalBytes / (1024 * 1024)).toFixed(1) : '?';
          document.getElementById('active-dl-bytes').textContent = `${mb} MB / ${totalMb} MB`;
        }

        // Live progress update on matching video row for multiple video downloads
        const matchedDl = currentItems.find(it => it.id === msg.itemId || it.filename === msg.filename);
        if (matchedDl) {
          matchedDl.status = QueueItemStatus.DOWNLOADING;
          matchedDl.progress = msg.percent;
          const rId = matchedDl.id || `idx-${matchedDl.order}`;
          const badgeEl = document.getElementById(`row-badge-${rId}`);
          if (badgeEl) {
            badgeEl.innerHTML = `<span class="badge-downloading">▶ ${msg.percent || 0}%</span>`;
          }
        }
      } else if (msg.status === 'VERIFYING') {
        isAnyDownloadActive = true;
        updateFolderLockUI(true);
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#eab308';
        document.getElementById('active-dl-title').textContent = `Verifying: ${msg.filename || 'Video'}`;
        document.getElementById('active-dl-speed').textContent = 'Integrity Check';
        document.getElementById('active-dl-bar').style.width = '100%';
        document.getElementById('active-dl-bar').style.background = '#eab308';
        document.getElementById('active-dl-percent').textContent = '100%';
        document.getElementById('active-dl-bytes').textContent = 'Checking container & checksum...';
      } else if (msg.status === 'VERIFIED') {
        lastProgressBytes = 0;
        lastProgressTimestamp = 0;
        clientCalculatedSpeedMBs = 0;
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#10b981';
        document.getElementById('active-dl-title').textContent = `✔ Saved: ${msg.filename || 'Video'}`;
        document.getElementById('active-dl-speed').textContent = 'Done';
        document.getElementById('active-dl-bar').style.width = '100%';
        document.getElementById('active-dl-bar').style.background = '#10b981';
        document.getElementById('active-dl-percent').textContent = '100% Verified';
        const folder = msg.diskPath ? msg.diskPath : (msg.destinationFolder || 'D:\\COURSES');
        document.getElementById('active-dl-bytes').innerHTML = `
          <span>📁 Saved to <strong>${escapeHtml(folder)}</strong></span>
          ${msg.downloadId ? `<button id="btn-show-in-folder-live" style="margin-left:8px;padding:3px 10px;font-size:11px;font-weight:600;background:#059669;color:#fff;border:none;border-radius:4px;cursor:pointer;">Show in folder</button>` : ''}
        `;
        const btnShowLive = document.getElementById('btn-show-in-folder-live');
        if (btnShowLive && msg.downloadId) {
          btnShowLive.addEventListener('click', (e) => {
            e.stopPropagation();
            if (chrome.downloads && chrome.downloads.show) {
              chrome.downloads.show(msg.downloadId);
            }
          });
        }

        chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (lockRes) => {
          if (lockRes && lockRes.isLocked) {
            isAnyDownloadActive = !lockRes.isBulkBatchActive;
            isBulkBatchRunning = !!lockRes.isBulkBatchActive;
            updateFolderLockUI(true);
          } else {
            isAnyDownloadActive = false;
            if (!isBulkBatchRunning) {
              updateFolderLockUI(false);
            }
          }
        });

        // Update item in currentItems
        const matched = currentItems.find(it => it.id === msg.itemId || it.filename === msg.filename);
        if (matched) {
          matched.status = QueueItemStatus.VERIFIED;
          matched.destinationFolder = folder;
          matched.downloadId = msg.downloadId;
          renderVideosList(currentItems);
        }
      } else if (msg.status === 'FAILED' || msg.status === 'NEEDS_ATTENTION') {
        chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (lockRes) => {
          if (lockRes && lockRes.isLocked) {
            isAnyDownloadActive = !lockRes.isBulkBatchActive;
            isBulkBatchRunning = !!lockRes.isBulkBatchActive;
            updateFolderLockUI(true);
          } else {
            isAnyDownloadActive = false;
            if (!isBulkBatchRunning) {
              updateFolderLockUI(false);
            }
          }
        });

        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#ef4444';
        document.getElementById('active-dl-title').textContent = `⚠ ${msg.status === 'FAILED' ? 'Failed' : 'Needs Attention'}: ${msg.filename || 'Video'}`;
        document.getElementById('active-dl-speed').textContent = 'Error';
        document.getElementById('active-dl-bar').style.width = '100%';
        document.getElementById('active-dl-bar').style.background = '#ef4444';
        document.getElementById('active-dl-percent').textContent = 'Check Logs';
        document.getElementById('active-dl-bytes').textContent = msg.reason || 'Stream could not be saved';
      } else if (msg.status === 'PAUSED') {
        activeDlCard.style.display = 'flex';
        activeDlCard.style.borderColor = '#f59e0b';
        document.getElementById('active-dl-speed').textContent = 'Paused';
        document.getElementById('active-dl-bytes').textContent = msg.reason || 'Paused';
      }
    }
  });

  // Query background bulk batch state to sync button on popup open
  chrome.runtime.sendMessage({ type: 'GET_BULK_BATCH_STATUS' }, (res) => {
    if (res && res.isBulkBatchActive) {
      isBulkBatchRunning = true;
      updateFolderLockUI(true);
      const info = res.info || {};
      const sheet = res.cheatSheet;
      const scanned = info.scanned || info.processed || 0;
      const total = info.total || sheet?.total || 0;
      const saved = sheet?.doneCount ?? (info.saved || 0);
      btnDownloadAllText.textContent = `⏹ Stop Batch (${scanned}/${total} • ${saved} Done)`;
    }
  });

  // Open Options
  btnOpenOptions.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  function formatSec(sec) {
    if (!sec || isNaN(sec)) return '';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
});

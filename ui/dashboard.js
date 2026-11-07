/**
 * CourseVault Bulk Downloader - Dashboard Queue Manager Script
 */

import { QueueManager, QueueItemStatus } from '../core/queue.js';
import { generateCSVReport, generateJSONReport, downloadReportFile } from '../core/report.js';
import { pickTargetDirectory, getDirectoryHandle, verifyDownloadedFile, getTargetFolderName, getCustomTargetFolder, setCustomTargetFolder } from '../core/storage.js';
import { FolderVerifier } from '../core/folder-verifier.js';

const queueManager = new QueueManager();
let allItems = [];
let activeFilter = 'all';
let searchQuery = '';
let selectedItemIds = new Set();
let lastClickedIndex = -1;
let lastAuditReport = null;

// Throughput chart state
const throughputHistory = new Array(40).fill(0);
let currentSpeedMBs = 0;

document.addEventListener('DOMContentLoaded', async () => {
  await queueManager.init();
  setupUI();
  setupEventListeners();
  setupNetworkMonitoring();
  await refreshDirectoryState();
  await refreshQueue();
  startThroughputAnimation();

  // Re-sync whenever dashboard tab comes into focus
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshQueue();
    }
  });

  // Watchdog poller: refreshes every 2 seconds while items are downloading or verifying
  setInterval(() => {
    const hasActive = allItems.some(i => i.status === QueueItemStatus.DOWNLOADING || i.status === QueueItemStatus.VERIFYING);
    if (hasActive) {
      refreshQueue();
    }
  }, 2000);
});

/**
 * Initializes UI element bindings
 */
function setupUI() {
  // Listen for progress updates from offscreen worker & direct disk commit requests
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'COMMIT_FILE_FROM_BLOB_URL') {
      (async () => {
        try {
          const handle = await getDirectoryHandle('default');
          if (!handle) {
            sendResponse({ success: false, error: 'No directory handle found in dashboard' });
            return;
          }
          // Verify or request readwrite permission in this active UI tab
          if (handle.queryPermission) {
            try {
              const status = await handle.queryPermission({ mode: 'readwrite' });
              if (status !== 'granted' && handle.requestPermission) {
                await handle.requestPermission({ mode: 'readwrite' });
              }
            } catch (e) {}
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
          console.log(`[Dashboard] Direct disk commit successful for ${message.filename} in folder ${handle.name}`);
          sendResponse({ success: true, folderName: handle.name });
        } catch (err) {
          console.warn('[Dashboard] Direct disk commit error:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true; // asynchronous response
    } else if (message.type === 'ITEM_PROGRESS_UPDATE') {
      onItemProgressUpdate(message);
      updateDashboardFolderLock();
    } else if (message.type === 'NETWORK_STATUS') {
      updateNetworkBadge(message.isOnline);
    } else if (message.type === 'REVERIFY_PROGRESS') {
      updateReverifyProgress(message.scanned, message.total, message.currentName);
    } else if (message.type === 'QUEUE_UPDATED' || message.type === 'ITEMS_ADDED' || message.type === 'BULK_BATCH_PROGRESS' || message.type === 'BULK_BATCH_COMPLETED') {
      refreshQueue();
      updateDashboardFolderLock();
    }
  });

  updateDashboardFolderLock();
}

function updateDashboardFolderLock() {
  const btnSelect = document.getElementById('btn-select-folder');
  const btnCustom = document.getElementById('btn-custom-folder');
  chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (res) => {
    const isLocked = res && res.isLocked;
    if (btnSelect) {
      btnSelect.disabled = false;
      btnSelect.style.cursor = 'pointer';
      btnSelect.style.opacity = '1';
      btnSelect.title = isLocked ? 'Browse folder on disk (Downloads active - applies to upcoming items)' : 'Browse and pick folder on disk';
      btnSelect.innerHTML = '📁 Browse';
    }
    if (btnCustom) {
      btnCustom.disabled = false;
      btnCustom.style.cursor = 'pointer';
      btnCustom.style.opacity = '1';
      btnCustom.title = isLocked ? 'Set custom destination path (Downloads active - applies to upcoming items)' : 'Set custom destination path';
      btnCustom.innerHTML = '✏️ Custom Path';
    }
  });
}

/**
 * Monitors online and offline connectivity
 */
function setupNetworkMonitoring() {
  updateNetworkBadge(navigator.onLine);
  window.addEventListener('online', () => updateNetworkBadge(true));
  window.addEventListener('offline', () => updateNetworkBadge(false));
}

function updateNetworkBadge(isOnline) {
  const dot = document.querySelector('#network-status-badge .status-dot');
  const text = document.getElementById('network-status-text');
  if (!dot || !text) return;

  if (isOnline) {
    dot.className = 'status-dot online';
    text.textContent = 'Online';
    text.style.color = '#34d399';
  } else {
    dot.className = 'status-dot offline';
    text.textContent = 'Offline (Paused)';
    text.style.color = '#f87171';
  }
}

/**
 * Sets up button and control event listeners
 */
function setupEventListeners() {
  const btnSelect = document.getElementById('btn-select-folder');
  if (btnSelect) btnSelect.addEventListener('click', handleSelectFolder);
  const btnCustom = document.getElementById('btn-custom-folder');
  if (btnCustom) btnCustom.addEventListener('click', handleCustomFolderPrompt);
  const targetFolderEl = document.getElementById('target-folder-name');
  if (targetFolderEl) targetFolderEl.addEventListener('click', handleCustomFolderPrompt);
  document.getElementById('btn-start-all').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'START_QUEUE' });
  });
  document.getElementById('btn-pause-all').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'PAUSE_QUEUE' });
  });
  document.getElementById('btn-retry-failed').addEventListener('click', handleRetryFailed);
  document.getElementById('btn-quick-retry-failed').addEventListener('click', handleRetryFailed);
  document.getElementById('btn-clear-queue').addEventListener('click', handleClearQueue);
  document.getElementById('btn-export-csv').addEventListener('click', handleExportCSV);
  document.getElementById('btn-export-json').addEventListener('click', handleExportJSON);
  document.getElementById('btn-options').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  // Filter tabs
  const filterTabs = document.querySelectorAll('.filter-tab');
  filterTabs.forEach(tab => {
    tab.addEventListener('click', () => {
      filterTabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      activeFilter = tab.getAttribute('data-filter');
      renderTable();
    });
  });

  // Search input
  const searchInput = document.getElementById('search-input');
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value.toLowerCase().trim();
    renderTable();
  });

  // Selection tools
  document.getElementById('btn-select-all').addEventListener('click', () => {
    allItems.forEach(it => selectedItemIds.add(it.id));
    renderTable();
  });

  document.getElementById('btn-select-none').addEventListener('click', () => {
    selectedItemIds.clear();
    renderTable();
  });

  document.getElementById('btn-select-range-prompt').addEventListener('click', handleSelectRange);

  // Re-verify modal controls
  document.getElementById('btn-reverify-folder').addEventListener('click', handleReverifyFolder);
  document.getElementById('btn-close-reverify-modal').addEventListener('click', closeReverifyModal);
  document.getElementById('btn-close-audit').addEventListener('click', closeReverifyModal);
  document.getElementById('btn-auto-repair').addEventListener('click', handleAutoRepair);

  const btnSyncTab = document.getElementById('btn-sync-active-tab');
  if (btnSyncTab) {
    btnSyncTab.addEventListener('click', handleSyncFromActiveTab);
  }

  // Import Modal
  const importModal = document.getElementById('import-modal');
  document.getElementById('btn-import-urls').addEventListener('click', () => {
    importModal.style.display = 'flex';
  });
  document.getElementById('btn-close-modal').addEventListener('click', () => {
    importModal.style.display = 'none';
  });
  document.getElementById('btn-cancel-import').addEventListener('click', () => {
    importModal.style.display = 'none';
  });
  document.getElementById('btn-confirm-import').addEventListener('click', handleConfirmImport);
}

/**
 * Syncs detected playlist/lectures directly from the open course tab into Dashboard
 */
async function handleSyncFromActiveTab() {
  const syncBtn = document.getElementById('btn-sync-active-tab');
  if (syncBtn) syncBtn.textContent = '🔄 Scanning tab...';

  try {
    const tabs = await chrome.tabs.query({});
    const courseTab = tabs.find(t => t.url && !t.url.startsWith('chrome://') && !t.url.includes(chrome.runtime.id));

    if (!courseTab) {
      alert('No active course tab found. Please make sure your course page is open in Chrome.');
      if (syncBtn) syncBtn.textContent = '⚡ Sync from Course Tab';
      return;
    }

    chrome.tabs.sendMessage(courseTab.id, { type: 'GET_DETECTED_ITEMS', forceRefresh: true }, async (res) => {
      if (chrome.runtime.lastError || !res || !Array.isArray(res.items) || res.items.length === 0) {
        alert('Could not find course lectures in the open tab. Make sure the lecture video page is loaded.');
      } else {
        const items = res.items;
        await queueManager.addItems(items);
        await refreshQueue();
        alert(`Successfully synced ${items.length} lectures from "${res.pageTitle || courseTab.title || 'Course'}"!`);
      }
      if (syncBtn) syncBtn.textContent = '⚡ Sync from Course Tab';
    });
  } catch (err) {
    alert(`Error syncing from tab: ${err.message}`);
    if (syncBtn) syncBtn.textContent = '⚡ Sync from Course Tab';
  }
}

/**
 * Checks and updates directory selection label
 */
async function refreshDirectoryState() {
  const folderNameEl = document.getElementById('target-folder-name');
  if (!folderNameEl) return;
  try {
    const handle = await getDirectoryHandle('default');
    if (handle && handle.name) {
      folderNameEl.textContent = `📁 [Direct Disk] D:\\${handle.name}`;
      folderNameEl.style.color = '#34d399';
      folderNameEl.title = `Direct disk streaming enabled to selected folder: D:\\${handle.name}`;
      return;
    }
  } catch (err) {}

  try {
    const customPath = await getCustomTargetFolder();
    if (customPath) {
      const cleanPath = customPath.replace(/^[\\\/]+|[\\\/]+$/g, '');
      const display = /^[a-zA-Z]:/.test(cleanPath) ? cleanPath : `D:\\${cleanPath}`;
      folderNameEl.textContent = `📁 ${display}`;
      folderNameEl.style.color = '#34d399';
      folderNameEl.title = `Target destination path: ${display}`;
      return;
    }
  } catch (err) {}

  try {
    const savedName = await getTargetFolderName();
    const folderName = (savedName && savedName !== 'CourseVault' && savedName !== 'trms') ? savedName : 'COURSES';
    folderNameEl.textContent = `📁 D:\\${folderName}`;
    folderNameEl.style.color = '#34d399';
    folderNameEl.title = `Direct download destination: D:\\${folderName}`;
  } catch (err) {
    folderNameEl.textContent = '📁 D:\\COURSES';
    folderNameEl.style.color = '#34d399';
  }
}

/**
 * Handles picking target directory via File System Access API
 */
async function handleSelectFolder() {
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
  } catch (e) {}

  try {
    const handle = await pickTargetDirectory(true);
    if (handle) {
      await refreshDirectoryState();
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      const fallback = prompt(`Directory selection error: ${err.message}\n\nEnter custom folder or drive path directly (e.g., D:\\COURSES):`, 'D:\\COURSES');
      if (fallback !== null && fallback.trim() !== '') {
        await setCustomTargetFolder(fallback.trim());
        await refreshDirectoryState();
      }
    }
  }
}

/**
 * Handles entering custom directory string
 */
async function handleCustomFolderPrompt() {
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
  } catch (e) {}

  const current = await getCustomTargetFolder();
  const input = prompt(
    'Enter custom destination folder or drive path (e.g., D:\\COURSES or D:\\MyVideos):',
    current || 'D:\\COURSES'
  );
  if (input !== null && input.trim() !== '') {
    await setCustomTargetFolder(input.trim());
    await refreshDirectoryState();
  }
}

/**
 * Loads and renders all queue items
 */
async function refreshQueue() {
  try {
    allItems = await queueManager.getAllItems();
  } catch (e) {
    allItems = [];
  }

  if (allItems.length === 0) {
    try {
      chrome.runtime.sendMessage({ type: 'GET_QUEUE_STATE' }, (res) => {
        if (res && Array.isArray(res.items) && res.items.length > 0) {
          allItems = res.items;
          updateStats();
          renderTable();
        }
      });
    } catch (e) {}
  }

  updateStats();
  renderTable();
}

/**
 * Updates summary metric counters
 */
function updateStats() {
  const total = allItems.length;
  let verified = 0;
  let downloading = 0;
  let failed = 0;
  let protectedCount = 0;

  for (const item of allItems) {
    if (item.status === QueueItemStatus.VERIFIED) verified++;
    else if (item.status === QueueItemStatus.DOWNLOADING || item.status === QueueItemStatus.VERIFYING) downloading++;
    else if (item.status === QueueItemStatus.FAILED || item.status === QueueItemStatus.NEEDS_ATTENTION) failed++;
    else if (item.status === QueueItemStatus.PROTECTED_SKIPPED || item.protected) protectedCount++;
  }

  document.getElementById('stat-total').textContent = total;
  document.getElementById('stat-verified').textContent = verified;
  document.getElementById('stat-downloading').textContent = downloading;
  document.getElementById('stat-failed').textContent = failed;
  document.getElementById('stat-protected').textContent = protectedCount;

  const pct = total > 0 ? Math.round((verified / total) * 100) : 0;
  document.getElementById('stat-verified-pct').textContent = `${pct}% complete`;

  // Update tab counts
  document.getElementById('count-filter-all').textContent = total;
  document.getElementById('count-filter-dl').textContent = downloading;
  document.getElementById('count-filter-ver').textContent = verified;
  document.getElementById('count-filter-fail').textContent = failed;
  document.getElementById('count-filter-prot').textContent = protectedCount;
}

/**
 * Renders the queue items table
 */
function renderTable() {
  const tbody = document.getElementById('queue-tbody');
  tbody.innerHTML = '';

  const filtered = allItems.filter(item => {
    if (activeFilter !== 'all') {
      if (activeFilter === 'FAILED' && (item.status !== 'FAILED' && item.status !== 'NEEDS_ATTENTION')) return false;
      if (activeFilter !== 'FAILED' && item.status !== activeFilter) return false;
    }
    if (searchQuery) {
      return item.title.toLowerCase().includes(searchQuery);
    }
    return true;
  });

  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="8" class="empty-state">No matching items found.</td>`;
    tbody.appendChild(tr);
    return;
  }

  filtered.forEach((item, index) => {
    const tr = document.createElement('tr');
    tr.id = `row-${item.id}`;
    tr.draggable = true;
    if (selectedItemIds.has(item.id)) tr.classList.add('selected');

    // Drag and drop reordering
    tr.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', item.id);
    });

    tr.addEventListener('dragover', (e) => {
      e.preventDefault();
      tr.style.borderTop = '2px solid #3b82f6';
    });

    tr.addEventListener('dragleave', () => {
      tr.style.borderTop = '';
    });

    tr.addEventListener('drop', async (e) => {
      e.preventDefault();
      tr.style.borderTop = '';
      const draggedId = e.dataTransfer.getData('text/plain');
      if (draggedId && draggedId !== item.id) {
        await handleRowReorder(draggedId, item.id);
      }
    });

    // Checkbox & Shift-click selection
    const isChecked = selectedItemIds.has(item.id);
    const expDur = item.expectedDurationSec ? formatDuration(item.expectedDurationSec) : '--:--';
    const actDur = item.actualDurationSec ? formatDuration(item.actualDurationSec) : '--:--';

    tr.innerHTML = `
      <td><input type="checkbox" class="row-check" data-id="${item.id}" ${isChecked ? 'checked' : ''}></td>
      <td><strong>${item.order}</strong></td>
      <td title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</td>
      <td><span class="badge-quality">${item.qualityLabel || 'Source'}</span></td>
      <td>
        <div class="progress-wrapper">
          <div class="progress-track">
            <div id="pfill-${item.id}" class="progress-fill ${item.status === 'VERIFIED' ? 'success' : ''}" style="width: ${item.progress || (item.status === 'VERIFIED' ? 100 : 0)}%"></div>
          </div>
          <div class="progress-meta">
            <span id="ptext-${item.id}">${item.progress || 0}%</span>
            <span id="psize-${item.id}">${item.bytesDownloaded ? formatBytes(item.bytesDownloaded) : ''}</span>
          </div>
        </div>
      </td>
      <td>${expDur} / ${actDur}</td>
      <td><span id="status-${item.id}" class="status-badge badge-${item.status}">${formatStatusLabel(item.status)}</span></td>
      <td>
        <button class="btn btn-xs btn-outline btn-item-retry" data-id="${item.id}" title="Retry">↺</button>
        ${item.status === 'VERIFIED' && item.downloadId ? `<button class="btn btn-xs btn-outline btn-item-show" data-dlid="${item.downloadId}" title="Show in folder" style="color:#10b981;border-color:#10b981;margin-left:4px;">📂</button>` : ''}
      </td>
    `;

    // Row selection click handler
    const checkbox = tr.querySelector('.row-check');
    checkbox.addEventListener('click', (e) => {
      if (e.shiftKey && lastClickedIndex !== -1) {
        const start = Math.min(lastClickedIndex, index);
        const end = Math.max(lastClickedIndex, index);
        for (let i = start; i <= end; i++) {
          selectedItemIds.add(filtered[i].id);
        }
      } else {
        if (checkbox.checked) selectedItemIds.add(item.id);
        else selectedItemIds.delete(item.id);
      }
      lastClickedIndex = index;
      renderTable();
    });

    // Single item retry
    tr.querySelector('.btn-item-retry').addEventListener('click', async () => {
      await queueManager.updateItem(item.id, { status: QueueItemStatus.QUEUED, attempts: 0 });
      chrome.runtime.sendMessage({ type: 'START_QUEUE' });
      await refreshQueue();
    });

    const showBtn = tr.querySelector('.btn-item-show');
    if (showBtn) {
      showBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const dlid = parseInt(showBtn.getAttribute('data-dlid'), 10);
        if (dlid && chrome.downloads && chrome.downloads.show) {
          chrome.downloads.show(dlid);
        }
      });
    }

    tbody.appendChild(tr);
  });
}

/**
 * Live updates for progress message without re-rendering entire table
 */
function onItemProgressUpdate(msg) {
  const { itemId, status, percent, bytesDownloaded, speedMBs, actualDurationSec } = msg;

  if (speedMBs) {
    currentSpeedMBs = parseFloat(speedMBs) || 0;
    document.getElementById('stat-speed').textContent = `${currentSpeedMBs.toFixed(2)} MB/s`;
  }

  const pfill = document.getElementById(`pfill-${itemId}`);
  if (pfill && percent !== undefined) {
    pfill.style.width = `${percent}%`;
    if (status === 'VERIFIED') pfill.classList.add('success');
  }

  const ptext = document.getElementById(`ptext-${itemId}`);
  if (ptext && percent !== undefined) {
    ptext.textContent = `${percent}%`;
  }

  const psize = document.getElementById(`psize-${itemId}`);
  if (psize && bytesDownloaded) {
    psize.textContent = formatBytes(bytesDownloaded);
  }

  const statusEl = document.getElementById(`status-${itemId}`);
  if (statusEl && status) {
    statusEl.className = `status-badge badge-${status}`;
    statusEl.textContent = formatStatusLabel(status);
  }

  // Update item in local allItems array
  const it = allItems.find(i => i.id === itemId);
  if (it) {
    if (status) it.status = status;
    if (percent !== undefined) it.progress = percent;
    if (actualDurationSec) it.actualDurationSec = actualDurationSec;
  }

  updateStats();
}

/**
 * Handles drag-and-drop row re-ordering
 */
async function handleRowReorder(draggedId, targetId) {
  const draggedIdx = allItems.findIndex(i => i.id === draggedId);
  const targetIdx = allItems.findIndex(i => i.id === targetId);
  if (draggedIdx === -1 || targetIdx === -1) return;

  const item = allItems.splice(draggedIdx, 1)[0];
  allItems.splice(targetIdx, 0, item);

  const orderedIds = allItems.map(it => it.id);
  await queueManager.reorderItems(orderedIds);
  await refreshQueue();
}

/**
 * Handles Select Range helper (e.g. 101 to 250)
 */
function handleSelectRange() {
  const input = prompt('Enter range to select (e.g. "1-100" or "101-250"):');
  if (!input) return;
  const match = /^(\d+)\s*[-:]\s*(\d+)$/.exec(input.trim());
  if (!match) {
    alert('Invalid format. Please enter e.g. 1-100');
    return;
  }
  const start = parseInt(match[1], 10);
  const end = parseInt(match[2], 10);
  allItems.forEach(it => {
    if (it.order >= start && it.order <= end) {
      selectedItemIds.add(it.id);
    }
  });
  renderTable();
}

/**
 * Handles importing URLs or CSV
 */
async function handleConfirmImport() {
  const textarea = document.getElementById('import-textarea');
  const text = textarea.value.trim();
  if (!text) return;

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const itemsToAdd = [];

  lines.forEach((line) => {
    let title = '';
    let url = '';

    if (line.includes('|')) {
      const parts = line.split('|');
      title = parts[0].trim();
      url = parts[1].trim();
    } else if (line.includes(',')) {
      const parts = line.split(',');
      title = parts[0].trim();
      url = parts[1].trim();
    } else {
      url = line;
      title = `Lesson ${allItems.length + itemsToAdd.length + 1}`;
    }

    if (url) {
      itemsToAdd.push({
        title,
        pageUrl: url,
        sources: [{
          kind: url.includes('.m3u8') ? 'hls' : url.includes('.mpd') ? 'dash' : 'file',
          url,
          qualityLabel: 'Original',
          protected: false
        }]
      });
    }
  });

  if (itemsToAdd.length > 0) {
    await queueManager.addItems(itemsToAdd);
    textarea.value = '';
    document.getElementById('import-modal').style.display = 'none';
    await refreshQueue();
  }
}

/**
 * Retry all failed items
 */
async function handleRetryFailed() {
  await queueManager.retryFailed();
  chrome.runtime.sendMessage({ type: 'START_QUEUE' });
  await refreshQueue();
}

/**
 * Clears queue
 */
async function handleClearQueue() {
  if (confirm('Are you sure you want to clear the entire download queue?')) {
    await queueManager.clear();
    selectedItemIds.clear();
    await refreshQueue();
  }
}

/**
 * Export CSV Report
 */
function handleExportCSV() {
  const csv = generateCSVReport(allItems);
  const filename = `CourseVault_Report_${formatDateForFile(new Date())}.csv`;
  downloadReportFile(csv, filename, 'text/csv');
}

/**
 * Export JSON Report
 */
function handleExportJSON() {
  const json = generateJSONReport(allItems);
  const filename = `CourseVault_Report_${formatDateForFile(new Date())}.json`;
  downloadReportFile(json, filename, 'application/json');
}

/**
 * Live throughput SVG/Canvas renderer
 */
function startThroughputAnimation() {
  const canvas = document.getElementById('throughput-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  function render() {
    throughputHistory.push(currentSpeedMBs);
    throughputHistory.shift();

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const maxVal = Math.max(5, ...throughputHistory);
    const step = w / (throughputHistory.length - 1);

    // Draw area gradient
    const gradient = ctx.createLinearGradient(0, 0, 0, h);
    gradient.addColorStop(0, 'rgba(59, 130, 246, 0.4)');
    gradient.addColorStop(1, 'rgba(59, 130, 246, 0.0)');

    ctx.beginPath();
    ctx.moveTo(0, h);
    throughputHistory.forEach((val, i) => {
      const x = i * step;
      const y = h - (val / maxVal) * (h - 10);
      ctx.lineTo(x, y);
    });
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();

    // Draw stroke line
    ctx.beginPath();
    throughputHistory.forEach((val, i) => {
      const x = i * step;
      const y = h - (val / maxVal) * (h - 10);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 2;
    ctx.stroke();

    requestAnimationFrame(render);
  }

  render();
}

// Helpers
function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let b = bytes;
  let u = 0;
  while (b >= 1024 && u < units.length - 1) {
    b /= 1024;
    u++;
  }
  return `${b.toFixed(1)} ${units[u]}`;
}

function formatDuration(sec) {
  if (!sec || isNaN(sec)) return '--:--';
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const remSec = s % 60;
  return `${m}:${String(remSec).padStart(2, '0')}`;
}

function formatStatusLabel(st) {
  switch (st) {
    case 'VERIFIED': return '✓ Verified';
    case 'DOWNLOADING': return '▶ Downloading';
    case 'VERIFYING': return '🔍 Verifying';
    case 'NEEDS_ATTENTION': return '⚠ Attention';
    case 'FAILED': return '✕ Failed';
    case 'PROTECTED_SKIPPED': return '🛡 Protected (Skipped)';
    case 'PAUSED': return '⏸ Paused';
    default: return 'Queued';
  }
}

function formatDateForFile(d) {
  return d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Opens and initiates deep folder re-verification
 */
async function handleReverifyFolder() {
  const modal = document.getElementById('reverify-modal');
  modal.style.display = 'flex';

  document.getElementById('reverify-progress-bar').style.width = '0%';
  document.getElementById('reverify-status-text').textContent = 'Opening folder and inspecting index...';
  document.getElementById('reverify-count-text').textContent = '0 / 0';
  document.getElementById('audit-sound-count').textContent = '0';
  document.getElementById('audit-missing-count').textContent = '0';
  document.getElementById('audit-truncated-count').textContent = '0';
  document.getElementById('audit-duration-count').textContent = '0';
  document.getElementById('audit-part-count').textContent = '0';
  document.getElementById('missing-orders-alert').style.display = 'none';
  document.getElementById('btn-auto-repair').style.display = 'none';
  document.getElementById('audit-tbody').innerHTML = '<tr><td colspan="6" class="empty-state">Inspecting container headers and hashes...</td></tr>';

  try {
    const dirHandle = await getDirectoryHandle('default');
    if (!dirHandle) {
      alert('Please select a destination folder first by clicking "Choose Folder" above.');
      modal.style.display = 'none';
      return;
    }

    const verifier = new FolderVerifier(dirHandle, {
      expectedItems: allItems,
      onProgress: (scanned, total, currentName) => {
        updateReverifyProgress(scanned, total, currentName);
      }
    });

    const report = await verifier.reVerifyDirectory();
    lastAuditReport = report;
    renderAuditReport(report);
  } catch (err) {
    alert(`Re-verification failed: ${err.message}`);
    modal.style.display = 'none';
  }
}

function closeReverifyModal() {
  document.getElementById('reverify-modal').style.display = 'none';
}

function updateReverifyProgress(scanned, total, currentName) {
  const pct = total > 0 ? Math.round((scanned / total) * 100) : 0;
  const bar = document.getElementById('reverify-progress-bar');
  if (bar) bar.style.width = `${pct}%`;

  const statusText = document.getElementById('reverify-status-text');
  if (statusText) statusText.textContent = `Verifying: ${currentName || 'Scanning...'}`;

  const countText = document.getElementById('reverify-count-text');
  if (countText) countText.textContent = `${scanned} / ${total}`;
}

function renderAuditReport(report) {
  document.getElementById('reverify-status-text').textContent = `Audit complete for ${report.directoryName}`;
  document.getElementById('reverify-progress-bar').style.width = '100%';

  document.getElementById('audit-sound-count').textContent = report.soundCount;
  document.getElementById('audit-missing-count').textContent = report.missingCount;
  document.getElementById('audit-truncated-count').textContent = report.truncatedCount;
  document.getElementById('audit-duration-count').textContent = report.durationMismatchCount;
  document.getElementById('audit-part-count').textContent = report.incompletePartCount;

  // Show missing numbers warning if sequence gaps exist
  if (report.missingSequenceOrders.length > 0) {
    const alertBox = document.getElementById('missing-orders-alert');
    alertBox.style.display = 'flex';
    document.getElementById('missing-orders-list').textContent = report.missingSequenceOrders.join(', ');
  }

  // Populate audit results table
  const tbody = document.getElementById('audit-tbody');
  tbody.innerHTML = '';

  if (report.files.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">No video files found in folder.</td></tr>';
  } else {
    report.files.forEach(f => {
      const tr = document.createElement('tr');
      const expDur = f.expectedDurationSec ? formatDuration(f.expectedDurationSec) : '--:--';
      const actDur = f.actualDurationSec ? formatDuration(f.actualDurationSec) : '--:--';
      const isOk = f.auditVerdict === 'VERIFIED_SOUND';

      tr.innerHTML = `
        <td><strong>${f.order || '-'}</strong></td>
        <td title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</td>
        <td>${formatBytes(f.actualSize)}</td>
        <td>${expDur} / ${actDur} ${f.durationDeviation > 0 ? `<small>(${f.durationDeviation}s)</small>` : ''}</td>
        <td><small>${f.resolution || 'Auto'}</small></td>
        <td>
          <span class="status-badge badge-${isOk ? 'VERIFIED' : 'FAILED'}">
            ${isOk ? '✓ Sound' : (f.isTruncated ? '✂ Truncated' : '⚠ Issue')}
          </span>
        </td>
      `;
      tbody.appendChild(tr);
    });
  }

  // Reveal 1-Click Auto-Repair if any broken/missing files found
  if (report.repairCandidates.length > 0) {
    const btnRepair = document.getElementById('btn-auto-repair');
    btnRepair.style.display = 'inline-flex';
    btnRepair.textContent = `⚡ 1-Click Auto-Repair (${report.repairCandidates.length} items)`;
  }
}

/**
 * 1-Click Auto-Repair: enqueues all missing and broken files to queue
 */
async function handleAutoRepair() {
  if (!lastAuditReport || lastAuditReport.repairCandidates.length === 0) return;

  const count = lastAuditReport.repairCandidates.length;
  await queueManager.addItems(lastAuditReport.repairCandidates);

  closeReverifyModal();
  chrome.runtime.sendMessage({ type: 'START_QUEUE' });
  await refreshQueue();
  alert(`Auto-repair initiated! Enqueued ${count} missing/broken lessons for prioritized re-download.`);
}



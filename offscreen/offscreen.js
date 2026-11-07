/**
 * CourseVault Bulk Downloader - Offscreen Stream Processor
 *
 * Runs persistent chunked parallel downloading, HLS/DASH segment retrieval,
 * in-memory/disk streaming, SHA-256 calculation, and per-file verification.
 * Features:
 * - Network resilience & offline auto-pause
 * - Atomic .part file verification & move
 * - Deep folder re-verification engine execution
 */

import { ChunkedDownloader, NetworkDisconnectedError } from '../core/downloader.js';
import { downloadHLSStream, DRMProtectedError } from '../core/hls.js';
import { verifyDownloadedFile, calculateSHA256 } from '../core/verify.js';
import { buildFileName } from '../core/naming.js';
import { getDirectoryHandle, FileSystemWriter, getTargetFolderName } from '../core/storage.js';
import { BandwidthManager } from '../core/bandwidth.js';
import { QueueManager, QueueItemStatus } from '../core/queue.js';
import { NetworkWatcher } from '../core/network-watcher.js';
import { FolderVerifier } from '../core/folder-verifier.js';
import { findAdapter } from '../adapters/index.js';

const activeTasks = new Map(); // itemId -> AbortController
const queueManager = new QueueManager();
let bandwidthManager = null;

// Initialize queue manager
queueManager.init().catch(err => console.error('Failed to init queue in offscreen:', err));

// Network Watcher to cleanly pause transfers if connection drops
const networkWatcher = new NetworkWatcher({
  onOffline: () => {
    console.warn('[Offscreen] Network disconnected. Pausing active transfers.');
    chrome.runtime.sendMessage({ type: 'NETWORK_STATUS', isOnline: false });
  },
  onOnline: () => {
    console.log('[Offscreen] Network restored. Resuming queue.');
    chrome.runtime.sendMessage({ type: 'NETWORK_STATUS', isOnline: true });
    chrome.runtime.sendMessage({ type: 'START_QUEUE' });
  }
});
networkWatcher.start();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return false;

  switch (message.action) {
    case 'PING':
      sendResponse({ status: 'ALIVE', activeCount: activeTasks.size, isOnline: networkWatcher.isOnline });
      break;

    case 'DOWNLOAD_ITEM':
      handleDownloadItem(message.item, message.settings || {})
        .then(result => sendResponse({ success: true, result }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'ABORT_ITEM':
      if (activeTasks.has(message.itemId)) {
        activeTasks.get(message.itemId).abort();
        activeTasks.delete(message.itemId);
        sendResponse({ success: true });
      } else {
        sendResponse({ success: false, error: 'Task not found' });
      }
      break;

    case 'REVERIFY_DIRECTORY':
      handleReverifyDirectory(message.expectedItems || [])
        .then(report => sendResponse({ success: true, report }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'UPDATE_BANDWIDTH_SETTINGS':
      if (bandwidthManager) {
        bandwidthManager.speedCapMBs = message.speedCapMBs || 0;
      }
      sendResponse({ success: true });
      break;
  }
});

/**
 * Handles full folder re-verification
 */
async function handleReverifyDirectory(expectedItems) {
  const dirHandle = await getDirectoryHandle('default');
  if (!dirHandle) {
    throw new Error('No directory selected on disk. Choose a destination folder first.');
  }

  const verifier = new FolderVerifier(dirHandle, {
    expectedItems,
    onProgress: (scanned, total, currentName) => {
      chrome.runtime.sendMessage({
        type: 'REVERIFY_PROGRESS',
        scanned,
        total,
        currentName
      });
    }
  });

  return await verifier.reVerifyDirectory();
}

/**
 * Executes download, verification, and file writing for a single queue item
 */
async function handleDownloadItem(item, settings) {
  const abortCtrl = new AbortController();
  activeTasks.set(item.id, abortCtrl);

  if (!bandwidthManager) {
    bandwidthManager = new BandwidthManager({
      speedCapMBs: settings.speedCapMBs || 0,
      initialConcurrency: settings.concurrency || 4
    });
  }

  const completedChunks = [...(item.completedChunkIndices || [])];

  try {
    let source = item.selectedSource || (item.sources && item.sources[0]);
    if (!source || !source.url || source.kind === 'stream') {
      try {
        const adapter = findAdapter({ url: item.pageUrl || '' });
        if (adapter && typeof adapter.resolveSources === 'function') {
          const resolved = await adapter.resolveSources(item);
          if (resolved && resolved.length > 0) {
            item.sources = resolved;
            source = resolved[0];
          }
        }
      } catch (e) {
        console.warn('Source resolution fallback failed:', e);
      }
    }

    if (!source || !source.url) {
      throw new Error('No valid playable source URL available for item');
    }

    if (source.protected || item.protected) {
      throw new DRMProtectedError('Item is DRM-protected. Export originals from platform dashboard.');
    }

    // Determine target filename early for accurate status & logging
    let determinedExt = 'mp4';
    if (source.url) {
      const cleanUrl = source.url.split('?')[0].split('#')[0].toLowerCase();
      if (cleanUrl.endsWith('.webm')) determinedExt = 'webm';
      else if (cleanUrl.endsWith('.mkv')) determinedExt = 'mkv';
      else if (cleanUrl.endsWith('.mp3')) determinedExt = 'mp3';
      else if (cleanUrl.endsWith('.m4a')) determinedExt = 'm4a';
      else determinedExt = 'mp4';
    }

    const filename = buildFileName({
      order: item.order,
      title: item.title,
      ext: determinedExt,
      padNumbers: !!settings.padNumbers,
      padWidth: settings.padWidth || 0,
      maxPathLength: settings.maxPathLength || 240
    });

    await queueManager.updateItem(item.id, {
      status: QueueItemStatus.DOWNLOADING,
      progress: item.progress || 0,
      filename
    });
    broadcastProgress(item.id, { status: QueueItemStatus.DOWNLOADING, percent: item.progress || 0, filename });

    let dirHandle = null;
    let writer = null;
    try {
      dirHandle = await getDirectoryHandle('default');
    } catch (e) {}

    let fileBytes = null;
    let actualSize = 0;
    let computedChecksum = '';
    let streamDurationSec = 0;
    let usedDownloadsFallback = false;
    let dlResult = null;

    // Branch by source kind
    if (source.kind === 'hls' || source.url.includes('.m3u8')) {
      const qualityPreference = item.qualityLabel || settings.defaultQuality || 'best';
      let prevHlsBytes = 0;
      const hlsResult = await downloadHLSStream({
        playlistUrl: source.url,
        concurrency: settings.hlsConcurrency || 16,
        qualityPreference,
        bandwidthManager,
        signal: abortCtrl.signal,
        onProgress: (p) => {
          const delta = (p.bytes || 0) - prevHlsBytes;
          if (delta > 0 && bandwidthManager) {
            bandwidthManager.recordBytes(delta);
            prevHlsBytes = p.bytes;
          }
          const speed = bandwidthManager ? bandwidthManager.getRollingThroughputMBps() : 0;
          broadcastProgress(item.id, {
            status: QueueItemStatus.DOWNLOADING,
            percent: p.percent,
            bytesDownloaded: p.bytes,
            filename,
            speedMBs: speed.toFixed(2)
          });
        }
      });

      fileBytes = hlsResult.bytes;
      actualSize = fileBytes.byteLength;
      streamDurationSec = hlsResult.totalDurationSec || 0;
      computedChecksum = await calculateSHA256(fileBytes);
      hlsResult.bytes = null; // Free duplicate reference immediately

    } else {
      // Direct File Download
      const downloader = new ChunkedDownloader({
        chunkSize: (settings.chunkSizeMB || 8) * 1024 * 1024,
        concurrency: settings.concurrency || 4,
        maxRetries: settings.maxRetries || 6,
        bandwidthManager
      });

      if (dirHandle) {
        try {
          writer = new FileSystemWriter(dirHandle, filename);
          await writer.open();
        } catch (e) {
          writer = null;
        }
      }

      dlResult = await downloader.downloadFile({
        url: source.url,
        headers: source.headers || {},
        fileWriter: writer,
        completedChunkIndices: completedChunks,
        signal: abortCtrl.signal,
        onUrlExpired: async () => {
          try {
            const adapter = findAdapter({ url: item.pageUrl || '' });
            if (adapter && typeof adapter.resolveSources === 'function') {
              const resolved = await adapter.resolveSources(item);
              if (resolved && resolved[0]?.url) {
                return resolved[0].url;
              }
            }
          } catch (e) {}
          return null;
        },
        onChunkComplete: (chunkIdx) => {
          completedChunks.push(chunkIdx);
          queueManager.updateItem(item.id, { completedChunkIndices: completedChunks });
        },
        onProgress: (bytes, total) => {
          const pct = total > 0 ? Math.round((bytes / total) * 100) : 0;
          broadcastProgress(item.id, {
            status: QueueItemStatus.DOWNLOADING,
            percent: pct,
            bytesDownloaded: bytes,
            totalBytes: total,
            filename,
            speedMBs: bandwidthManager.getRollingThroughputMBps().toFixed(2)
          });
        }
      });

      actualSize = dlResult.totalBytes;
      computedChecksum = dlResult.checksum;

      if (!writer && dlResult.chunks) {
        const total = dlResult.chunks.reduce((sum, c) => sum + c.byteLength, 0);
        fileBytes = new Uint8Array(total);
        let off = 0;
        for (const c of dlResult.chunks) {
          fileBytes.set(c, off);
          off += c.byteLength;
        }
      }
    }

    // MANDATORY PER-FILE DEEP VERIFICATION BEFORE ATOMIC RENAME
    await queueManager.updateItem(item.id, { status: QueueItemStatus.VERIFYING });
    broadcastProgress(item.id, { status: QueueItemStatus.VERIFYING, percent: 100, filename });

    const verification = await verifyDownloadedFile({
      fileBytes,
      actualSize,
      expectedSize: item.sizeBytes || 0,
      expectedDurationSec: item.expectedDurationSec || streamDurationSec || 0,
      ext: filename.split('.').pop(),
      toleranceSec: settings.toleranceSec || 1.0,
      tolerancePct: settings.tolerancePct || 0.005,
      computedChecksum
    });

    if (!verification.verified) {
      const finalStatus = verification.status === 'NEEDS_ATTENTION'
        ? QueueItemStatus.NEEDS_ATTENTION
        : QueueItemStatus.FAILED;

      await queueManager.updateItem(item.id, {
        status: finalStatus,
        reason: verification.reason,
        actualSize,
        actualDurationSec: verification.actualDurationSec,
        checksum: computedChecksum
      });

      broadcastProgress(item.id, {
        status: finalStatus,
        filename,
        reason: verification.reason,
        actualDurationSec: verification.actualDurationSec
      });

      return { verified: false, status: finalStatus, reason: verification.reason };
    }

    // Verification PASSED! Now commit to disk
    let diskCommitted = false;
    let storageMethod = '';

    // Step 1: Direct File System Access API write to user-selected folder/drive (e.g. D:\)
    if (dirHandle) {
      try {
        if (fileBytes) {
          const directWriter = new FileSystemWriter(dirHandle, filename);
          diskCommitted = await directWriter.writeDirect(fileBytes);
          if (diskCommitted) storageMethod = 'direct_fsa';
        } else if (writer) {
          diskCommitted = await writer.finalize();
          if (diskCommitted) storageMethod = 'direct_fsa';
        }
      } catch (writeErr) {
        console.warn('[Offscreen] FileSystemAccess direct write failed, attempting tab-assisted commit:', writeErr);
        diskCommitted = false;
      }
    }

    // Step 2: Tab-Assisted File System Access Commit (Writes to user's selected drive D:\ via active dashboard tab)
    if (!diskCommitted && fileBytes) {
      try {
        const mime = filename.endsWith('.mp4') ? 'video/mp4' : filename.endsWith('.webm') ? 'video/webm' : 'application/octet-stream';
        const blob = new Blob([fileBytes], { type: mime });
        const blobUrl = URL.createObjectURL(blob);

        const tabRes = await new Promise((resolve) => {
          chrome.runtime.sendMessage({
            type: 'REQUEST_TAB_DISK_COMMIT',
            filename,
            blobUrl
          }, (res) => {
            if (chrome.runtime.lastError || !res) {
              resolve({ success: false });
            } else {
              resolve(res);
            }
          });
        });

        try { URL.revokeObjectURL(blobUrl); } catch (e) {}

        if (tabRes && tabRes.success) {
          diskCommitted = true;
          storageMethod = 'tab_fsa';
          console.log(`[Offscreen] Tab-assisted direct disk commit succeeded for: ${filename}`);
        }
      } catch (tabErr) {
        console.warn('[Offscreen] Tab-assisted disk commit attempt failed:', tabErr);
      }
    }

    // Step 3: Chrome Downloads Fallback (When File System Access API is completely unavailable)
    let lastDownloadId = null;
    let downloadResult = null;
    if (!diskCommitted && fileBytes) {
      usedDownloadsFallback = true;
      storageMethod = 'chrome_downloads';
      const mime = filename.endsWith('.mp4') ? 'video/mp4' : filename.endsWith('.webm') ? 'video/webm' : 'application/octet-stream';
      const blob = new Blob([fileBytes], { type: mime });
      const blobUrl = URL.createObjectURL(blob);
      const rawTargetFolder = await getTargetFolderName();
      const targetFolder = (rawTargetFolder || 'COURSES').replace(/^[\\\/]+|[\\\/]+$/g, '').trim();
      const downloadPath = targetFolder ? `${targetFolder}/${filename}` : filename;

      await new Promise((resolve) => {
        chrome.runtime.sendMessage({
          type: 'TRIGGER_CHROME_DOWNLOAD',
          url: blobUrl,
          filename: downloadPath
        }, (res) => {
          downloadResult = res;
          if (res && res.success) {
            diskCommitted = true;
            lastDownloadId = res.downloadId;
          }
          resolve();
        });
      });

      // Always revoke blob URL once written or on failure to prevent memory leaks
      try {
        URL.revokeObjectURL(blobUrl);
      } catch (e) {}

      if (!diskCommitted) {
        const errMsg = (downloadResult && downloadResult.error) ? downloadResult.error : 'Disk commit failure';
        throw new Error(`Failed to commit file to disk: ${errMsg}`);
      }
    }

    const savedFolderName = await getTargetFolderName();
    const destinationFolder = storageMethod === 'direct_fsa'
      ? `📁 [Direct Disk] D:\\${(dirHandle && dirHandle.name) || savedFolderName || 'COURSES'}`
      : storageMethod === 'tab_fsa'
      ? `📁 [Direct Disk] D:\\${savedFolderName || (dirHandle && dirHandle.name) || 'COURSES'}`
      : `📁 [Downloads] ${savedFolderName || 'COURSES'}`;
    const verifiedDiskPath = (downloadResult && downloadResult.filename) ? downloadResult.filename : '';

    // Update Item to VERIFIED
    await queueManager.updateItem(item.id, {
      status: QueueItemStatus.VERIFIED,
      filename,
      actualSize,
      destinationFolder,
      diskPath: verifiedDiskPath,
      downloadId: lastDownloadId,
      actualDurationSec: verification.actualDurationSec,
      checksum: computedChecksum,
      progress: 100
    });

    broadcastProgress(item.id, {
      status: QueueItemStatus.VERIFIED,
      filename,
      actualSize,
      destinationFolder,
      diskPath: verifiedDiskPath,
      downloadId: lastDownloadId,
      actualDurationSec: verification.actualDurationSec,
      checksum: computedChecksum
    });

    // Proactive memory cleanup: immediately dereference huge buffers to allow aggressive GC
    fileBytes = null;
    if (dlResult) {
      if (Array.isArray(dlResult.chunks)) {
        dlResult.chunks.length = 0;
        dlResult.chunks = null;
      }
      dlResult = null;
    }
    downloadResult = null;

    return { verified: true, status: QueueItemStatus.VERIFIED, filename, destinationFolder, diskPath: verifiedDiskPath, downloadId: lastDownloadId };

  } catch (err) {
    fileBytes = null;
    if (dlResult) {
      if (Array.isArray(dlResult.chunks)) {
        dlResult.chunks.length = 0;
        dlResult.chunks = null;
      }
      dlResult = null;
    }

    if (err instanceof NetworkDisconnectedError) {
      console.warn(`[Offscreen] Item ${item.order} paused due to network loss. Preserving chunk progress.`);
      await queueManager.updateItem(item.id, {
        status: QueueItemStatus.PAUSED,
        reason: 'Paused: Internet connection lost. Will resume automatically.'
      });
      broadcastProgress(item.id, {
        status: QueueItemStatus.PAUSED,
        reason: 'Network lost. Waiting for connection...'
      });
      return { verified: false, status: QueueItemStatus.PAUSED };
    }

    if (err.isProtected || err instanceof DRMProtectedError) {
      await queueManager.updateItem(item.id, {
        status: QueueItemStatus.PROTECTED_SKIPPED,
        protected: true,
        reason: 'PROTECTED, skipped. Export originals from your platform dashboard or ask support for a bulk export.'
      });
      broadcastProgress(item.id, {
        status: QueueItemStatus.PROTECTED_SKIPPED,
        reason: 'PROTECTED, skipped'
      });
      return { verified: false, status: QueueItemStatus.PROTECTED_SKIPPED };
    }

    const isAborted = abortCtrl.signal.aborted;
    const finalStatus = isAborted ? QueueItemStatus.PAUSED : QueueItemStatus.FAILED;

    await queueManager.updateItem(item.id, {
      status: finalStatus,
      reason: err.message
    });

    broadcastProgress(item.id, {
      status: finalStatus,
      reason: err.message
    });

    throw err;
  } finally {
    activeTasks.delete(item.id);
  }
}

function broadcastProgress(itemId, data) {
  try {
    chrome.runtime.sendMessage({
      type: 'ITEM_PROGRESS_UPDATE',
      itemId,
      ...data
    });
  } catch (e) {}
}

/**
 * CourseVault Bulk Downloader - Storage Module
 *
 * Implements:
 * 1. File System Access API streaming directly to local disk (showDirectoryPicker)
 * 2. DirectoryHandle persistence in IndexedDB
 * 3. Atomic .part file creation and post-verification rename
 * 4. Fallback to chrome.downloads.download with relative paths
 * 5. Generation of manifest.json and index.csv next to downloaded videos
 * 6. Disk space check (navigator.storage.estimate)
 */

const DB_NAME = 'CourseVault_Storage';
const DB_VERSION = 1;
const HANDLE_STORE = 'directory_handles';

/**
 * Opens IndexedDB for DirectoryHandle storage
 * @returns {Promise<IDBDatabase>}
 */
function openHandleDB() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB not supported'));
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(HANDLE_STORE)) {
        db.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Saves a FileSystemDirectoryHandle into IndexedDB and persists folder name
 * @param {string} key
 * @param {FileSystemDirectoryHandle} handle
 */
export async function saveDirectoryHandle(key, handle) {
  const db = await openHandleDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, 'readwrite');
    tx.objectStore(HANDLE_STORE).put(handle, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });

  if (handle && handle.name && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    try {
      await chrome.storage.local.set({
        targetFolderName: handle.name,
        targetStorageMode: 'filesystem'
      });
    } catch (e) {}
  }
  return true;
}

/**
 * Retrieves target folder name across all contexts (IndexedDB + chrome.storage)
 * @returns {Promise<string>}
 */
export async function getTargetFolderName() {
  try {
    const handle = await getDirectoryHandle('default');
    if (handle && handle.name) return handle.name;
  } catch (e) {}

  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      return new Promise((resolve) => {
        chrome.storage.local.get(['targetCustomPath', 'targetFolderName'], (res) => {
          if (res && res.targetCustomPath) {
            let p = res.targetCustomPath.trim().replace(/^[\\\/]+|[\\\/]+$/g, '');
            const parts = p.split(/[\\\/]+/).filter(Boolean);
            if (parts.length > 0 && /^[a-zA-Z]:$/.test(parts[0])) parts.shift();
            resolve(parts.length > 0 ? parts.join('/') : 'COURSES');
          } else {
            resolve(res && res.targetFolderName ? res.targetFolderName : 'COURSES');
          }
        });
      });
    }
  } catch (e) {}

  return 'COURSES';
}

/**
 * Sets a custom target folder name or full path (e.g. "D:\COURSES" or "MyVideos")
 * @param {string} customPath
 * @returns {Promise<string>}
 */
export async function setCustomTargetFolder(customPath) {
  if (!customPath) return 'COURSES';
  const clean = customPath.trim();
  let folderName = clean.replace(/^[\\\/]+|[\\\/]+$/g, '');
  const parts = folderName.split(/[\\\/]+/).filter(Boolean);
  if (parts.length > 0 && /^[a-zA-Z]:$/.test(parts[0])) {
    parts.shift();
  }
  const leafName = parts.length > 0 ? parts.join('/') : 'COURSES';

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    try {
      await chrome.storage.local.set({
        targetFolderName: leafName,
        targetCustomPath: clean,
        targetStorageMode: 'custom_path'
      });
    } catch (e) {}
  }
  return leafName;
}

/**
 * Retrieves the custom path string if set by user (e.g. "D:\COURSES")
 * @returns {Promise<string>}
 */
export async function getCustomTargetFolder() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      return new Promise((resolve) => {
        chrome.storage.local.get(['targetCustomPath', 'targetFolderName'], (res) => {
          if (res && res.targetCustomPath) {
            resolve(res.targetCustomPath);
          } else if (res && res.targetFolderName) {
            resolve(res.targetFolderName);
          } else {
            resolve('D:\\COURSES');
          }
        });
      });
    }
  } catch (e) {}
  return 'D:\\COURSES';
}

/**
 * Retrieves a FileSystemDirectoryHandle from IndexedDB
 * @param {string} key
 * @returns {Promise<FileSystemDirectoryHandle|null>}
 */
export async function getDirectoryHandle(key = 'default') {
  try {
    const db = await openHandleDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readonly');
      const req = tx.objectStore(HANDLE_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch (err) {
    return null;
  }
}

/**
 * Checks whether any downloads or bulk batches are actively running
 * @returns {Promise<boolean>}
 */
export async function isDownloadLocked() {
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
    try {
      const res = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'CHECK_DOWNLOAD_LOCK' }, (response) => {
          if (chrome.runtime.lastError || !response) {
            resolve(null);
          } else {
            resolve(response);
          }
        });
      });
      if (res && res.isLocked) return true;
    } catch (e) {}
  }
  return false;
}

/**
 * Prompts user to pick a target directory on disk (must be called from UI click gesture)
 * @returns {Promise<FileSystemDirectoryHandle>}
 */
export async function pickTargetDirectory(force = false) {
  if (!force) {
    const locked = await isDownloadLocked();
    if (locked) {
      throw new Error('Destination folder cannot be changed while downloads are in progress. Stop active downloads first.');
    }
  }

  if (typeof window === 'undefined' || !window.showDirectoryPicker) {
    throw new Error('File System Access API is not supported in this context');
  }

  const handle = await window.showDirectoryPicker({
    mode: 'readwrite',
    startIn: 'downloads'
  });

  // Explicitly prompt and ensure origin-wide persistent readwrite permissions during user click gesture
  if (handle && handle.requestPermission) {
    try {
      const perm = await handle.requestPermission({ mode: 'readwrite' });
      console.log('[Storage] Direct directory write permission granted:', perm);
    } catch (e) {
      console.warn('[Storage] Permission request notice:', e);
    }
  }

  // Prime and confirm direct disk write access on user-selected drive/folder
  try {
    const testFile = await handle.getFileHandle('.vault_test', { create: true });
    const testWriter = await testFile.createWritable();
    await testWriter.write(new Uint8Array([1]));
    await testWriter.close();
    await handle.removeEntry('.vault_test');
    console.log('[Storage] Direct disk write test succeeded on selected folder!');
  } catch (testErr) {
    console.warn('[Storage] Direct disk test write notice:', testErr);
  }

  await saveDirectoryHandle('default', handle);
  return handle;
}

/**
 * Verifies and requests permission for directory handle
 * @param {FileSystemDirectoryHandle} handle
 * @returns {Promise<boolean>}
 */
export async function verifyDirectoryPermission(handle) {
  if (!handle || !handle.queryPermission) return false;
  let status = await handle.queryPermission({ mode: 'readwrite' });
  if (status === 'granted') return true;

  if (handle.requestPermission) {
    status = await handle.requestPermission({ mode: 'readwrite' });
    return status === 'granted';
  }
  return false;
}

/**
 * Disk space estimate check
 * @returns {Promise<{ quotaBytes: number, usageBytes: number, freeBytes: number, isLowDisk: boolean }>}
 */
export async function checkDiskSpace() {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    const estimate = await navigator.storage.estimate();
    const quota = estimate.quota || 0;
    const usage = estimate.usage || 0;
    const free = Math.max(0, quota - usage);
    return {
      quotaBytes: quota,
      usageBytes: usage,
      freeBytes: free,
      isLowDisk: free > 0 && free < 500 * 1024 * 1024 // less than 500MB
    };
  }
  return { quotaBytes: 0, usageBytes: 0, freeBytes: 0, isLowDisk: false };
}

/**
 * File Writer wrapper for File System Access API
 */
export class FileSystemWriter {
  constructor(dirHandle, finalFilename, tempFilename) {
    this.dirHandle = dirHandle;
    this.finalFilename = finalFilename;
    this.tempFilename = tempFilename || `${finalFilename}.part`;
    this.fileHandle = null;
    this.writable = null;
  }

  async open() {
    this.fileHandle = await this.dirHandle.getFileHandle(this.tempFilename, { create: true });
    this.writable = await this.fileHandle.createWritable({ keepExistingData: true });
  }

  async writeAtOffset(data, offset) {
    if (!this.writable) await this.open();
    await this.writable.seek(offset);
    await this.writable.write(data);
  }

  async write(data) {
    if (!this.writable) await this.open();
    await this.writable.write(data);
  }

  async writeDirect(data) {
    if (!this.dirHandle) return false;
    try {
      if (this.dirHandle.queryPermission) {
        try {
          const perm = await this.dirHandle.queryPermission({ mode: 'readwrite' });
          if (perm !== 'granted' && this.dirHandle.requestPermission) {
            await this.dirHandle.requestPermission({ mode: 'readwrite' });
          }
        } catch (permErr) {}
      }
      const handle = await this.dirHandle.getFileHandle(this.finalFilename, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data);
      await writable.close();
      return true;
    } catch (err) {
      console.warn('writeDirect to FileSystemAccess failed:', err);
      return false;
    }
  }

  async close() {
    if (this.writable) {
      try {
        await this.writable.close();
      } catch (e) {}
      this.writable = null;
    }
  }

  /**
   * Finalizes the file by renaming from .part to the final verified filename
   */
  async finalize() {
    await this.close();

    // Ensure we have a handle to the temp file
    if (!this.fileHandle && this.dirHandle) {
      try {
        this.fileHandle = await this.dirHandle.getFileHandle(this.tempFilename, { create: false });
      } catch (e) {
        return false;
      }
    }

    if (this.fileHandle && typeof this.fileHandle.move === 'function') {
      try {
        // Direct atomic rename
        await this.fileHandle.move(this.finalFilename);
        return true;
      } catch (e) {}
    }

    if (this.dirHandle && this.fileHandle) {
      try {
        // Memory-safe streaming copy to final filename without loading full video into RAM
        const finalFileHandle = await this.dirHandle.getFileHandle(this.finalFilename, { create: true });
        const finalWritable = await finalFileHandle.createWritable();
        const partFile = await this.fileHandle.getFile();
        if (typeof partFile.stream === 'function') {
          const readable = partFile.stream();
          await readable.pipeTo(finalWritable);
        } else {
          const buffer = await partFile.arrayBuffer();
          await finalWritable.write(buffer);
          try {
            await finalWritable.close();
          } catch (e) {}
        }
        try {
          await this.dirHandle.removeEntry(this.tempFilename);
        } catch (e) {}
        return true;
      } catch (err) {
        console.warn('FileSystemWriter streaming finalize failed:', err);
        return false;
      }
    }
    return false;
  }
}

/**
 * Writes or appends manifest.json and index.csv into target directory
 *
 * @param {FileSystemDirectoryHandle} dirHandle
 * @param {Array<Object>} items
 */
export async function writeManifestAndIndex(dirHandle, items) {
  if (!dirHandle) return;

  try {
    // 1. Write manifest.json
    const manifestHandle = await dirHandle.getFileHandle('manifest.json', { create: true });
    const manifestWritable = await manifestHandle.createWritable();
    const manifestData = {
      courseVaultVersion: '1.0.0',
      exportedAt: new Date().toISOString(),
      totalItems: items.length,
      items: items.map(item => ({
        order: item.order,
        title: item.title,
        filename: item.filename,
        status: item.status,
        quality: item.qualityLabel || item.quality || 'Source',
        sizeBytes: item.sizeBytes || item.actualSize || 0,
        expectedDurationSec: item.expectedDurationSec || 0,
        actualDurationSec: item.actualDurationSec || 0,
        checksum: item.checksum || '',
        pageUrl: item.pageUrl || '',
        protected: !!item.protected
      }))
    };
    await manifestWritable.write(JSON.stringify(manifestData, null, 2));
    await manifestWritable.close();

    // 2. Write index.csv
    const csvHandle = await dirHandle.getFileHandle('index.csv', { create: true });
    const csvWritable = await csvHandle.createWritable();

    const headers = [
      'Order', 'Title', 'Filename', 'Status', 'Quality',
      'SizeBytes', 'ExpectedDurationSec', 'ActualDurationSec',
      'SHA256_Checksum', 'PageUrl', 'Protected'
    ];

    const escapeCsv = (val) => {
      const s = String(val === undefined || val === null ? '' : val);
      if (s.includes('"') || s.includes(',') || s.includes('\n')) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };

    const csvLines = [headers.join(',')];
    for (const item of items) {
      csvLines.push([
        item.order,
        escapeCsv(item.title),
        escapeCsv(item.filename),
        item.status,
        escapeCsv(item.qualityLabel || item.quality || 'Source'),
        item.sizeBytes || item.actualSize || 0,
        item.expectedDurationSec || 0,
        item.actualDurationSec || 0,
        item.checksum || '',
        escapeCsv(item.pageUrl || ''),
        item.protected ? 'YES' : 'NO'
      ].join(','));
    }

    await csvWritable.write(csvLines.join('\n'));
    await csvWritable.close();
  } catch (err) {
    console.warn('Failed to write manifest and index files:', err);
  }
}

/**
 * Downloads a file using chrome.downloads API fallback
 *
 * @param {Blob} blob
 * @param {string} relativePath - e.g. "CourseVault/MyCourse/1 - Intro.mp4"
 * @returns {Promise<number>} Download item ID
 */
export async function downloadViaChromeDownloads(blob, relativePath) {
  if (typeof chrome === 'undefined' || !chrome.downloads || !chrome.downloads.download) {
    throw new Error('chrome.downloads API is not available');
  }

  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename: relativePath,
        conflictAction: 'uniquify',
        saveAs: false
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          URL.revokeObjectURL(url);
          return reject(new Error(chrome.runtime.lastError.message));
        }
        // Cleanup object URL after small delay
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        resolve(downloadId);
      }
    );
  });
}


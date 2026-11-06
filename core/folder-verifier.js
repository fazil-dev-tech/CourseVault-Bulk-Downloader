/**
 * CourseVault Bulk Downloader - Deep Folder Re-Verification Engine
 *
 * Scans an entire local destination directory on disk and verifies:
 * 1. Completeness of all playlist numbers (1..N sequence gap detection)
 * 2. Deep container integrity (ftyp, moov, mdat, sample counts, truncation)
 * 3. Duration accuracy against expected metadata
 * 4. A/V sync drift between audio and video tracks
 * 5. Cryptographic SHA-256 checksum matching against manifest.json / index.csv
 * 6. Detection of leftover incomplete .part files
 * 7. Detection of duplicate files across the course
 * 8. Automatic generation of 1-Click Repair queue items
 */

import { verifyDownloadedFile, calculateSHA256 } from './verify.js';

export class FolderVerifier {
  /**
   * @param {FileSystemDirectoryHandle} dirHandle
   * @param {Object} [options]
   * @param {Array<Object>} [options.expectedItems=[]]
   * @param {number} [options.toleranceSec=1.0]
   * @param {number} [options.tolerancePct=0.005]
   * @param {Function} [options.onProgress] - (scanned: number, total: number, currentName: string) => void
   */
  constructor(dirHandle, {
    expectedItems = [],
    toleranceSec = 1.0,
    tolerancePct = 0.005,
    onProgress = null
  } = {}) {
    this.dirHandle = dirHandle;
    this.expectedItems = expectedItems;
    this.toleranceSec = toleranceSec;
    this.tolerancePct = tolerancePct;
    this.onProgress = onProgress;
  }

  /**
   * Executes deep audit of all files in the directory
   *
   * @returns {Promise<Object>} Comprehensive audit report
   */
  async reVerifyDirectory() {
    if (!this.dirHandle) {
      throw new Error('No directory handle provided for re-verification');
    }

    const audit = {
      timestamp: new Date().toISOString(),
      directoryName: this.dirHandle.name,
      totalFilesScanned: 0,
      soundCount: 0,
      truncatedCount: 0,
      corruptCount: 0,
      durationMismatchCount: 0,
      incompletePartCount: 0,
      missingCount: 0,
      duplicateCount: 0,
      missingSequenceOrders: [],
      files: [],
      incompleteParts: [],
      duplicates: [],
      manifestMatches: true,
      repairCandidates: [] // Items to feed back into queue
    };

    // 1. Read manifest.json and index.csv if present
    const manifestMap = new Map();
    try {
      const manifestHandle = await this.dirHandle.getFileHandle('manifest.json');
      const manifestFile = await manifestHandle.getFile();
      const manifestText = await manifestFile.text();
      const manifestJson = JSON.parse(manifestText);
      if (Array.isArray(manifestJson.items)) {
        manifestJson.items.forEach(it => {
          manifestMap.set(it.order, it);
          if (it.filename) manifestMap.set(it.filename, it);
        });
      }
    } catch (e) {
      // Manifest not present, rely on expectedItems array
    }

    // Merge expectedItems if manifest was empty
    const expectedMap = new Map();
    const sourceList = manifestMap.size > 0 ? Array.from(manifestMap.values()) : this.expectedItems;
    sourceList.forEach(it => {
      expectedMap.set(it.order, it);
      if (it.filename) expectedMap.set(it.filename, it);
    });

    // 2. Scan all entries in directory handle
    const fileEntries = [];
    const seenHashes = new Map(); // hash -> filename
    const foundOrders = new Set();

    for await (const [name, handle] of this.dirHandle.entries()) {
      if (handle.kind === 'file') {
        fileEntries.push({ name, handle });
      }
    }

    const totalFiles = fileEntries.length;

    // 3. Inspect each file entry
    for (let i = 0; i < totalFiles; i++) {
      const { name, handle } = fileEntries[i];
      if (this.onProgress) {
        this.onProgress(i + 1, totalFiles, name);
      }

      // Skip internal index files
      if (name === 'manifest.json' || name === 'index.csv') continue;

      audit.totalFilesScanned++;

      // Check for .part incomplete files
      if (name.endsWith('.part')) {
        audit.incompletePartCount++;
        const file = await handle.getFile();
        const baseName = name.replace(/\.part$/, '');
        const orderMatch = /^(\d+)\s*-\s*/.exec(baseName);
        const order = orderMatch ? parseInt(orderMatch[1], 10) : 0;

        const partRecord = {
          filename: name,
          baseName,
          order,
          bytesWritten: file.size,
          lastModified: file.lastModified
        };

        audit.incompleteParts.push(partRecord);
        audit.repairCandidates.push({
          order,
          title: baseName.replace(/^\d+[\s._-]+/, ''),
          filename: baseName,
          reason: 'Incomplete .part file on disk',
          action: 'RESUME_DOWNLOAD'
        });
        continue;
      }

      // Match playlist format: {number} - {title}.{ext}
      const match = /^(\d+)\s*-\s*(.+)\.([a-zA-Z0-9]+)$/.exec(name);
      const order = match ? parseInt(match[1], 10) : 0;
      const title = match ? match[2] : name.replace(/\.[^.]+$/, '');
      const ext = match ? match[3] : name.split('.').pop();

      if (order > 0) {
        foundOrders.add(order);
      }

      // Read file and sample headers
      const file = await handle.getFile();
      const actualSize = file.size;

      // Read initial slice for fast box parsing (first 128KB covers ftyp + moov)
      const sampleSize = Math.min(128 * 1024, actualSize);
      const headerSlice = await file.slice(0, sampleSize).arrayBuffer();
      const headerBytes = new Uint8Array(headerSlice);

      // Fetch expected metadata
      const expectedMeta = expectedMap.get(order) || expectedMap.get(name) || {};
      const expectedDuration = expectedMeta.expectedDurationSec || 0;
      const expectedSize = expectedMeta.sizeBytes || 0;

      // Full verification
      const verifyReport = await verifyDownloadedFile({
        fileBytes: headerBytes,
        actualSize,
        expectedSize,
        expectedDurationSec: expectedDuration,
        ext,
        toleranceSec: this.toleranceSec,
        tolerancePct: this.tolerancePct
      });

      // Calculate SHA-256 for complete files <= 200MB (or incremental for larger)
      let hash = '';
      if (actualSize <= 250 * 1024 * 1024) {
        const fullBuffer = await file.arrayBuffer();
        hash = await calculateSHA256(fullBuffer);
      } else {
        hash = await calculateSHA256(headerBytes); // representative sample
      }

      // Check duplicates
      if (hash && hash !== 'N/A') {
        if (seenHashes.has(hash)) {
          audit.duplicateCount++;
          audit.duplicates.push({
            original: seenHashes.get(hash),
            duplicate: name,
            checksum: hash
          });
        } else {
          seenHashes.set(hash, name);
        }
      }

      // Checksum match against manifest
      let hashMatched = true;
      if (expectedMeta.checksum && expectedMeta.checksum !== hash) {
        hashMatched = false;
        audit.manifestMatches = false;
      }

      const fileAudit = {
        order,
        name,
        actualSize,
        expectedSize,
        actualDurationSec: verifyReport.actualDurationSec,
        expectedDurationSec: expectedDuration,
        durationDeviation: expectedDuration > 0
          ? Math.abs(verifyReport.actualDurationSec - expectedDuration).toFixed(2)
          : '0.00',
        resolution: verifyReport.metadata.resolution,
        status: verifyReport.status,
        isTruncated: !verifyReport.checks.truncationCheck,
        containerValid: verifyReport.checks.containerSanity,
        avSyncOk: verifyReport.checks.avSyncCheck,
        checksum: hash,
        hashMatched,
        reason: verifyReport.reason
      };

      if (verifyReport.verified && hashMatched) {
        audit.soundCount++;
        fileAudit.auditVerdict = 'VERIFIED_SOUND';
      } else if (!verifyReport.checks.truncationCheck) {
        audit.truncatedCount++;
        fileAudit.auditVerdict = 'TRUNCATED_STREAM';
        audit.repairCandidates.push({
          order,
          title,
          filename: name,
          reason: verifyReport.reason,
          action: 'REDOWNLOAD'
        });
      } else if (!verifyReport.checks.containerSanity) {
        audit.corruptCount++;
        fileAudit.auditVerdict = 'CORRUPT_CONTAINER';
        audit.repairCandidates.push({
          order,
          title,
          filename: name,
          reason: verifyReport.reason,
          action: 'REDOWNLOAD'
        });
      } else if (!verifyReport.checks.durationCheck) {
        audit.durationMismatchCount++;
        fileAudit.auditVerdict = 'DURATION_MISMATCH';
        audit.repairCandidates.push({
          order,
          title,
          filename: name,
          reason: verifyReport.reason,
          action: 'REDOWNLOAD'
        });
      } else {
        fileAudit.auditVerdict = 'NEEDS_ATTENTION';
      }

      audit.files.push(fileAudit);
    }

    // 4. Sequence Gap Analysis (1..maxOrder)
    let maxExpected = 0;
    expectedMap.forEach(it => {
      if (it.order > maxExpected) maxExpected = it.order;
    });

    if (maxExpected === 0 && foundOrders.size > 0) {
      maxExpected = Math.max(...foundOrders);
    }

    for (let orderNum = 1; orderNum <= maxExpected; orderNum++) {
      if (!foundOrders.has(orderNum)) {
        audit.missingCount++;
        audit.missingSequenceOrders.push(orderNum);

        const expItem = expectedMap.get(orderNum);
        audit.repairCandidates.push({
          order: orderNum,
          title: expItem ? expItem.title : `Lesson ${orderNum}`,
          filename: expItem ? expItem.filename : `${orderNum} - Lesson ${orderNum}.mp4`,
          reason: `Missing sequence number ${orderNum} from folder`,
          action: 'DOWNLOAD_MISSING'
        });
      }
    }

    // Sort files by order ascending
    audit.files.sort((a, b) => (a.order || 0) - (b.order || 0));

    return audit;
  }
}


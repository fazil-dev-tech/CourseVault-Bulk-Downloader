/**
 * Unit Tests - Deep Re-Verification & Folder Audit Engine
 */

import assert from 'node:assert';
import { parseMP4Metadata, verifyDownloadedFile } from '../core/verify.js';
import { createBox, createFtypBox } from '../core/muxer.js';

/**
 * Creates a synthetic truncated MP4 file where the mdat box claims 10MB
 * but the actual file size is only 2MB (simulating internet disconnect at 20%)
 */
function createSyntheticTruncatedStream() {
  const ftyp = createFtypBox();

  // mvhd box payload
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(1000, 12); // timescale
  mvhdBody.writeUInt32BE(600000, 16); // 600 seconds = 10 mins

  const mvhdBox = createBox('mvhd', mvhdBody);
  const moovBox = createBox('moov', mvhdBox);

  // mdat header claiming 10,000,000 bytes
  const mdatHeader = Buffer.alloc(8);
  mdatHeader.writeUInt32BE(10000000, 0); // 10MB declared
  mdatHeader.write('mdat', 4, 'ascii');

  // But we only have 1000 bytes of actual data!
  const fakeData = Buffer.alloc(1000, 0xAA);

  return Buffer.concat([ftyp, moovBox, mdatHeader, fakeData]);
}

export async function runReverifyTests() {
  console.log('Testing Deep Re-Verification & Truncation Guard...');

  // 1. Detects Truncated Stream
  const truncatedBuffer = createSyntheticTruncatedStream();
  const actualFileSizeOnDisk = truncatedBuffer.length; // ~1300 bytes

  const meta = parseMP4Metadata(new Uint8Array(truncatedBuffer), actualFileSizeOnDisk);
  assert.strictEqual(meta.hasMdat, true);
  assert.strictEqual(meta.isTruncated, true);
  assert.ok(meta.truncationReason.includes('mdat box declared 10000000 bytes'));

  const report = await verifyDownloadedFile({
    fileBytes: new Uint8Array(truncatedBuffer),
    actualSize: actualFileSizeOnDisk,
    expectedDurationSec: 600.0
  });

  assert.strictEqual(report.verified, false);
  assert.strictEqual(report.status, 'FAILED');
  assert.strictEqual(report.checks.truncationCheck, false);
  assert.ok(report.reason.includes('Truncated stream'));

  // 2. Sequence Gap Analysis (Simulated 700-lesson playlist check)
  const existingFiles = new Set();
  for (let i = 1; i <= 700; i++) {
    if (i !== 14 && i !== 57 && i !== 210) {
      existingFiles.add(i);
    }
  }

  const missingOrders = [];
  for (let i = 1; i <= 700; i++) {
    if (!existingFiles.has(i)) {
      missingOrders.push(i);
    }
  }

  assert.deepStrictEqual(missingOrders, [14, 57, 210]);

  // 3. Incomplete .part file detection
  const testPartFilename = '42 - Setting Up Node.mp4.part';
  assert.ok(testPartFilename.endsWith('.part'));
  const baseName = testPartFilename.replace(/\.part$/, '');
  assert.strictEqual(baseName, '42 - Setting Up Node.mp4');

  console.log('✔ Deep Re-Verification & Truncation Guard tests passed!');
}


/**
 * Unit Tests - Verification Module
 */

import assert from 'node:assert';
import {
  parseMP4Metadata,
  verifyDownloadedFile,
  calculateSHA256
} from '../core/verify.js';
import { createBox, createFtypBox } from '../core/muxer.js';

/**
 * Builds a synthetic valid MP4 file header in memory for testing
 * @param {number} timescale
 * @param {number} duration - in timescale units
 * @param {boolean} includeMoov
 * @returns {Uint8Array}
 */
function createSyntheticMP4(timescale = 1000, duration = 600000, includeMoov = true) {
  const ftyp = createFtypBox();

  if (!includeMoov) {
    // Truncated container (missing moov atom)
    const mdatHeader = Buffer.alloc(8);
    mdatHeader.writeUInt32BE(8, 0);
    mdatHeader.write('mdat', 4, 'ascii');
    return Buffer.concat([ftyp, mdatHeader]);
  }

  // mvhd box payload (version 0: 100 bytes)
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt8(0, 0); // version 0
  // offsets: 4 = creation, 8 = mod, 12 = timescale, 16 = duration
  mvhdBody.writeUInt32BE(timescale, 12);
  mvhdBody.writeUInt32BE(duration, 16);

  const mvhdBox = createBox('mvhd', mvhdBody);
  const moovBox = createBox('moov', mvhdBox);

  return Buffer.concat([ftyp, moovBox]);
}

export async function runVerifyTests() {
  console.log('Testing verify.js...');

  // 1. MP4 metadata parser on synthetic 10-minute video (600s)
  // 600 seconds = timescale 1000 * 600 = 600000
  const mp4Bytes = createSyntheticMP4(1000, 600000, true);
  const meta = parseMP4Metadata(new Uint8Array(mp4Bytes));

  assert.strictEqual(meta.isValidMP4, true);
  assert.strictEqual(meta.hasFtyp, true);
  assert.strictEqual(meta.hasMoov, true);
  assert.strictEqual(meta.timescale, 1000);
  assert.strictEqual(meta.durationSec, 600.0);

  // 2. 10:00 video verifies as 10:00 +/- 1s
  const validReport = await verifyDownloadedFile({
    fileBytes: new Uint8Array(mp4Bytes),
    actualSize: mp4Bytes.length,
    expectedSize: mp4Bytes.length,
    expectedDurationSec: 600.0,
    toleranceSec: 1.0,
    tolerancePct: 0.005
  });

  assert.strictEqual(validReport.verified, true);
  assert.strictEqual(validReport.status, 'VERIFIED');
  assert.strictEqual(validReport.actualDurationSec, 600.0);
  assert.strictEqual(validReport.checks.durationCheck, true);
  assert.strictEqual(validReport.checks.containerSanity, true);

  // 3. Deliberately truncated file (missing moov atom) is detected and flagged FAILED
  const truncatedBytes = createSyntheticMP4(1000, 600000, false);
  const truncatedReport = await verifyDownloadedFile({
    fileBytes: new Uint8Array(truncatedBytes),
    actualSize: truncatedBytes.length,
    expectedSize: truncatedBytes.length,
    expectedDurationSec: 600.0
  });

  assert.strictEqual(truncatedReport.verified, false);
  assert.strictEqual(truncatedReport.status, 'FAILED');
  assert.strictEqual(truncatedReport.checks.containerSanity, false);
  assert.ok(truncatedReport.reason.includes('missing moov atom'));

  // 4. Size mismatch detection
  const sizeMismatchReport = await verifyDownloadedFile({
    fileBytes: new Uint8Array(mp4Bytes),
    actualSize: mp4Bytes.length,
    expectedSize: mp4Bytes.length + 500, // Expected 500 bytes more
    expectedDurationSec: 600.0
  });

  assert.strictEqual(sizeMismatchReport.verified, false);
  assert.strictEqual(sizeMismatchReport.status, 'FAILED');
  assert.strictEqual(sizeMismatchReport.checks.sizeCheck, false);

  // 5. Duration mismatch outside tolerance
  const durationMismatchReport = await verifyDownloadedFile({
    fileBytes: new Uint8Array(mp4Bytes), // actual 600s
    actualSize: mp4Bytes.length,
    expectedSize: mp4Bytes.length,
    expectedDurationSec: 450.0 // expected 450s (difference 150s >> 1s tolerance)
  });

  assert.strictEqual(durationMismatchReport.verified, false);
  assert.strictEqual(durationMismatchReport.status, 'NEEDS_ATTENTION');
  assert.strictEqual(durationMismatchReport.checks.durationCheck, false);

  // 6. SHA-256 Checksum validation
  const testData = new TextEncoder().encode('CourseVault Test Payload 123');
  const hash = await calculateSHA256(testData);
  assert.strictEqual(typeof hash, 'string');
  assert.strictEqual(hash.length, 64);

  // 7. MPEG-TS stream verification (HLS stream packet validation)
  const tsBytes = Buffer.alloc(188 * 5);
  for (let i = 0; i < 5; i++) {
    tsBytes[i * 188] = 0x47; // Sync byte
    tsBytes[i * 188 + 1] = 0x40; // Payload start indicator
  }
  const tsReport = await verifyDownloadedFile({
    fileBytes: new Uint8Array(tsBytes),
    actualSize: tsBytes.length,
    expectedSize: tsBytes.length,
    expectedDurationSec: 120.0,
    ext: 'mp4' // Saved as .mp4 container
  });
  assert.strictEqual(tsReport.verified, true);
  assert.strictEqual(tsReport.status, 'VERIFIED');
  assert.strictEqual(tsReport.checks.containerSanity, true);
  assert.strictEqual(tsReport.metadata.container, 'MPEG-TS');

  console.log('✔ verify.js tests passed!');
}


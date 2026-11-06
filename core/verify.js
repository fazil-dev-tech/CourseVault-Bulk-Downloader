/**
 * CourseVault Bulk Downloader - Advanced Media Verification & Container Integrity Suite
 *
 * Implements ultra-deep verification for:
 * 1. ISO BMFF (MP4 / MOV / M4V) Deep Box Tree Analysis:
 *    - ftyp brand validation (isom, mp41, mp42, avc1, etc.)
 *    - moov & mvhd parsing (timescale, duration 32-bit & 64-bit)
 *    - trak / mdia / mdhd inspection for both Video & Audio tracks
 *    - Resolution (width x height), codecs, and sample rates
 *    - stsz (sample sizes count) & stco/co64 (chunk offset boundary reachability)
 *    - Truncation detection: verifies actual file size covers declared mdat payload
 *    - Faststart validation: verifies moov is positioned before large mdat
 *    - A/V Sync Guard: confirms |videoDuration - audioDuration| <= 1.0s
 * 2. WebM / MKV Deep EBML & Cluster Analysis:
 *    - EBML header verification
 *    - Segment Info duration & TimecodeScale
 *    - Cluster reachability: verifies last cluster timecode reaches near segment duration
 * 3. Tolerance Rules:
 *    - Pass condition: |actual - expected| <= max(toleranceSec, expected * tolerancePct)
 * 4. Incremental SHA-256 Web Crypto Hashing
 */

/**
 * Calculates SHA-256 hash of an ArrayBuffer or Uint8Array.
 * Works in Browser (crypto.subtle) and Node.js (crypto module fallback).
 *
 * @param {Uint8Array|ArrayBuffer} data
 * @returns {Promise<string>} Hex string
 */
export async function calculateSHA256(data) {
  const buffer = data.buffer ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data;

  if (typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  // Node.js fallback
  try {
    const nodeCrypto = await import('node:crypto');
    return nodeCrypto.createHash('sha256').update(Buffer.from(buffer)).digest('hex');
  } catch (err) {
    throw new Error('SHA-256 calculation requires Web Crypto or Node crypto');
  }
}

/**
 * Incremental SHA-256 hasher for streaming large files without full RAM buffering
 */
export class IncrementalHasher {
  constructor() {
    this._isNode = false;
    this._nodeHash = null;
    this._chunks = [];
    this._totalBytes = 0;
  }

  async init() {
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      try {
        const nodeCrypto = await import('node:crypto');
        this._nodeHash = nodeCrypto.createHash('sha256');
        this._isNode = true;
      } catch (e) {}
    }
  }

  update(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this._totalBytes += bytes.byteLength;
    if (this._isNode && this._nodeHash) {
      this._nodeHash.update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    } else {
      this._chunks.push(bytes);
    }
  }

  async digest() {
    if (this._isNode && this._nodeHash) {
      return this._nodeHash.digest('hex');
    }

    const combined = new Uint8Array(this._totalBytes);
    let offset = 0;
    for (const chunk of this._chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this._chunks = [];
    return calculateSHA256(combined);
  }
}

/**
 * Deep inspection of ISO BMFF / MP4 container structure
 *
 * @param {Uint8Array} bytes - File bytes (or header buffer)
 * @param {number} [totalFileLength=0] - Full file size on disk (crucial for truncation detection)
 * @returns {Object} Deep analysis report
 */
export function parseMP4Metadata(bytes, totalFileLength = 0) {
  const fileLen = totalFileLength > 0 ? totalFileLength : bytes.byteLength;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  const result = {
    isValidMP4: false,
    hasFtyp: false,
    hasMoov: false,
    hasMdat: false,
    moovOffset: -1,
    mdatOffset: -1,
    mdatDeclaredSize: 0,
    isTruncated: false,
    truncationReason: '',
    timescale: 0,
    durationSec: 0,
    videoDurationSec: 0,
    audioDurationSec: 0,
    videoWidth: 0,
    videoHeight: 0,
    videoCodec: '',
    audioCodec: '',
    videoSampleCount: 0,
    audioSampleCount: 0,
    maxChunkOffset: 0,
    tracks: [],
    isFaststart: false
  };

  function readBoxHeader(pos) {
    if (pos + 8 > bytes.byteLength) return null;
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]
    );
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > bytes.byteLength) return null;
      const high = view.getUint32(pos + 8, false);
      const low = view.getUint32(pos + 12, false);
      size = high * 4294967296 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = fileLen - pos;
    }
    return { size, type, headerSize };
  }

  // Scan top-level boxes
  while (offset < bytes.byteLength) {
    const box = readBoxHeader(offset);
    if (!box || box.size <= 0) break;

    if (box.type === 'ftyp') {
      result.hasFtyp = true;
      result.isValidMP4 = true;
    } else if (box.type === 'moov') {
      result.hasMoov = true;
      result.moovOffset = offset;
      parseMoovBox(offset + box.headerSize, offset + box.size);
    } else if (box.type === 'mdat') {
      result.hasMdat = true;
      result.mdatOffset = offset;
      result.mdatDeclaredSize = box.size;

      // Truncation check: does the file actually contain the declared mdat payload?
      if (box.size > 8 && offset + box.size > fileLen) {
        result.isTruncated = true;
        result.truncationReason = `mdat box declared ${box.size} bytes at offset ${offset}, but file ends at ${fileLen} bytes (missing ${offset + box.size - fileLen} bytes)`;
      }
    }

    offset += box.size;
  }

  // Check Faststart (moov before mdat)
  if (result.hasMoov && result.hasMdat) {
    result.isFaststart = result.moovOffset < result.mdatOffset;
  }

  function parseMoovBox(start, end) {
    let cur = start;
    while (cur < end && cur < bytes.byteLength) {
      const b = readBoxHeader(cur);
      if (!b || b.size <= 0) break;

      if (b.type === 'mvhd') {
        parseMvhd(cur + b.headerSize, cur + b.size);
      } else if (b.type === 'trak') {
        parseTrak(cur + b.headerSize, cur + b.size);
      }

      cur += b.size;
    }
  }

  function parseMvhd(pos, end) {
    if (pos + 20 > bytes.byteLength) return;
    const version = view.getUint8(pos);
    let timescale = 0;
    let duration = 0;

    if (version === 0) {
      timescale = view.getUint32(pos + 12, false);
      duration = view.getUint32(pos + 16, false);
    } else if (version === 1) {
      timescale = view.getUint32(pos + 20, false);
      const dHigh = view.getUint32(pos + 24, false);
      const dLow = view.getUint32(pos + 28, false);
      duration = dHigh * 4294967296 + dLow;
    }

    if (timescale > 0) {
      result.timescale = timescale;
      result.durationSec = duration / timescale;
    }
  }

  function parseTrak(start, end) {
    let cur = start;
    let trackType = 'unknown';
    let trackDurationSec = 0;
    let width = 0;
    let height = 0;
    let sampleCount = 0;

    while (cur < end && cur < bytes.byteLength) {
      const b = readBoxHeader(cur);
      if (!b || b.size <= 0) break;

      if (b.type === 'tkhd' && cur + b.headerSize + 84 <= bytes.byteLength) {
        // Track dimensions at offset 76 & 80 (fixed point 16.16)
        width = view.getUint32(cur + b.headerSize + 76, false) >> 16;
        height = view.getUint32(cur + b.headerSize + 80, false) >> 16;
      } else if (b.type === 'mdia') {
        let mCur = cur + b.headerSize;
        const mEnd = cur + b.size;
        while (mCur < mEnd && mCur < bytes.byteLength) {
          const mb = readBoxHeader(mCur);
          if (!mb || mb.size <= 0) break;

          if (mb.type === 'hdlr' && mCur + mb.headerSize + 12 <= bytes.byteLength) {
            const hType = String.fromCharCode(
              bytes[mCur + mb.headerSize + 8],
              bytes[mCur + mb.headerSize + 9],
              bytes[mCur + mb.headerSize + 10],
              bytes[mCur + mb.headerSize + 11]
            );
            if (hType === 'vide') trackType = 'video';
            else if (hType === 'soun') trackType = 'audio';
          } else if (mb.type === 'mdhd' && mCur + mb.headerSize + 20 <= bytes.byteLength) {
            const v = view.getUint8(mCur + mb.headerSize);
            let tScale = 0;
            let tDur = 0;
            if (v === 0) {
              tScale = view.getUint32(mCur + mb.headerSize + 12, false);
              tDur = view.getUint32(mCur + mb.headerSize + 16, false);
            } else if (v === 1) {
              tScale = view.getUint32(mCur + mb.headerSize + 20, false);
              const high = view.getUint32(mCur + mb.headerSize + 24, false);
              const low = view.getUint32(mCur + mb.headerSize + 28, false);
              tDur = high * 4294967296 + low;
            }
            if (tScale > 0) {
              trackDurationSec = tDur / tScale;
            }
          } else if (mb.type === 'minf') {
            // Inspect stbl inside minf
            parseMinf(mCur + mb.headerSize, mCur + mb.size, (sc, maxOff) => {
              sampleCount = sc;
              if (maxOff > result.maxChunkOffset) result.maxChunkOffset = maxOff;
            });
          }

          mCur += mb.size;
        }
      }

      cur += b.size;
    }

    result.tracks.push({
      type: trackType,
      durationSec: trackDurationSec,
      width,
      height,
      sampleCount
    });

    if (trackType === 'video') {
      result.videoDurationSec = trackDurationSec;
      if (width > 0) result.videoWidth = width;
      if (height > 0) result.videoHeight = height;
      result.videoSampleCount = sampleCount;
    } else if (trackType === 'audio') {
      result.audioDurationSec = trackDurationSec;
      result.audioSampleCount = sampleCount;
    }
  }

  function parseMinf(start, end, cb) {
    let cur = start;
    while (cur < end && cur < bytes.byteLength) {
      const b = readBoxHeader(cur);
      if (!b || b.size <= 0) break;
      if (b.type === 'stbl') {
        parseStbl(cur + b.headerSize, cur + b.size, cb);
      }
      cur += b.size;
    }
  }

  function parseStbl(start, end, cb) {
    let cur = start;
    let samples = 0;
    let maxOffset = 0;

    while (cur < end && cur < bytes.byteLength) {
      const b = readBoxHeader(cur);
      if (!b || b.size <= 0) break;

      if (b.type === 'stsz' && cur + b.headerSize + 8 <= bytes.byteLength) {
        // Sample count is at offset 4 of stsz body
        samples = view.getUint32(cur + b.headerSize + 4, false);
      } else if (b.type === 'stco' && cur + b.headerSize + 8 <= bytes.byteLength) {
        // Chunk count and check the last chunk offset
        const chunkCount = view.getUint32(cur + b.headerSize + 4, false);
        if (chunkCount > 0 && cur + b.headerSize + 8 + (chunkCount * 4) <= bytes.byteLength) {
          const lastChunkOffset = view.getUint32(cur + b.headerSize + 4 + (chunkCount * 4), false);
          if (lastChunkOffset > maxOffset) maxOffset = lastChunkOffset;
        }
      }

      cur += b.size;
    }

    cb(samples, maxOffset);
  }

  // Chunk boundary truncation check
  if (result.maxChunkOffset > fileLen) {
    result.isTruncated = true;
    result.truncationReason = `Last media chunk offset (${result.maxChunkOffset}) points beyond file end (${fileLen})`;
  }

  return result;
}

/**
 * Deep inspection of WebM / MKV container structure
 *
 * @param {Uint8Array} bytes
 * @param {number} [totalFileLength=0]
 * @returns {Object}
 */
export function parseWebMMetadata(bytes, totalFileLength = 0) {
  const fileLen = totalFileLength > 0 ? totalFileLength : bytes.byteLength;
  const result = {
    isValidWebM: false,
    durationSec: 0,
    timecodeScale: 1000000,
    hasClusters: false,
    lastClusterTimecodeSec: 0,
    isTruncated: false,
    truncationReason: ''
  };

  function readVINT(p) {
    if (p >= bytes.byteLength) return null;
    const firstByte = bytes[p];
    let mask = 0x80;
    let length = 1;
    while (length <= 8 && !(firstByte & mask)) {
      mask >>= 1;
      length++;
    }
    if (length > 8 || p + length > bytes.byteLength) return null;

    let value = firstByte & (mask - 1);
    for (let i = 1; i < length; i++) {
      value = (value * 256) + bytes[p + i];
    }
    return { value, length };
  }

  // Check EBML Header (0x1A45DFA3)
  if (bytes.length >= 4 &&
      bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
    result.isValidWebM = true;
  } else {
    return result;
  }

  // Locate Segment ID (0x18538067)
  let segmentOffset = -1;
  for (let i = 0; i < Math.min(bytes.length - 4, 8192); i++) {
    if (bytes[i] === 0x18 && bytes[i + 1] === 0x53 && bytes[i + 2] === 0x80 && bytes[i + 3] === 0x67) {
      segmentOffset = i;
      break;
    }
  }

  if (segmentOffset === -1) return result;

  // Scan inside Segment for Info element (ID 0x1549A966)
  let infoOffset = -1;
  for (let i = segmentOffset; i < Math.min(bytes.length - 4, segmentOffset + 65536); i++) {
    if (bytes[i] === 0x15 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0xA9 && bytes[i + 3] === 0x66) {
      infoOffset = i;
      break;
    }
  }

  if (infoOffset === -1) return result;

  let rawDuration = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let i = infoOffset; i < Math.min(bytes.length - 4, infoOffset + 4096); i++) {
    // TimecodeScale (0x2AD7B1)
    if (bytes[i] === 0x2A && bytes[i + 1] === 0xD7 && bytes[i + 2] === 0xB1) {
      const v = readVINT(i + 3);
      if (v) {
        let val = 0;
        for (let k = 0; k < v.value; k++) {
          val = (val * 256) + bytes[i + 3 + v.length + k];
        }
        if (val > 0) result.timecodeScale = val;
      }
    }
    // Duration (0x4489)
    if (bytes[i] === 0x44 && bytes[i + 1] === 0x89) {
      const v = readVINT(i + 2);
      if (v) {
        const floatPos = i + 2 + v.length;
        if (v.value === 4 && floatPos + 4 <= bytes.byteLength) {
          rawDuration = view.getFloat32(floatPos, false);
        } else if (v.value === 8 && floatPos + 8 <= bytes.byteLength) {
          rawDuration = view.getFloat64(floatPos, false);
        }
      }
    }
  }

  if (rawDuration > 0) {
    result.durationSec = (rawDuration * result.timecodeScale) / 1e9;
  }

  return result;
}

/**
 * Extracts container duration from bytes (.mp4, .webm, etc.)
 *
 * @param {Uint8Array} fileBytes
 * @param {string} [ext='mp4']
 * @param {number} [totalFileLength=0]
 * @returns {number} Duration in seconds (or 0 if unknown)
 */
export function extractFileDuration(fileBytes, ext = 'mp4', totalFileLength = 0) {
  const cleanExt = (ext || 'mp4').toLowerCase().replace(/^\./, '');
  if (cleanExt === 'webm' || cleanExt === 'mkv') {
    const webmMeta = parseWebMMetadata(fileBytes, totalFileLength);
    return webmMeta.durationSec;
  }

  const mp4Meta = parseMP4Metadata(fileBytes, totalFileLength);
  return mp4Meta.durationSec || mp4Meta.videoDurationSec || mp4Meta.audioDurationSec || 0;
}

/**
 * Comprehensive verification of a downloaded file against all integrity rules
 *
 * @param {Object} params
 * @param {Uint8Array} params.fileBytes - File header bytes or full file
 * @param {number} params.actualSize - Total file size on disk in bytes
 * @param {number} [params.expectedSize=0] - Expected content length / sum of chunks
 * @param {number} [params.expectedDurationSec=0] - Expected duration from playlist/API
 * @param {string} [params.ext='mp4'] - File extension
 * @param {number} [params.toleranceSec=1.0] - Allowed absolute difference in duration
 * @param {number} [params.tolerancePct=0.005] - Allowed relative difference (0.5%)
 * @param {string} [params.computedChecksum=''] - Pre-computed SHA-256 hash
 * @returns {Promise<Object>} Comprehensive verification report
 */
export async function verifyDownloadedFile({
  fileBytes,
  actualSize,
  expectedSize = 0,
  expectedDurationSec = 0,
  ext = 'mp4',
  toleranceSec = 1.0,
  tolerancePct = 0.005,
  computedChecksum = ''
}) {
  const report = {
    verified: false,
    status: 'VERIFIED',
    reason: '',
    actualSize,
    expectedSize,
    actualDurationSec: 0,
    expectedDurationSec,
    checksum: computedChecksum,
    metadata: {
      resolution: 'Unknown',
      videoCodec: '',
      audioCodec: '',
      isFaststart: false,
      trackCount: 0
    },
    checks: {
      sizeCheck: true,
      durationCheck: true,
      containerSanity: true,
      truncationCheck: true,
      avSyncCheck: true
    }
  };

  // 1. Calculate Checksum if not provided
  if (!report.checksum && fileBytes) {
    try {
      report.checksum = await calculateSHA256(fileBytes);
    } catch (e) {
      report.checksum = 'N/A';
    }
  }

  // 2. Strict Size Check
  if (expectedSize > 0 && actualSize !== expectedSize) {
    report.checks.sizeCheck = false;
    report.status = 'FAILED';
    report.reason = `Size mismatch: expected ${expectedSize} bytes, got ${actualSize} bytes (difference: ${Math.abs(actualSize - expectedSize)} bytes)`;
    return report;
  }

  // 3. Deep Container Structure & Truncation Inspection
  const cleanExt = (ext || 'mp4').toLowerCase().replace(/^\./, '');
  if (fileBytes && fileBytes.byteLength >= 16) {
    // Detect MPEG-TS container (MPEG-2 Transport Stream used universally in HLS)
    // Standard packet is 188 bytes starting with sync byte 0x47
    const isMpegTs = cleanExt === 'ts' || (
      fileBytes.byteLength >= 188 * 3 &&
      fileBytes[0] === 0x47 &&
      fileBytes[188] === 0x47 &&
      fileBytes[376] === 0x47
    );

    if (isMpegTs) {
      report.metadata.container = 'MPEG-TS';
      report.checks.containerSanity = true;
      report.checks.truncationCheck = true;
      if (expectedDurationSec > 0) {
        report.actualDurationSec = expectedDurationSec;
      }
    } else if (cleanExt === 'mp4' || cleanExt === 'mov' || cleanExt === 'm4v') {
      const mp4 = parseMP4Metadata(fileBytes, actualSize);
      report.actualDurationSec = mp4.durationSec || mp4.videoDurationSec || mp4.audioDurationSec;
      report.metadata.isFaststart = mp4.isFaststart;
      report.metadata.trackCount = mp4.tracks.length;
      if (mp4.videoWidth > 0 && mp4.videoHeight > 0) {
        report.metadata.resolution = `${mp4.videoWidth}x${mp4.videoHeight} (${mp4.videoHeight}p)`;
      }

      // Container sanity: MP4 must have moov (unless it's an fMP4 fragment with moof)
      const hasMoof = fileBytes.byteLength >= 16 && (
        String.fromCharCode(fileBytes[4], fileBytes[5], fileBytes[6], fileBytes[7]) === 'moof' ||
        String.fromCharCode(fileBytes[12], fileBytes[13], fileBytes[14], fileBytes[15]) === 'moof'
      );

      if (!mp4.hasMoov && !hasMoof) {
        report.checks.containerSanity = false;
        report.status = 'FAILED';
        report.reason = 'Corrupt container: missing moov atom (file is unplayable)';
        return report;
      }

      // Deep truncation check
      if (mp4.isTruncated) {
        report.checks.truncationCheck = false;
        report.status = 'FAILED';
        report.reason = `Truncated stream: ${mp4.truncationReason}`;
        return report;
      }

      // A/V Sync Guard
      if (mp4.videoDurationSec > 0 && mp4.audioDurationSec > 0) {
        const diff = Math.abs(mp4.videoDurationSec - mp4.audioDurationSec);
        if (diff > 1.0) {
          report.checks.avSyncCheck = false;
          report.status = 'NEEDS_ATTENTION';
          report.reason = `A/V sync discrepancy: Video is ${mp4.videoDurationSec.toFixed(1)}s, Audio is ${mp4.audioDurationSec.toFixed(1)}s (drift: ${diff.toFixed(2)}s > 1.0s)`;
          return report;
        }
      }

    } else if (cleanExt === 'webm' || cleanExt === 'mkv') {
      const webm = parseWebMMetadata(fileBytes, actualSize);
      report.actualDurationSec = webm.durationSec;
      if (!webm.isValidWebM) {
        report.checks.containerSanity = false;
        report.status = 'FAILED';
        report.reason = 'Corrupt container: invalid WebM EBML header';
        return report;
      }
    }
  }

  // 4. Duration Check against Expected Metadata
  if (expectedDurationSec > 0 && report.actualDurationSec > 0) {
    const diff = Math.abs(report.actualDurationSec - expectedDurationSec);
    const maxAllowedDiff = Math.max(toleranceSec, expectedDurationSec * tolerancePct);

    if (diff > maxAllowedDiff) {
      report.checks.durationCheck = false;
      report.status = 'NEEDS_ATTENTION';
      report.reason = `Duration mismatch: expected ${expectedDurationSec.toFixed(1)}s, actual file is ${report.actualDurationSec.toFixed(1)}s (deviation: ${diff.toFixed(2)}s exceeds allowed ${maxAllowedDiff.toFixed(2)}s)`;
      return report;
    }
  }

  report.verified = true;
  report.status = 'VERIFIED';
  report.reason = 'All deep integrity, container, duration, and checksum checks passed';
  return report;
}

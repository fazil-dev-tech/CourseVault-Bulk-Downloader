/**
 * CourseVault Bulk Downloader - HLS (.m3u8) Parser & Downloader
 *
 * Implements:
 * 1. Master playlist parsing with variant quality detection
 * 2. Quality selection (best, 1080p, 720p, 480p, smallest, audio_only) + fallback
 * 3. STRICT DRM DETECTION: checks #EXT-X-KEY for FairPlay, Widevine, PlayReady, SAMPLE-AES
 * 4. Media playlist parsing: #EXTINF durations, #EXT-X-MAP init segments, byte-ranges
 * 5. High-speed parallel segment fetcher with sliding window and retry
 * 6. fMP4 / TS stream assembly
 */

import { assembleFMP4, TSPacketParser, transmuxTSToMP4 } from './muxer.js';

export class DRMProtectedError extends Error {
  constructor(message = 'PROTECTED, skipped. DRM detected.') {
    super(message);
    this.name = 'DRMProtectedError';
    this.isProtected = true;
  }
}

/**
 * Resolves a potentially relative URL against a base URL
 */
export function resolveRelativeUrl(baseUrl, relativeUrl) {
  if (!relativeUrl) return '';
  try {
    const u = new URL(relativeUrl, baseUrl);
    const baseU = new URL(baseUrl);
    // Inherit auth tokens from base playlist if segment does not declare its own
    if (!u.search && baseU.search) {
      u.search = baseU.search;
    }
    return u.href;
  } catch (e) {
    // Basic fallback string manipulation
    const baseDir = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);
    return baseDir + relativeUrl;
  }
}

/**
 * Parses HLS tag attributes formatted as KEY=VALUE or KEY="VALUE"
 * @param {string} attrString
 * @returns {Record<string, string>}
 */
export function parseTagAttributes(attrString) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/gi;
  let match;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[2] !== undefined ? match[2] : match[3];
    attrs[key] = val ? val.trim() : '';
  }
  return attrs;
}

/**
 * Parses a master playlist (.m3u8) and returns list of variants
 *
 * @param {string} m3u8Text - Playlist content
 * @param {string} baseUrl - Base URL for relative paths
 * @returns {{ isMaster: boolean, variants: Array<Object>, audioTracks: Array<Object> }}
 */
export function parseMasterPlaylist(m3u8Text, baseUrl) {
  const lines = m3u8Text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const variants = [];
  const audioTracks = [];
  let currentStreamInfo = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrString = line.substring('#EXT-X-STREAM-INF:'.length);
      currentStreamInfo = parseTagAttributes(attrString);
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrString = line.substring('#EXT-X-MEDIA:'.length);
      const attrs = parseTagAttributes(attrString);
      if (attrs.TYPE === 'AUDIO') {
        audioTracks.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || '',
          language: attrs.LANGUAGE || '',
          isDefault: attrs.DEFAULT === 'YES',
          url: attrs.URI ? resolveRelativeUrl(baseUrl, attrs.URI) : ''
        });
      }
    } else if (currentStreamInfo && !line.startsWith('#')) {
      // Line is the variant URI
      const variantUrl = resolveRelativeUrl(baseUrl, line);
      const bandwidth = parseInt(currentStreamInfo.BANDWIDTH || currentStreamInfo['AVERAGE-BANDWIDTH'] || '0', 10);
      let width = 0;
      let height = 0;

      if (currentStreamInfo.RESOLUTION) {
        const parts = currentStreamInfo.RESOLUTION.split('x');
        if (parts.length === 2) {
          width = parseInt(parts[0], 10);
          height = parseInt(parts[1], 10);
        }
      }

      variants.push({
        url: variantUrl,
        bandwidth,
        bitrateMbps: (bandwidth / (1024 * 1024)).toFixed(2),
        width,
        height,
        resolutionLabel: height > 0 ? `${height}p` : 'Source',
        codecs: currentStreamInfo.CODECS || '',
        frameRate: currentStreamInfo['FRAME-RATE'] || '',
        audioGroup: currentStreamInfo.AUDIO || ''
      });

      currentStreamInfo = null;
    }
  }

  // Sort variants by bandwidth descending
  variants.sort((a, b) => b.bandwidth - a.bandwidth);

  return {
    isMaster: variants.length > 0,
    variants,
    audioTracks
  };
}

/**
 * Checks an M3U8 string for DRM protection markers
 *
 * @param {string} m3u8Text
 * @throws {DRMProtectedError} if DRM is detected
 */
export function checkHLSDrm(m3u8Text) {
  const lines = m3u8Text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseTagAttributes(line.substring('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || '').toUpperCase();
      const keyFormat = (attrs.KEYFORMAT || '').toLowerCase();
      const uri = (attrs.URI || '').toLowerCase();

      if (method === 'NONE') {
        continue;
      }

      // Detect known DRM key formats
      if (
        keyFormat.includes('widevine') ||
        keyFormat.includes('playready') ||
        keyFormat.includes('streamingkeydelivery') || // Apple FairPlay
        keyFormat.includes('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed') || // Widevine UUID
        keyFormat.includes('9a04f079-9840-4286-ab92-e65be0885f95') || // PlayReady UUID
        method === 'SAMPLE-AES' ||
        method === 'SAMPLE-AES-CTR' ||
        uri.includes('license') ||
        uri.includes('drm')
      ) {
        throw new DRMProtectedError(
          `PROTECTED, skipped. DRM key format detected: ${keyFormat || method}. Export originals from your platform dashboard or ask support for a bulk export.`
        );
      }
    }
  }
}

/**
 * Parses a media playlist and returns segment list and expected duration
 *
 * @param {string} m3u8Text
 * @param {string} baseUrl
 * @returns {{ segments: Array<Object>, initSegmentUrl: string|null, totalDurationSec: number, targetDuration: number }}
 */
export function parseMediaPlaylist(m3u8Text, baseUrl) {
  // First verify no DRM is present
  checkHLSDrm(m3u8Text);

  const lines = m3u8Text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const segments = [];
  let initSegmentUrl = null;
  let totalDurationSec = 0;
  let targetDuration = 0;
  let currentInfDuration = 0;
  let currentByteRange = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseTagAttributes(line.substring('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        initSegmentUrl = resolveRelativeUrl(baseUrl, attrs.URI);
      }
    } else if (line.startsWith('#EXTINF:')) {
      const val = line.substring('#EXTINF:'.length).split(',')[0];
      currentInfDuration = parseFloat(val) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      currentByteRange = line.substring('#EXT-X-BYTERANGE:'.length);
    } else if (!line.startsWith('#')) {
      // Segment URI
      const segUrl = resolveRelativeUrl(baseUrl, line);
      segments.push({
        index: segments.length,
        url: segUrl,
        durationSec: currentInfDuration,
        byteRange: currentByteRange
      });
      totalDurationSec += currentInfDuration;
      currentInfDuration = 0;
      currentByteRange = null;
    }
  }

  return {
    segments,
    initSegmentUrl,
    totalDurationSec,
    targetDuration
  };
}

/**
 * Selects the variant matching user preference
 *
 * @param {Array<Object>} variants
 * @param {string} preference - 'best'|'1080p'|'720p'|'480p'|'smallest'|'audio_only'
 * @returns {Object} Selected variant
 */
export function pickVariant(variants, preference = 'best') {
  if (!variants || variants.length === 0) return null;
  if (variants.length === 1) return variants[0];

  // Sort by bandwidth descending (highest first)
  const sorted = [...variants].sort((a, b) => b.bandwidth - a.bandwidth);

  if (preference === 'best' || !preference) {
    return sorted[0];
  }

  if (preference === 'smallest') {
    return sorted[sorted.length - 1];
  }

  const targetHeight = parseInt(preference.replace(/[^0-9]/g, ''), 10);
  if (!targetHeight) {
    return sorted[0];
  }

  // Exact match
  const exact = sorted.find(v => v.height === targetHeight);
  if (exact) return exact;

  // Fallback rule: take next lower resolution
  const nextLower = sorted.filter(v => v.height > 0 && v.height <= targetHeight);
  if (nextLower.length > 0) {
    return nextLower[0];
  }

  // Next higher if no lower exists
  return sorted[sorted.length - 1];
}

/**
 * Downloads all segments of an HLS stream with parallel sliding window
 *
 * @param {Object} options
 * @param {string} options.playlistUrl - Media playlist URL
 * @param {number} [options.concurrency=12] - Parallel segment fetch workers
 * @param {number} [options.maxRetries=6] - Per-segment retry limit
 * @param {Function} [options.onProgress] - (progress: { current, total, percent, bytes }) => void
 * @param {AbortSignal} [options.signal] - Abort controller signal
 * @returns {Promise<{ bytes: Uint8Array, totalDurationSec: number, segmentCount: number }>}
 */
export async function downloadHLSStream({
  playlistUrl,
  concurrency = 12,
  maxRetries = 6,
  onProgress = null,
  signal = null,
  qualityPreference = 'best',
  bandwidthManager = null
}) {
  // Fetch playlist text
  const res = await fetch(playlistUrl, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch HLS playlist: HTTP ${res.status}`);
  }
  const m3u8Text = await res.text();

  // Check master vs media playlist
  const master = parseMasterPlaylist(m3u8Text, playlistUrl);
  let mediaPlaylistUrl = playlistUrl;
  let mediaM3u8Text = m3u8Text;

  if (master.isMaster) {
    const selected = pickVariant(master.variants, qualityPreference);
    if (!selected) {
      throw new Error('No playable variant found in master playlist');
    }
    mediaPlaylistUrl = selected.url;
    const mediaRes = await fetch(mediaPlaylistUrl, { signal });
    if (!mediaRes.ok) {
      throw new Error(`Failed to fetch media playlist: HTTP ${mediaRes.status}`);
    }
    mediaM3u8Text = await mediaRes.text();
  }

  // Parse media playlist
  const parsed = parseMediaPlaylist(mediaM3u8Text, mediaPlaylistUrl);
  const { segments, initSegmentUrl, totalDurationSec } = parsed;

  if (segments.length === 0) {
    throw new Error('HLS playlist contains no media segments');
  }

  // Fetch init segment if fMP4
  let initBytes = null;
  if (initSegmentUrl) {
    const initRes = await fetch(initSegmentUrl, { signal });
    if (initRes.ok) {
      initBytes = new Uint8Array(await initRes.arrayBuffer());
    }
  }

  // Sliding window parallel segment fetch
  const totalSegments = segments.length;
  const segmentBuffers = new Array(totalSegments);
  let completedCount = 0;
  let totalBytes = initBytes ? initBytes.byteLength : 0;
  let activeIndex = 0;

  async function fetchSegmentWithRetry(seg) {
    let attempt = 0;
    const SEGMENT_TIMEOUT_MS = 25000;

    while (attempt <= maxRetries) {
      if (signal && signal.aborted) throw new Error('Download aborted');

      const timeoutCtrl = new AbortController();
      const timer = setTimeout(() => {
        timeoutCtrl.abort(new Error('Segment fetch timeout'));
      }, SEGMENT_TIMEOUT_MS);

      const onAbort = () => timeoutCtrl.abort(new Error('Download aborted'));
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        const headers = {};
        if (seg.byteRange) {
          const parts = seg.byteRange.split('@');
          const length = parseInt(parts[0], 10);
          const offset = parts.length > 1 ? parseInt(parts[1], 10) : 0;
          headers['Range'] = `bytes=${offset}-${offset + length - 1}`;
        }

        const segRes = await fetch(seg.url, { headers, signal: timeoutCtrl.signal });
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        if (!segRes.ok) {
          throw new Error(`HTTP ${segRes.status}`);
        }
        const ab = await segRes.arrayBuffer();
        return new Uint8Array(ab);
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        attempt++;
        if (attempt > maxRetries || (signal && signal.aborted)) {
          throw new Error(`Segment ${seg.index} failed after ${maxRetries} retries: ${err.message}`);
        }
        // Exponential backoff with jitter: 200ms * 2^attempt + jitter
        const delay = Math.min(5000, 200 * Math.pow(2, attempt) + Math.random() * 200);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  // Run workers
  const workerCount = Math.min(concurrency, totalSegments);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (signal && signal.aborted) break;
      const index = activeIndex++;
      if (index >= totalSegments) break;

      const seg = segments[index];
      const data = await fetchSegmentWithRetry(seg);
      segmentBuffers[index] = data;
      completedCount++;
      totalBytes += data.byteLength;

      if (bandwidthManager && typeof bandwidthManager.recordBytes === 'function') {
        bandwidthManager.recordBytes(data.byteLength);
      }

      if (onProgress) {
        onProgress({
          current: completedCount,
          total: totalSegments,
          percent: Math.round((completedCount / totalSegments) * 100),
          bytes: totalBytes
        });
      }
    }
  });

  await Promise.all(workers);

  if (signal && signal.aborted) {
    throw new Error('Download aborted');
  }

  // Assembly: if initBytes present, assemble as fMP4; else concatenate TS and transmux to standard MP4
  let finalBytes;
  if (initBytes) {
    finalBytes = assembleFMP4(initBytes, segmentBuffers);
    segmentBuffers.length = 0;
  } else {
    const rawTS = TSPacketParser.concatenateSegments(segmentBuffers);
    segmentBuffers.length = 0; // Clear individual chunk arrays immediately before transmuxing to halve memory usage
    finalBytes = transmuxTSToMP4(rawTS, totalDurationSec);
  }

  return {
    bytes: finalBytes,
    totalDurationSec,
    segmentCount: totalSegments
  };
}


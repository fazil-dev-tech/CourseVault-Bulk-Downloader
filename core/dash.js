/**
 * CourseVault Bulk Downloader - DASH (.mpd) Parser & Downloader
 *
 * Implements:
 * 1. MPD XML parser
 * 2. STRICT DRM DETECTION: checks for <ContentProtection> elements (Widevine, PlayReady, FairPlay)
 * 3. SegmentTemplate and SegmentTimeline resolution
 * 4. Parallel chunk retrieval and assembly
 */

import { DRMProtectedError, resolveRelativeUrl } from './hls.js';
import { assembleFMP4 } from './muxer.js';

/**
 * Parses ISO 8601 duration string (e.g., PT1H2M30.5S) into seconds
 * @param {string} durationStr
 * @returns {number} Duration in seconds
 */
export function parseISO8601Duration(durationStr) {
  if (!durationStr || typeof durationStr !== 'string') return 0;
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/i.exec(durationStr);
  if (!match) return 0;
  const hours = parseFloat(match[1] || '0');
  const minutes = parseFloat(match[2] || '0');
  const seconds = parseFloat(match[3] || '0');
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Checks an MPD XML string for DRM ContentProtection tags
 * @param {string} mpdXml
 * @throws {DRMProtectedError}
 */
export function checkDASHDrm(mpdXml) {
  // Regex check for ContentProtection elements
  const hasContentProtection = /<ContentProtection\b[^>]*>/i.test(mpdXml);
  if (hasContentProtection) {
    let scheme = 'Unknown';
    if (/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(mpdXml)) scheme = 'Widevine';
    else if (/9a04f079-9840-4286-ab92-e65be0885f95/i.test(mpdXml)) scheme = 'PlayReady';
    else if (/94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i.test(mpdXml)) scheme = 'FairPlay';

    throw new DRMProtectedError(
      `PROTECTED, skipped. DRM detected: DASH ContentProtection (${scheme}). Export originals from your platform dashboard or ask support for a bulk export.`
    );
  }
}

/**
 * Formats template URL replacements for DASH (e.g. $RepresentationID$, $Number%05d$)
 */
export function formatTemplateUrl(template, { representationId = '', number = 0, time = 0 }) {
  let url = template;
  url = url.replace(/\$RepresentationID\$/g, representationId);

  // Replace $Number%0xd$ or $Number$
  url = url.replace(/\$Number(?:%0(\d+)d)?\$/g, (match, pad) => {
    const padLen = pad ? parseInt(pad, 10) : 0;
    return String(number).padStart(padLen, '0');
  });

  // Replace $Time$
  url = url.replace(/\$Time\$/g, String(time));

  return url;
}

/**
 * Parses DASH MPD Manifest
 *
 * @param {string} mpdXml - Raw XML string
 * @param {string} baseUrl - Base URL
 * @returns {Object} Parsed manifest details
 */
export function parseDASHManifest(mpdXml, baseUrl) {
  // First verify no DRM is present
  checkDASHDrm(mpdXml);

  // Extract mediaPresentationDuration
  const durationMatch = /mediaPresentationDuration="([^"]+)"/i.exec(mpdXml);
  const totalDurationSec = durationMatch ? parseISO8601Duration(durationMatch[1]) : 0;

  // Extract representations
  const representations = [];
  const repRegex = /<Representation\b([^>]*)>(?:([\s\S]*?)<\/Representation>|)/gi;
  let repMatch;

  while ((repMatch = repRegex.exec(mpdXml)) !== null) {
    const attrsStr = repMatch[1];
    const inner = repMatch[2] || '';

    const id = (attrsStr.match(/id="([^"]+)"/i) || [])[1] || '';
    const bandwidth = parseInt((attrsStr.match(/bandwidth="([^"]+)"/i) || [])[1] || '0', 10);
    const width = parseInt((attrsStr.match(/width="([^"]+)"/i) || [])[1] || '0', 10);
    const height = parseInt((attrsStr.match(/height="([^"]+)"/i) || [])[1] || '0', 10);
    const codecs = (attrsStr.match(/codecs="([^"]+)"/i) || [])[1] || '';

    representations.push({
      id,
      bandwidth,
      width,
      height,
      codecs,
      resolutionLabel: height > 0 ? `${height}p` : 'Source',
      inner
    });
  }

  // Sort by bandwidth descending
  representations.sort((a, b) => b.bandwidth - a.bandwidth);

  return {
    totalDurationSec,
    representations
  };
}


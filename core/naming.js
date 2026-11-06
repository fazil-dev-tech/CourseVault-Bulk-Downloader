/**
 * CourseVault Bulk Downloader - Naming Module
 *
 * Implements strict playlist order numbering and exact original title preservation.
 * Default format: {number} - {title}.{ext}
 *
 * Examples:
 *   1 - Introduction to the Course.mp4
 *   2 - Setting Up Your Tools.mp4
 *   ...
 *   700 - Final Revision and Next Steps.mp4
 */

// Windows reserved device names
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

/**
 * Sanitizes only characters prohibited by common operating systems (Windows, macOS, Linux).
 * Preserves exact casing, non-Latin scripts (Hindi, Arabic, Chinese, Cyrillic, etc.), and emoji.
 *
 * @param {string} rawTitle - Raw title from DOM or API
 * @returns {string} Sanitized title string
 */
export function sanitizeTitle(rawTitle) {
  if (!rawTitle || typeof rawTitle !== 'string') {
    return 'Untitled';
  }

  let cleaned = rawTitle
    // Replace OS-forbidden characters \ / : * ? " < > | with space or hyphen
    .replace(/[\\\/]/g, ' - ')
    .replace(/[:*?"<>|]/g, ' ')
    // Remove ASCII control characters (0x00 to 0x1F and 0x7F)
    .replace(/[\x00-\x1f\x7f]/g, '')
    // Collapse multiple consecutive spaces into a single space
    .replace(/\s+/g, ' ')
    // Trim leading and trailing whitespace and dots (dots at end are illegal on Windows)
    .replace(/^[\s.]+|[\s.]+$/g, '');

  if (!cleaned) {
    cleaned = 'Untitled';
  }

  // Check for Windows reserved device names
  const upper = cleaned.toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(upper)) {
    cleaned = `${cleaned}_`;
  }

  return cleaned;
}

/**
 * Generates the standard ordered filename: {number} - {title}.{ext}
 *
 * @param {Object} options
 * @param {number} options.order - 1-based playlist order position (1, 2, ... 700)
 * @param {string} options.title - Exact untouched title from the page/API
 * @param {string} [options.ext='mp4'] - File extension without dot
 * @param {boolean} [options.padNumbers=false] - If true, zero-pads the number
 * @param {number} [options.totalCount=700] - Total count of items in playlist (for auto pad width)
 * @param {number} [options.padWidth=0] - Explicit pad width (e.g. 3 for 001, 002)
 * @param {number} [options.maxPathLength=240] - Max allowed length for the filename
 * @returns {string} Formatted filename
 */
export function buildFileName({
  order = 1,
  title = 'Untitled',
  ext = 'mp4',
  padNumbers = false,
  totalCount = 1,
  padWidth = 0,
  maxPathLength = 240
}) {
  // Known valid media extensions whitelist (avoids domain endings like .com or path junk becoming extensions)
  const VALID_MEDIA_EXTENSIONS = new Set([
    'mp4', 'm4v', 'webm', 'mkv', 'ts', 'mov', 'avi', 'mp3', 'm4a', 'aac', 'wav', 'ogg'
  ]);

  let cleanExt = (ext || 'mp4').replace(/^\./, '').trim().toLowerCase();
  cleanExt = cleanExt.split('?')[0].split('#')[0].split('/')[0].split('\\')[0];
  if (!VALID_MEDIA_EXTENSIONS.has(cleanExt)) {
    cleanExt = 'mp4';
  }

  // Determine number prefix
  let numberStr = String(Math.max(1, Math.floor(order)));
  if (padNumbers) {
    const width = padWidth > 0 ? padWidth : String(Math.max(10, totalCount)).length;
    numberStr = numberStr.padStart(width, '0');
  }

  // Sanitize the title
  let cleanTitle = sanitizeTitle(title);

  // If title already begins with a numbered session prefix (e.g. "01 Orientation Recording" or "01 - Orientation Recording")
  const existingNumRegex = /^\s*0*(\d{1,4})[\s.\-–:]+(.+)$/;
  const existingMatch = existingNumRegex.exec(cleanTitle);

  let finalBase = '';
  if (existingMatch) {
    // Title already has its exact session number, preserve it cleanly
    finalBase = cleanTitle;
  } else {
    finalBase = `${numberStr} - ${cleanTitle}`;
  }

  const suffix = `.${cleanExt}`;

  // Available length for title
  const maxTitleLength = maxPathLength - suffix.length;

  if (finalBase.length > maxTitleLength && maxTitleLength > 10) {
    // Truncate only the end of the title, preserving prefix and extension
    finalBase = finalBase.slice(0, maxTitleLength).replace(/[\s.]+$/, '');
  }

  return `${finalBase}${suffix}`;
}

/**
 * Builds optional hierarchical folder paths if subfolder grouping is requested
 *
 * @param {Object} item
 * @param {string} [item.courseName]
 * @param {string} [item.sectionTitle]
 * @param {'none'|'course'|'section'} [mode='none']
 * @returns {string} Relative folder path (e.g., "Course Name/Module 01 - Intro/")
 */
export function buildSubfolderPath(item, mode = 'none') {
  if (mode === 'none' || !mode) {
    return '';
  }

  const parts = [];
  if (item.courseName) {
    parts.push(sanitizeTitle(item.courseName));
  }

  if (mode === 'section' && item.sectionTitle) {
    parts.push(sanitizeTitle(item.sectionTitle));
  }

  if (parts.length === 0) {
    return '';
  }

  return parts.join('/') + '/';
}

/**
 * Re-applies naming template to existing items in rename-only mode
 *
 * @param {string} currentFilename
 * @param {number} order
 * @param {string} [titleOverride]
 * @param {Object} [options]
 * @returns {string}
 */
export function applyRenameTemplate(currentFilename, order, titleOverride, options = {}) {
  const ext = currentFilename.split('.').pop() || 'mp4';
  let title = titleOverride;
  if (!title) {
    // Extract title from "01 - My Title.mp4" or "My Title.mp4"
    const nameWithoutExt = currentFilename.replace(/\.[^.]+$/, '');
    const stripped = nameWithoutExt.replace(/^\d+[\s._-]+/, '');
    title = stripped || nameWithoutExt;
  }
  return buildFileName({
    order,
    title,
    ext,
    ...options
  });
}


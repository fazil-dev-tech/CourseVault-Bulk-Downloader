/**
 * CourseVault Bulk Downloader - Internationalization (i18n) Helper
 */

const fallbackStrings = {
  extensionName: 'CourseVault Bulk Downloader',
  extensionDescription: 'High-speed verified bulk video backup for course owners with exact titles and playlist ordering.',
  downloadCurrent: 'Download Current Video',
  bulkDownload: 'Bulk Download Playlist',
  openDashboard: 'Open Dashboard',
  platformDetected: 'Platform: $1',
  videosFound: '$1 videos found',
  statusVerified: 'Verified',
  statusFailed: 'Needs Attention',
  statusProtected: 'PROTECTED, skipped',
  protectedNotice: 'Export originals from your platform dashboard or ask support for a bulk export.',
  selectDirectory: 'Select Destination Folder',
  retryFailed: 'Retry Failed Only',
  reverifyFolder: 'Re-verify Folder',
  exportReport: 'Export Report'
};

/**
 * Translates message key using chrome.i18n if available, or fallback strings
 *
 * @param {string} key
 * @param {Array<string>|string} [substitutions]
 * @returns {string}
 */
export function t(key, substitutions = []) {
  if (typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage) {
    const msg = chrome.i18n.getMessage(key, substitutions);
    if (msg) return msg;
  }

  let text = fallbackStrings[key] || key;
  const subs = Array.isArray(substitutions) ? substitutions : [substitutions];
  subs.forEach((sub, i) => {
    text = text.replace(new RegExp(`\\$${i + 1}`, 'g'), String(sub));
  });
  return text;
}


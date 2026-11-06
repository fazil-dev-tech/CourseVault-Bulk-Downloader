/**
 * CourseVault Bulk Downloader - Report Generator Module
 *
 * Generates audit reports in CSV and JSON formats containing:
 * - Summary statistics (Total, Verified, Failed, Protected Skipped)
 * - Exact playlist titles and frozen ordering
 * - Expected vs actual duration and file sizes
 * - SHA-256 checksums
 * - Clear compliance notice for protected streams
 */

/**
 * Generates structured summary metrics
 * @param {Array<Object>} items
 * @returns {Object}
 */
export function generateReportSummary(items) {
  const total = items.length;
  let verified = 0;
  let failed = 0;
  let protectedSkipped = 0;
  let pending = 0;
  let totalBytes = 0;

  for (const item of items) {
    if (item.status === 'VERIFIED') verified++;
    else if (item.status === 'FAILED' || item.status === 'NEEDS_ATTENTION') failed++;
    else if (item.status === 'PROTECTED_SKIPPED' || item.protected) protectedSkipped++;
    else pending++;

    totalBytes += (item.sizeBytes || item.actualSize || 0);
  }

  return {
    totalExpected: total,
    verifiedCount: verified,
    failedCount: failed,
    protectedSkippedCount: protectedSkipped,
    pendingCount: pending,
    totalSizeBytes: totalBytes,
    totalSizeMB: (totalBytes / (1024 * 1024)).toFixed(2),
    passRatePercent: total > 0 ? ((verified / total) * 100).toFixed(1) : '0.0',
    drmNotice: 'Export originals from your platform dashboard or ask support for a bulk export.'
  };
}

/**
 * Generates full JSON report string
 * @param {Array<Object>} items
 * @param {Object} [meta={}]
 * @returns {string}
 */
export function generateJSONReport(items, meta = {}) {
  const summary = generateReportSummary(items);
  const data = {
    generator: 'CourseVault Bulk Downloader (Manifest V3)',
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    courseMetadata: meta,
    summary,
    items: items.map(item => ({
      order: item.order,
      originalTitle: item.title,
      savedFilename: item.filename,
      status: item.status,
      quality: item.qualityLabel || item.quality || 'Source',
      sizeBytes: item.sizeBytes || item.actualSize || 0,
      expectedDurationSec: item.expectedDurationSec || 0,
      actualDurationSec: item.actualDurationSec || 0,
      durationDiffSec: (item.actualDurationSec && item.expectedDurationSec)
        ? Math.abs(item.actualDurationSec - item.expectedDurationSec).toFixed(2)
        : null,
      sha256Checksum: item.checksum || '',
      pageUrl: item.pageUrl || '',
      protected: !!item.protected,
      note: item.protected ? summary.drmNotice : (item.reason || '')
    }))
  };

  return JSON.stringify(data, null, 2);
}

/**
 * Generates full CSV report string
 * @param {Array<Object>} items
 * @returns {string}
 */
export function generateCSVReport(items) {
  const headers = [
    'Order',
    'Original Title',
    'Saved Filename',
    'Status',
    'Quality',
    'Size (Bytes)',
    'Expected Duration (s)',
    'Actual Duration (s)',
    'SHA-256 Checksum',
    'Protected',
    'Notes / Error Reason',
    'Page URL'
  ];

  const escapeCsv = (val) => {
    const s = String(val === undefined || val === null ? '' : val);
    if (s.includes('"') || s.includes(',') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const rows = [headers.join(',')];

  for (const item of items) {
    const note = item.protected
      ? 'Export originals from your platform dashboard or ask support for a bulk export.'
      : (item.reason || '');

    rows.push([
      item.order,
      escapeCsv(item.title),
      escapeCsv(item.filename),
      item.status,
      escapeCsv(item.qualityLabel || item.quality || 'Source'),
      item.sizeBytes || item.actualSize || 0,
      item.expectedDurationSec ? item.expectedDurationSec.toFixed(1) : 0,
      item.actualDurationSec ? item.actualDurationSec.toFixed(1) : 0,
      item.checksum || '',
      item.protected ? 'YES' : 'NO',
      escapeCsv(note),
      escapeCsv(item.pageUrl || '')
    ].join(','));
  }

  return rows.join('\n');
}

/**
 * Triggers file download in browser for reports
 * @param {string} content - Report string
 * @param {string} filename - Target filename
 * @param {string} mimeType - 'text/csv' or 'application/json'
 */
export function downloadReportFile(content, filename, mimeType = 'text/csv') {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8;` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}


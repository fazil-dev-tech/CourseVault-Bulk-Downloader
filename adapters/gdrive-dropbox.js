/**
 * CourseVault Bulk Downloader - Google Drive & Dropbox Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class GDriveDropboxAdapter extends AdapterBase {
  constructor() {
    super('gdrive-dropbox');
  }

  detect(pageContext) {
    const { hostname = '' } = pageContext;
    return hostname.includes('drive.google.com') || hostname.includes('dropbox.com');
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const { hostname = '' } = pageContext;

    if (hostname.includes('drive.google.com')) {
      // Google Drive shared folder items
      const driveRows = doc.querySelectorAll('div[data-id], c-wiz [role="row"]');
      driveRows.forEach((row, idx) => {
        const id = row.getAttribute('data-id') || row.getAttribute('data-target-id');
        const titleEl = row.querySelector('[data-tooltip], [aria-label]') || row;
        const title = titleEl.getAttribute('aria-label') || titleEl.textContent.trim();

        if (title && (title.endsWith('.mp4') || title.endsWith('.mov') || title.endsWith('.mkv') || title.endsWith('.pdf'))) {
          const downloadUrl = id ? `https://drive.google.com/uc?id=${id}&export=download` : '';
          items.push({
            order: idx + 1,
            title: title.replace(/\.[^.]+$/, ''),
            pageUrl: pageContext.url,
            sources: downloadUrl ? [{
              kind: 'file',
              url: downloadUrl,
              qualityLabel: 'Original',
              protected: false
            }] : []
          });
        }
      });
    } else if (hostname.includes('dropbox.com')) {
      // Dropbox shared folder items
      const dbLinks = doc.querySelectorAll('a[href*="dropbox.com/s/"], a[href*="dropbox.com/scl/fi/"]');
      dbLinks.forEach((a, idx) => {
        const href = a.href;
        const title = a.textContent.trim() || `Dropbox File ${idx + 1}`;
        // Append dl=1 for direct download
        const dlUrl = href.includes('?') ? `${href}&dl=1` : `${href}?dl=1`;

        items.push({
          order: idx + 1,
          title: title.replace(/\.[^.]+$/, ''),
          pageUrl: href,
          sources: [{
            kind: 'file',
            url: dlUrl,
            qualityLabel: 'Original',
            protected: false
          }]
        });
      });
    }

    return items;
  }
}


/**
 * CourseVault Bulk Downloader - Bunny.net / Bunny Stream Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class BunnyAdapter extends AdapterBase {
  constructor() {
    super('bunny');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('mediadelivery.net') || hostname.includes('b-cdn.net')) {
      return true;
    }
    if (doc && doc.querySelector('iframe[src*="iframe.mediadelivery.net"]')) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const iframes = doc.querySelectorAll('iframe[src*="iframe.mediadelivery.net"]');

    iframes.forEach((iframe, idx) => {
      const src = iframe.src || '';
      // Pattern: https://iframe.mediadelivery.net/embed/{libraryId}/{videoId}
      const match = /mediadelivery\.net\/embed\/(\d+)\/([a-zA-Z0-9-]+)/.exec(src);
      const title = iframe.getAttribute('title') || doc.title || `Bunny Stream ${idx + 1}`;

      let sources = [];
      if (match) {
        const libraryId = match[1];
        const videoId = match[2];
        const playlistUrl = `https://video.bunnycdn.com/play/${libraryId}/${videoId}/playlist.m3u8`;
        sources.push({
          kind: 'hls',
          url: playlistUrl,
          qualityLabel: 'HLS Auto',
          protected: false
        });
      }

      items.push({
        order: idx + 1,
        title: title.trim(),
        pageUrl: src || pageContext.url,
        sources
      });
    });

    return items;
  }

  async resolveSources(item) {
    return item.sources || [];
  }
}


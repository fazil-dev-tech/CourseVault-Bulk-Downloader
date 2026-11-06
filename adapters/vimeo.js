/**
 * CourseVault Bulk Downloader - Vimeo Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class VimeoAdapter extends AdapterBase {
  constructor() {
    super('vimeo');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('vimeo.com') || url.includes('player.vimeo.com')) {
      return true;
    }
    if (doc && doc.querySelector('iframe[src*="vimeo.com"], div[data-vimeo-id]')) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const iframes = doc.querySelectorAll('iframe[src*="vimeo.com"], div[data-vimeo-id]');

    iframes.forEach((el, idx) => {
      let vimeoId = el.getAttribute('data-vimeo-id');
      let src = el.src || '';
      if (!vimeoId && src) {
        const match = /video\/(\d+)/.exec(src);
        if (match) vimeoId = match[1];
      }

      const title = el.getAttribute('title') || doc.title || `Vimeo Video ${idx + 1}`;

      items.push({
        order: idx + 1,
        title: title.trim(),
        pageUrl: src || pageContext.url,
        vimeoId,
        sources: []
      });
    });

    return items;
  }

  async resolveSources(item) {
    if (!item.vimeoId) return item.sources || [];

    try {
      // Try public config URL for player
      const configUrl = `https://player.vimeo.com/video/${item.vimeoId}/config`;
      const res = await fetch(configUrl);
      if (res.ok) {
        const data = await res.json();
        const sources = [];

        // Check progressive files (direct MP4)
        const progressive = data.request?.files?.progressive || [];
        for (const prog of progressive) {
          sources.push({
            kind: 'file',
            url: prog.url,
            qualityLabel: prog.quality ? `${prog.quality}p` : `${prog.height}p`,
            width: prog.width,
            height: prog.height,
            bitrate: prog.bitrate,
            protected: false
          });
        }

        // Check HLS streams
        const hlsCdns = data.request?.files?.hls?.cdns || {};
        for (const key of Object.keys(hlsCdns)) {
          const cdn = hlsCdns[key];
          if (cdn && cdn.url) {
            sources.push({
              kind: 'hls',
              url: cdn.url,
              qualityLabel: 'HLS Auto',
              protected: !!data.request?.files?.hls?.drm
            });
            break;
          }
        }

        if (sources.length > 0) return sources;
      }
    } catch (e) {
      console.warn('Vimeo config resolve failed:', e);
    }

    return item.sources || [];
  }
}


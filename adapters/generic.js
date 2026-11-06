/**
 * CourseVault Bulk Downloader - Generic Fallback Adapter
 *
 * Scans HTML DOM, video/source tags, anchor download links,
 * and media URLs intercepted by MAIN-world hooks.
 */

import { AdapterBase } from './adapter-base.js';

export class GenericAdapter extends AdapterBase {
  constructor() {
    super('generic');
  }

  detect(pageContext) {
    // Always acts as fallback
    return true;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const seenUrls = new Set();
    const normalizeUrl = (url) => {
      try {
        const u = new URL(url, pageContext.url || (typeof window !== 'undefined' ? window.location.href : ''));
        // Strip volatile query parameters
        ['timestamp', '_t', 'cb', 'rand', 'rnd', '_'].forEach(p => u.searchParams.delete(p));
        return u.href;
      } catch (e) {
        return url;
      }
    };

    // 1. Scan <video> and <audio> elements
    const mediaEls = doc.querySelectorAll('video, audio');
    mediaEls.forEach((media, idx) => {
      const src = media.currentSrc || media.src;
      const duration = media.duration && !isNaN(media.duration) ? media.duration : 0;
      const title = media.getAttribute('title') ||
                    media.getAttribute('aria-label') ||
                    doc.title ||
                    `Media Item ${idx + 1}`;

      const sources = [];
      if (src && !seenUrls.has(normalizeUrl(src))) {
        seenUrls.add(normalizeUrl(src));
        sources.push({
          kind: src.includes('.m3u8') ? 'hls' : src.includes('.mpd') ? 'dash' : 'file',
          url: src,
          qualityLabel: media.videoHeight ? `${media.videoHeight}p` : 'Source',
          width: media.videoWidth || 0,
          height: media.videoHeight || 0,
          protected: false
        });
      }

      // Check inner <source> tags
      const sourceTags = media.querySelectorAll('source');
      sourceTags.forEach((s) => {
        const sUrl = s.src;
        if (sUrl && !seenUrls.has(normalizeUrl(sUrl))) {
          seenUrls.add(normalizeUrl(sUrl));
          const type = (s.type || '').toLowerCase();
          sources.push({
            kind: type.includes('mpegurl') || sUrl.includes('.m3u8') ? 'hls' :
                  type.includes('dash') || sUrl.includes('.mpd') ? 'dash' : 'file',
            url: sUrl,
            qualityLabel: s.getAttribute('size') ? `${s.getAttribute('size')}p` : 'Source',
            protected: false
          });
        }
      });

      if (sources.length > 0) {
        items.push({
          order: items.length + 1,
          title: title.trim(),
          pageUrl: pageContext.url || (typeof window !== 'undefined' ? window.location.href : ''),
          expectedDurationSec: duration,
          sources
        });
      }
    });

    // 2. Scan direct media links: a[href*=".mp4"], a[href*=".m3u8"], etc.
    const mediaLinks = doc.querySelectorAll('a[href*=".mp4"], a[href*=".webm"], a[href*=".mov"], a[href*=".m3u8"], a[href*=".pdf"]');
    mediaLinks.forEach((a) => {
      const href = a.href;
      if (!href || seenUrls.has(normalizeUrl(href))) return;
      seenUrls.add(normalizeUrl(href));

      const title = a.textContent.trim() || a.getAttribute('download') || `Download ${items.length + 1}`;
      const ext = href.split('.').pop().split('?')[0].toLowerCase();

      items.push({
        order: items.length + 1,
        title,
        pageUrl: href,
        expectedDurationSec: 0,
        sources: [{
          kind: ext === 'm3u8' ? 'hls' : ext === 'mpd' ? 'dash' : 'file',
          url: href,
          qualityLabel: 'Original',
          protected: false
        }]
      });
    });

    // 3. Incorporate intercepted media from MAIN world if provided in pageContext
    if (Array.isArray(pageContext.interceptedMedia)) {
      for (const m of pageContext.interceptedMedia) {
        if (!m.url || seenUrls.has(normalizeUrl(m.url))) continue;
        seenUrls.add(normalizeUrl(m.url));

        items.push({
          order: items.length + 1,
          title: m.title || doc.title || `Stream ${items.length + 1}`,
          pageUrl: m.pageUrl || pageContext.url,
          expectedDurationSec: m.duration || 0,
          sources: [{
            kind: m.kind || (m.url.includes('.m3u8') ? 'hls' : m.url.includes('.mpd') ? 'dash' : 'file'),
            url: m.url,
            qualityLabel: m.quality || 'Source',
            protected: !!m.protected
          }]
        });
      }
    }

    return items;
  }

  async resolveSources(item) {
    if (item.sources && item.sources.length > 0 && item.sources[0].url && !item.sources[0].url.startsWith('blob:') && item.sources[0].kind !== 'stream') {
      return item.sources;
    }
    return super.resolveSources(item);
  }
}


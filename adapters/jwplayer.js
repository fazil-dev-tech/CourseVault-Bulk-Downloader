/**
 * CourseVault Bulk Downloader - JW Player Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class JWPlayerAdapter extends AdapterBase {
  constructor() {
    super('jwplayer');
  }

  detect(pageContext) {
    const { document: doc } = pageContext;
    if (!doc) return false;
    return !!(
      doc.querySelector('.jwplayer, div[id^="jwplayer"], script[src*="jwplayer"]') ||
      (typeof window !== 'undefined' && typeof window.jwplayer === 'function')
    );
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];

    // Check if jwplayer instance is available in window
    if (typeof window !== 'undefined' && typeof window.jwplayer === 'function') {
      try {
        const player = window.jwplayer();
        const playlist = player.getPlaylist ? player.getPlaylist() : [];
        if (Array.isArray(playlist) && playlist.length > 0) {
          playlist.forEach((pItem, idx) => {
            const sources = (pItem.sources || []).map(s => ({
              kind: (s.file || '').includes('.m3u8') ? 'hls' : 'file',
              url: s.file,
              qualityLabel: s.label || 'Source',
              protected: false
            }));

            items.push({
              order: idx + 1,
              title: pItem.title || `Lesson ${idx + 1}`,
              pageUrl: pageContext.url,
              expectedDurationSec: pItem.duration || 0,
              sources
            });
          });
          return items;
        }
      } catch (e) {
        // Continue to DOM scan
      }
    }

    // DOM containers
    const players = doc.querySelectorAll('.jwplayer, div[id^="jwplayer"]');
    players.forEach((p, idx) => {
      const title = p.getAttribute('aria-label') || doc.title || `Video ${idx + 1}`;
      items.push({
        order: idx + 1,
        title: title.trim(),
        pageUrl: pageContext.url,
        sources: []
      });
    });

    return items;
  }
}


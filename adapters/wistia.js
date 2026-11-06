/**
 * CourseVault Bulk Downloader - Wistia Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class WistiaAdapter extends AdapterBase {
  constructor() {
    super('wistia');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('wistia.com') || hostname.includes('wistia.net')) {
      return true;
    }
    if (doc && (
      doc.querySelector('iframe[src*="fast.wistia.net"], div.wistia_embed, div[data-wistia-id]')
    )) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const elements = doc.querySelectorAll('iframe[src*="fast.wistia.net/embed/iframe/"], div.wistia_embed, div[data-wistia-id]');

    elements.forEach((el, idx) => {
      let wistiaId = el.getAttribute('data-wistia-id');
      const src = el.src || '';
      if (!wistiaId && src) {
        const match = /iframe\/([a-zA-Z0-9]+)/.exec(src);
        if (match) wistiaId = match[1];
      }
      if (!wistiaId && el.className) {
        const match = /wistia_async_([a-zA-Z0-9]+)/.exec(el.className);
        if (match) wistiaId = match[1];
      }

      const title = el.getAttribute('title') || doc.title || `Wistia Video ${idx + 1}`;

      items.push({
        order: idx + 1,
        title: title.trim(),
        pageUrl: src || pageContext.url,
        wistiaId,
        sources: []
      });
    });

    return items;
  }

  async resolveSources(item) {
    if (!item.wistiaId) return item.sources || [];

    try {
      const mediaUrl = `https://fast.wistia.net/embed/medias/${item.wistiaId}.json`;
      const res = await fetch(mediaUrl);
      if (res.ok) {
        const data = await res.json();
        const assets = data.media?.assets || [];
        const sources = [];

        for (const asset of assets) {
          if (asset.type === 'original' || asset.type.includes('video')) {
            // Replace .bin extension with .mp4 if needed
            let assetUrl = asset.url;
            if (assetUrl.endsWith('.bin')) {
              assetUrl = assetUrl.replace(/\.bin$/, '.mp4');
            }
            sources.push({
              kind: 'file',
              url: assetUrl,
              qualityLabel: asset.display_name || `${asset.height}p`,
              width: asset.width,
              height: asset.height,
              bitrate: asset.bitrate,
              sizeBytes: asset.size,
              protected: false
            });
          }
        }

        if (sources.length > 0) return sources;
      }
    } catch (e) {
      console.warn('Wistia resolve failed:', e);
    }

    return item.sources || [];
  }
}


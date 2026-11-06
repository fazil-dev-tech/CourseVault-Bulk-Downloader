/**
 * CourseVault Bulk Downloader - Base Adapter
 *
 * Defines the contract that all platform adapters implement:
 * - detect(pageContext): boolean
 * - listItems(pageContext): Array<PlaylistItem>
 * - resolveSources(item): Promise<Array<MediaSource>>
 *
 * Implements universal multi-tier background source resolution for 750+ item playlists:
 * - Fetches lecture page HTML using user's authenticated session
 * - Extracts Vimeo, Bunny, Wistia, Cloudflare Stream, HLS (.m3u8), and MP4 streams dynamically
 * - Automatically decodes HTML entities (&amp; -> &) in signed CDN tokens to prevent 403 errors
 */

export class AdapterBase {
  constructor(name = 'base') {
    this.name = name;
  }

  /**
   * Evaluates if this adapter applies to the given page context
   * @param {Object} pageContext - { url, hostname, document, scripts, iframes }
   * @returns {boolean}
   */
  detect(pageContext) {
    return false;
  }

  /**
   * Discovers and extracts items from the page or playlist
   * @param {Object} pageContext
   * @returns {Array<Object>} List of items [{ order, title, pageUrl, expectedDurationSec, sources }]
   */
  listItems(pageContext) {
    return [];
  }

  /**
   * Resolves playable media sources for a specific item
   * When items 2..750 are in the queue, this fetches the lecture page HTML
   * and extracts the underlying video stream URL dynamically.
   * @param {Object} item
   * @returns {Promise<Array<Object>>} List of sources
   */
  async resolveSources(item) {
    if (item.sources && item.sources.length > 0 && item.sources[0].url && !item.sources[0].url.startsWith('blob:') && item.sources[0].kind !== 'stream') {
      return item.sources;
    }

    if (!item.pageUrl || typeof fetch === 'undefined') {
      return item.sources || [];
    }

    try {
      const response = await fetch(item.pageUrl, { credentials: 'include' });
      if (!response.ok) return item.sources || [];
      const html = await response.text();
      const sources = [];

      // 1. Check for Vimeo embed in HTML
      const vimeoMatch = /player\.vimeo\.com\/video\/(\d+)(?:\?([^\s"'>]+))?/.exec(html);
      if (vimeoMatch) {
        const vimeoId = vimeoMatch[1];
        const queryParams = vimeoMatch[2] ? `?${vimeoMatch[2].replace(/&amp;/g, '&')}` : '';
        try {
          const configRes = await fetch(`https://player.vimeo.com/video/${vimeoId}/config${queryParams}`, { credentials: 'omit' });
          if (configRes.ok) {
            const vData = await configRes.json();
            const progressive = vData.request?.files?.progressive || [];
            for (const p of progressive) {
              sources.push({
                kind: 'file',
                url: p.url,
                qualityLabel: p.quality ? `${p.quality}p` : `${p.height}p`,
                width: p.width,
                height: p.height,
                bitrate: p.bitrate,
                protected: false
              });
            }
            const hlsUrl = vData.request?.files?.hls?.cdns ? Object.values(vData.request.files.hls.cdns)[0]?.url : null;
            if (hlsUrl) {
              sources.push({
                kind: 'hls',
                url: hlsUrl,
                qualityLabel: 'Vimeo HLS',
                protected: !!vData.request?.files?.hls?.drm
              });
            }
            if (sources.length > 0) return sources;
          }
        } catch (e) {}
      }

      // 2. Check for Bunny Stream embed
      const bunnyMatch = /mediadelivery\.net\/embed\/(\d+)\/([a-zA-Z0-9-]+)/.exec(html);
      if (bunnyMatch) {
        const libraryId = bunnyMatch[1];
        const videoId = bunnyMatch[2];
        return [{
          kind: 'hls',
          url: `https://video.bunnycdn.com/play/${libraryId}/${videoId}/playlist.m3u8`,
          qualityLabel: 'Bunny HLS',
          protected: false
        }];
      }

      // 3. Check for Wistia embed
      const wistiaMatch = /fast\.wistia\.net\/embed\/iframe\/([a-zA-Z0-9]+)/.exec(html);
      if (wistiaMatch) {
        const wistiaId = wistiaMatch[1];
        try {
          const wRes = await fetch(`https://fast.wistia.net/embed/medias/${wistiaId}.json`);
          if (wRes.ok) {
            const wData = await wRes.json();
            const assets = wData.media?.assets || [];
            assets.forEach(a => {
              if (a.url && a.type && a.type.includes('video')) {
                sources.push({
                  kind: 'file',
                  url: a.url,
                  qualityLabel: `${a.height}p`,
                  width: a.width,
                  height: a.height,
                  bitrate: a.bitrate,
                  protected: false
                });
              }
            });
            if (sources.length > 0) return sources;
          }
        } catch (e) {}
      }

      // 4. Check for Cloudflare Stream
      const cfMatch = /https?:\/\/[^\s"'<>]*cloudflarestream\.com\/[^\s"'<>]*\.m3u8[^\s"'<>]*/i.exec(html);
      if (cfMatch) {
        return [{
          kind: 'hls',
          url: cfMatch[0].replace(/&amp;/g, '&'),
          qualityLabel: 'Cloudflare HLS',
          protected: false
        }];
      }

      // 5. Check for direct .m3u8 URLs in HTML
      const m3u8Matches = html.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/gi);
      if (m3u8Matches && m3u8Matches.length > 0) {
        return [{
          kind: 'hls',
          url: m3u8Matches[0].replace(/&amp;/g, '&'),
          qualityLabel: 'HLS Auto',
          protected: false
        }];
      }

      // 6. Check for direct .mp4 URLs in HTML
      const mp4Matches = html.match(/https?:\/\/[^\s"'<>]+\.mp4[^\s"'<>]*/gi);
      if (mp4Matches && mp4Matches.length > 0) {
        return [{
          kind: 'file',
          url: mp4Matches[0].replace(/&amp;/g, '&'),
          qualityLabel: 'Source MP4',
          protected: false
        }];
      }

      // 7. Check video / source tags in HTML
      const tagMatch = /<(?:video|source)[^>]+src=["']([^"']+)["']/i.exec(html);
      if (tagMatch && tagMatch[1] && !tagMatch[1].startsWith('blob:')) {
        const rawUrl = tagMatch[1].replace(/&amp;/g, '&');
        const resolvedUrl = new URL(rawUrl, item.pageUrl).href;
        return [{
          kind: resolvedUrl.includes('.m3u8') ? 'hls' : resolvedUrl.includes('.mpd') ? 'dash' : 'file',
          url: resolvedUrl,
          qualityLabel: 'Video Source',
          protected: false
        }];
      }

    } catch (e) {
      console.warn('Base adapter source resolution failed:', e);
    }

    return item.sources || [];
  }

  /**
   * Helper: parses duration strings like "10:25", "1:15:30", "45 mins" into seconds
   */
  parseDuration(durationStr) {
    if (!durationStr || typeof durationStr !== 'string') return 0;
    const clean = durationStr.trim().toLowerCase();

    // Check HH:MM:SS or MM:SS
    const colonMatch = /^(\d+):(\d+)(?::(\d+))?$/.exec(clean);
    if (colonMatch) {
      if (colonMatch[3] !== undefined) {
        return parseInt(colonMatch[1], 10) * 3600 + parseInt(colonMatch[2], 10) * 60 + parseInt(colonMatch[3], 10);
      } else {
        return parseInt(colonMatch[1], 10) * 60 + parseInt(colonMatch[2], 10);
      }
    }

    // Check "X hr Y min Z sec"
    let totalSec = 0;
    const hMatch = /(\d+)\s*(?:hr|hour|h)/i.exec(clean);
    const mMatch = /(\d+)\s*(?:min|m)/i.exec(clean);
    const sMatch = /(\d+)\s*(?:sec|s)/i.exec(clean);
    if (hMatch) totalSec += parseInt(hMatch[1], 10) * 3600;
    if (mMatch) totalSec += parseInt(mMatch[1], 10) * 60;
    if (sMatch) totalSec += parseInt(sMatch[1], 10);

    return totalSec;
  }
}

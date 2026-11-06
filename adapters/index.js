/**
 * CourseVault Bulk Downloader - Adapter Registry
 */

import { GenericAdapter } from './generic.js';
import { VimeoAdapter } from './vimeo.js';
import { BunnyAdapter } from './bunny.js';
import { WistiaAdapter } from './wistia.js';
import { JWPlayerAdapter } from './jwplayer.js';
import { TeachableAdapter } from './teachable.js';
import { ThinkificAdapter } from './thinkific.js';
import { KajabiAdapter } from './kajabi.js';
import { GDriveDropboxAdapter } from './gdrive-dropbox.js';

export const adapters = [
  new VimeoAdapter(),
  new BunnyAdapter(),
  new WistiaAdapter(),
  new JWPlayerAdapter(),
  new TeachableAdapter(),
  new ThinkificAdapter(),
  new KajabiAdapter(),
  new GDriveDropboxAdapter(),
  new GenericAdapter() // Always last as fallback
];

/**
 * Discovers and returns the first matching adapter for a given page context
 * @param {Object} pageContext
 * @returns {AdapterBase}
 */
export function findAdapter(pageContext) {
  for (const adapter of adapters) {
    if (adapter.name !== 'generic' && adapter.detect(pageContext)) {
      return adapter;
    }
  }
  return adapters.find(a => a.name === 'generic');
}


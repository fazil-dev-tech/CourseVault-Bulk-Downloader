/**
 * CourseVault Bulk Downloader - Kajabi Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class KajabiAdapter extends AdapterBase {
  constructor() {
    super('kajabi');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('kajabi.com') || hostname.includes('mykajabi.com')) {
      return true;
    }
    if (doc && doc.querySelector('.syllabus__item, .post-player, .kjb-video-player')) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const lessonNodes = doc.querySelectorAll('.syllabus__item, .post-item, a.syllabus__item-link');

    lessonNodes.forEach((node, idx) => {
      const titleEl = node.querySelector('.syllabus__item-title, .title') || node;
      const title = titleEl.textContent.trim().replace(/\s+/g, ' ');

      const link = node.tagName === 'A' ? node.href : (node.querySelector('a')?.href || pageContext.url);

      items.push({
        order: idx + 1,
        title: title || `Lesson ${idx + 1}`,
        pageUrl: link,
        sources: []
      });
    });

    return items;
  }
}


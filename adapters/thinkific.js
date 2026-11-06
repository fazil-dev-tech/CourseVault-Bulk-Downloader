/**
 * CourseVault Bulk Downloader - Thinkific Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class ThinkificAdapter extends AdapterBase {
  constructor() {
    super('thinkific');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('thinkific.com') || url.includes('/take/') || url.includes('/courses/take/')) {
      return true;
    }
    if (doc && doc.querySelector('.course-player, .curriculum-item, [data-qa="course-player"]')) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const lessonNodes = doc.querySelectorAll('.curriculum-item, .course-player__curriculum-item, a[data-qa*="lesson"]');

    lessonNodes.forEach((node, idx) => {
      const titleEl = node.querySelector('.curriculum-item__title, .lesson-name') || node;
      const title = titleEl.textContent.trim().replace(/\s+/g, ' ');

      const durationBadge = node.querySelector('.curriculum-item__duration');
      const expectedDurationSec = durationBadge ? this.parseDuration(durationBadge.textContent) : 0;

      const link = node.tagName === 'A' ? node.href : (node.querySelector('a')?.href || pageContext.url);

      items.push({
        order: idx + 1,
        title: title || `Lesson ${idx + 1}`,
        pageUrl: link,
        expectedDurationSec,
        sources: []
      });
    });

    return items;
  }
}


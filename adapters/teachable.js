/**
 * CourseVault Bulk Downloader - Teachable Adapter
 */

import { AdapterBase } from './adapter-base.js';

export class TeachableAdapter extends AdapterBase {
  constructor() {
    super('teachable');
  }

  detect(pageContext) {
    const { url = '', hostname = '', document: doc } = pageContext;
    if (hostname.includes('teachable.com') || url.includes('/courses/') || url.includes('/lectures/')) {
      return true;
    }
    if (doc && (
      doc.querySelector('.lecture-sidebar, .course-section, [data-lecture-id], .section-item')
    )) {
      return true;
    }
    return false;
  }

  listItems(pageContext) {
    const doc = pageContext.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];

    const items = [];
    const lectureLinks = doc.querySelectorAll('.section-item a, .lecture-sidebar a[href*="/lectures/"], a[data-lecture-id]');

    lectureLinks.forEach((a, idx) => {
      // Find lecture title text, avoiding duration badges or checkmarks
      let title = '';
      const titleSpan = a.querySelector('.lecture-name, .item-title') || a;
      title = titleSpan.textContent.trim().replace(/\s+/g, ' ');

      // Extract duration if present
      const durationBadge = a.querySelector('.lecture-duration, .duration');
      const expectedDurationSec = durationBadge ? this.parseDuration(durationBadge.textContent) : 0;

      // Extract section header if present
      let sectionTitle = '';
      const sectionParent = a.closest('.course-section, .section-container');
      if (sectionParent) {
        const secHeader = sectionParent.querySelector('.section-title, h2, h3');
        if (secHeader) sectionTitle = secHeader.textContent.trim();
      }

      items.push({
        order: idx + 1,
        title: title || `Lecture ${idx + 1}`,
        pageUrl: a.href,
        expectedDurationSec,
        sectionTitle,
        sources: []
      });
    });

    return items;
  }
}


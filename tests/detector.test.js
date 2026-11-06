/**
 * CourseVault Bulk Downloader - Detector & Performance Verification Tests
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

export async function runDetectorTests() {
  console.log('Testing detector.js & inject-main.js performance & detection rules...');

  const detectorCode = fs.readFileSync(path.resolve('content/detector.js'), 'utf8');
  const injectCode = fs.readFileSync(path.resolve('content/inject-main.js'), 'utf8');

  // Rule 1: No full DOM traversal
  assert.strictEqual(
    detectorCode.includes("querySelectorAll('*')"),
    false,
    'detector.js must NEVER call querySelectorAll("*") to prevent page freezing'
  );

  // Rule 2: Must support blob: video players (never filter them out)
  assert.strictEqual(
    detectorCode.includes("!src.startsWith('blob:')"),
    false,
    'detector.js must NOT filter out blob: video players'
  );

  // Rule 3: MutationObserver must check for added/removed media elements, not fire on every tick
  assert.ok(
    detectorCode.includes('addedNodes') && detectorCode.includes('VIDEO'),
    'MutationObserver must filter for media nodes to avoid lag during playback'
  );

  // Rule 4: inject-main.js must use Reflect.apply and respect active toggle
  assert.ok(
    injectCode.includes('Reflect.apply'),
    'inject-main.js must use Reflect.apply to prevent "Illegal invocation"'
  );
  assert.ok(
    injectCode.includes('__coursevault_active'),
    'inject-main.js must respect master active/inactive toggle'
  );

  // Rule 5: inject-main.js must NEVER monkey-patch HTMLMediaElement.prototype.src, window.fetch, or XHR
  assert.strictEqual(
    injectCode.includes("Object.defineProperty(HTMLMediaElement.prototype, 'src'"),
    false,
    'inject-main.js must NEVER monkey-patch HTMLMediaElement.prototype.src'
  );
  assert.strictEqual(
    injectCode.includes("window.fetch = function"),
    false,
    'inject-main.js must NEVER monkey-patch window.fetch'
  );
  assert.strictEqual(
    injectCode.includes("XMLHttpRequest.prototype.open = function"),
    false,
    'inject-main.js must NEVER monkey-patch XMLHttpRequest'
  );

  // Rule 6: Platform detection in page must be present
  assert.ok(
    detectorCode.includes('detectPlatformInPage'),
    'detector.js must have detectPlatformInPage to identify platforms dynamically'
  );

  // Rule 7: Strict Navigation filtering
  assert.ok(
    detectorCode.includes('NAV_BLACKLIST') &&
    detectorCode.includes("'shopping'") &&
    detectorCode.includes("'maps'") &&
    detectorCode.includes("'short videos'"),
    'detector.js must blacklist site navigation tabs (Shopping, Maps, Short videos)'
  );
  assert.ok(
    detectorCode.includes("node.closest('nav, header, footer"),
    'detector.js must filter out navigation links inside nav, header, and footer containers'
  );

  // Rule 8: Modern interactive LMS playlist & numbered row detection
  assert.ok(
    detectorCode.includes('lecture-item') &&
    detectorCode.includes('curriculum-item') &&
    detectorCode.includes('NOW PLAYING'),
    'detector.js must detect modern LMS interactive lecture rows and NOW PLAYING headings'
  );

  // Rule 9: Session naming format preservation (01 Title, 02 Title)
  assert.ok(
    detectorCode.includes('formatSessionTitle') &&
    detectorCode.includes("padStart(2, '0')"),
    'detector.js must format curriculum sessions with 2-digit order prefix (01 Orientation Recording)'
  );

  // Rule 10: NOW PLAYING ignores placeholder "Select a lecture"
  assert.ok(
    detectorCode.includes('select a lecture'),
    'detector.js must ignore "Select a lecture" placeholder'
  );

  // Rule 11: No dashboard redirect dependency in detector badge
  assert.strictEqual(
    detectorCode.includes("type: 'OPEN_DASHBOARD'"),
    false,
    'detector.js must NOT forcefully redirect user to external dashboard tab'
  );

  // Rule 12: Tier 3 universal sequential scanner handles arbitrary custom LMS markup
  assert.ok(
    detectorCode.includes('groupedByParent') &&
    detectorCode.includes('hasConsecutive'),
    'detector.js must include universal sequential group scanner for custom React/Tailwind LMS platforms'
  );

  // Rule 13: Strict Action Word & Notes Blacklist (Prevents "01 Play", "64 Play", notes from entering list)
  assert.ok(
    detectorCode.includes('ACTION_WORD_BLACKLIST') &&
    detectorCode.includes("'play'") &&
    detectorCode.includes("'notes'") &&
    detectorCode.includes("'favorite'"),
    'detector.js must blacklist action words (Play, Notes, Favorite) from video titles'
  );

  // Rule 14: PLAY_LECTURE_ROW dynamic activation message handler
  assert.ok(
    detectorCode.includes("message.type === 'PLAY_LECTURE_ROW'"),
    'detector.js must handle PLAY_LECTURE_ROW to activate unplayed lectures on click'
  );

  // Rule 15: popup.js must completely wipe IndexedDB queue on Clear button click
  const popupCode = fs.readFileSync(path.resolve('ui/popup.js'), 'utf8');
  assert.ok(
    popupCode.includes('queueManager.clearQueue()'),
    'popup.js must call queueManager.clearQueue() on Clear to prevent stale re-hydration'
  );

  console.log('✔ detector.js and inject-main.js passed all stability, performance & accuracy checks!');
}
